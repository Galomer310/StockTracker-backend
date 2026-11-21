/* ===========================================================================
   The Arena engine: pure functions, no database (src/arena/service.ts does
   the reading and writing). Everything a season needs is decided here, so it
   can be tested with thousands of synthetic portfolios.
   =========================================================================== */

export const LEAGUES = [
  { id: 1, key: "startup", name: "Startup" },
  { id: 2, key: "small_cap", name: "Small Cap" },
  { id: 3, key: "mid_cap", name: "Mid Cap" },
  { id: 4, key: "large_cap", name: "Large Cap" },
  { id: 5, key: "mega_cap", name: "Mega Cap" },
] as const;
export const TOP_LEAGUE = 5;
export const BOTTOM_LEAGUE = 1;

export const RULES = {
  groupTarget: 30,
  /** A portfolio must be this old on the season's first day to enter. */
  minAgeDays: 30,
  /** ...and hold at least this many different stocks. */
  minHoldings: 3,
  /** Share of every group that goes up, and that goes down, at the end. */
  promoteShare: 0.2,
  relegateShare: 0.2,
  /** A season closes this many days after its last day, once its closes are in. */
  closeGraceDays: 2,
  /** Rising stars: portfolios younger than this (and at least a week old). */
  risingMaxDays: 90,
  risingMinDays: 7,
  discoverSlots: 3,
} as const;

// ---------------------------------------------------------------------------
// Deterministic randomness: the same season (or day) always draws the same
// groups (or picks), so re-running a job never reshuffles anyone.
// ---------------------------------------------------------------------------
export const seedOf = (text: string): number => {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
};
export const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
export const shuffle = <T>(items: readonly T[], seed: number): T[] => {
  const out = [...items];
  const next = rng(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
};

// ---------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------
export interface Competitor {
  portfolioId: number;
  userId: number;
  league: number;
}

/** How many groups a league of n portfolios is split into: about 30 each. */
export const groupCount = (n: number, target: number = RULES.groupTarget) => Math.max(1, Math.round(n / target));

/**
 * Splits each league into groups of about 30, in linear time (millions of
 * portfolios are one pass). Players are drawn in a seeded random order and
 * their portfolios dealt round-robin: one player's portfolios land in
 * consecutive, different groups, and group sizes never differ by more than
 * one. Only a player with more portfolios in a league than it has groups
 * can repeat in a group.
 */
export const assignGroups = (competitors: readonly Competitor[], seedText: string) => {
  const out: { league: number; groupNo: number; members: Competitor[] }[] = [];
  const byLeague = new Map<number, Competitor[]>();
  for (const c of competitors) {
    const list = byLeague.get(c.league);
    if (list) list.push(c);
    else byLeague.set(c.league, [c]);
  }
  for (const { id: league } of LEAGUES) {
    const inLeague = byLeague.get(league);
    if (!inLeague?.length) continue;
    const byUser = new Map<number, Competitor[]>();
    for (const c of inLeague) {
      const list = byUser.get(c.userId);
      if (list) list.push(c);
      else byUser.set(c.userId, [c]);
    }
    const users = shuffle([...byUser.keys()].sort((a, b) => a - b), seedOf(`${seedText}:${league}`));
    const count = groupCount(inLeague.length);
    const groups = Array.from({ length: count }, (_, i) => ({ league, groupNo: i + 1, members: [] as Competitor[] }));
    let next = 0;
    for (const u of users) {
      for (const c of byUser.get(u)!.sort((a, b) => a.portfolioId - b.portfolioId)) {
        groups[next].members.push(c);
        next = (next + 1) % count;
      }
    }
    out.push(...groups);
  }
  return out;
};

// ---------------------------------------------------------------------------
// Measurement
// ---------------------------------------------------------------------------
export interface Point {
  date: string;
  value: number;
}

/** The last point on or before a date, from points sorted by date. */
export const onOrBefore = (points: readonly Point[], date: string): Point | null => {
  let found: Point | null = null;
  for (const p of points) {
    if (p.date > date) break;
    found = p;
  }
  return found;
};

export interface Measurement {
  seasonReturn: number;
  benchmarkReturn: number;
  excessReturn: number;
  maxDrawdown: number;
  daysMeasured: number;
  through: string;
}

/**
 * One portfolio's season so far: from the last value before the season
 * began (its baseline) to the last value on or before `through`, against the
 * benchmark over the same two dates. `index` is the time-weighted
 * performance index, so money added from outside moves nothing.
 */
export const measure = (
  index: readonly Point[],
  benchmark: readonly Point[],
  startsOn: string,
  through: string
): Measurement | null => {
  const before = index.filter((p) => p.date < startsOn);
  const base = before.length ? before[before.length - 1] : index.find((p) => p.date >= startsOn) ?? null;
  const last = onOrBefore(index, through);
  if (!base || !last || last.date <= base.date || !(base.value > 0)) return null;
  const bBase = onOrBefore(benchmark, base.date);
  const bLast = onOrBefore(benchmark, last.date);
  if (!bBase || !bLast || !(bBase.value > 0)) return null;

  let peak = base.value;
  let maxDrawdown = 0;
  let days = 0;
  for (const p of index) {
    if (p.date <= base.date || p.date > last.date) continue;
    days++;
    peak = Math.max(peak, p.value);
    maxDrawdown = Math.min(maxDrawdown, p.value / peak - 1);
  }
  const seasonReturn = last.value / base.value - 1;
  const benchmarkReturn = bLast.value / bBase.value - 1;
  return {
    seasonReturn,
    benchmarkReturn,
    excessReturn: seasonReturn - benchmarkReturn,
    maxDrawdown,
    daysMeasured: days,
    through: last.date,
  };
};

// ---------------------------------------------------------------------------
// Ranking and the end of a season
// ---------------------------------------------------------------------------
export interface Ranked {
  portfolioId: number;
  excessReturn: number | null;
  maxDrawdown: number | null;
}

/** Best first: most above the market, then the shallower fall, then the older id. */
export const rankOrder = <T extends Ranked>(rows: readonly T[]): T[] =>
  [...rows].sort((a, b) => {
    if (a.excessReturn === null && b.excessReturn === null) return a.portfolioId - b.portfolioId;
    if (a.excessReturn === null) return 1;
    if (b.excessReturn === null) return -1;
    return (
      b.excessReturn - a.excessReturn || (b.maxDrawdown ?? -1) - (a.maxDrawdown ?? -1) || a.portfolioId - b.portfolioId
    );
  });

/** How many of a group of n move up (or down): 20%, at least one once there are three. */
export const zoneSize = (n: number, share: number) => (n >= 3 ? Math.max(1, Math.round(n * share)) : 0);

export const zones = (n: number, league: number) => {
  const up = league < TOP_LEAGUE ? zoneSize(n, RULES.promoteShare) : 0;
  const down = league > BOTTOM_LEAGUE ? Math.min(zoneSize(n, RULES.relegateShare), n - up) : 0;
  return { promoteThrough: up, relegateFrom: down ? n - down + 1 : null };
};

export type Outcome = "promoted" | "relegated" | "stayed";

/**
 * Where each member of a finished group goes. Only a portfolio that was
 * measured can go up; one with no figures (no prices all month) stays.
 */
export const settleGroup = <T extends Ranked>(rows: readonly T[], league: number) => {
  const ranked = rankOrder(rows);
  const { promoteThrough, relegateFrom } = zones(ranked.length, league);
  return ranked.map((row, i) => {
    const rank = i + 1;
    let outcome: Outcome = "stayed";
    if (rank <= promoteThrough && row.excessReturn !== null) outcome = "promoted";
    else if (relegateFrom !== null && rank >= relegateFrom) outcome = "relegated";
    const next = outcome === "promoted" ? league + 1 : outcome === "relegated" ? league - 1 : league;
    return { row, rank, outcome, nextLeague: next };
  });
};

/** Completed positive months in a row, newest last. */
export const greenStreak = (monthlyReturns: readonly number[]) => {
  let n = 0;
  for (let i = monthlyReturns.length - 1; i >= 0 && monthlyReturns[i] > 0; i--) n++;
  return n;
};

/** Month-end values ("YYYY-MM" -> last index value of the month) to monthly returns. */
export const monthlyReturns = (points: readonly Point[], beforeMonth: string) => {
  const ends = new Map<string, number>();
  for (const p of points) if (p.value > 0) ends.set(p.date.slice(0, 7), p.value);
  const months = [...ends.keys()].filter((m) => m < beforeMonth).sort();
  const out: number[] = [];
  for (let i = 1; i < months.length; i++) out.push(ends.get(months[i])! / ends.get(months[i - 1])! - 1);
  return out;
};

// ---------------------------------------------------------------------------
// Discover: exposure that does not depend on return
// ---------------------------------------------------------------------------
export type DiscoverReason = "thoughtful" | "active" | "steady" | "newcomer" | "drawn";

export interface DiscoverCandidate {
  portfolioId: number;
  userId: number;
  /** Last day featured, or null if never. */
  lastFeatured: string | null;
  /** Share of the last 90 days' trades written up with a real reason (40+ characters). */
  reasonedShare: number;
  tradesLast90: number;
  tradesLast7: number;
  greenStreak: number;
  seasonsPlayed: number;
}

export const reasonFor = (c: DiscoverCandidate): DiscoverReason => {
  if (c.tradesLast90 >= 2 && c.reasonedShare >= 0.8) return "thoughtful";
  if (c.greenStreak >= 3) return "steady";
  if (c.tradesLast7 >= 2) return "active";
  if (c.seasonsPlayed === 0) return "newcomer";
  return "drawn";
};

/**
 * Today's picks: those featured longest ago (never first), in a seeded
 * order for the day, preferring different reasons and never two portfolios
 * of one player. Return plays no part, so a weaker portfolio gets the same
 * turn as a strong one.
 */
export const pickDiscover = (candidates: readonly DiscoverCandidate[], day: string, slots: number = RULES.discoverSlots) => {
  const order = shuffle(candidates, seedOf(`discover:${day}`)).sort((a, b) => {
    if (a.lastFeatured === b.lastFeatured) return 0;
    if (a.lastFeatured === null) return -1;
    if (b.lastFeatured === null) return 1;
    return a.lastFeatured < b.lastFeatured ? -1 : 1;
  });
  // Look a little past the front of the queue so the reasons can vary.
  const window = order.slice(0, Math.max(slots * 6, slots));
  const picked: { candidate: DiscoverCandidate; reason: DiscoverReason }[] = [];
  const users = new Set<number>();
  const reasons = new Set<DiscoverReason>();
  for (const pass of [0, 1]) {
    for (const c of window) {
      if (picked.length >= slots) break;
      if (users.has(c.userId) || picked.some((p) => p.candidate.portfolioId === c.portfolioId)) continue;
      const reason = reasonFor(c);
      if (pass === 0 && reasons.has(reason)) continue;
      picked.push({ candidate: c, reason });
      users.add(c.userId);
      reasons.add(reason);
    }
  }
  return picked;
};
