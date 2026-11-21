import { describe, expect, it } from "vitest";
import {
  assignGroups,
  Competitor,
  DiscoverCandidate,
  greenStreak,
  groupCount,
  measure,
  monthlyReturns,
  pickDiscover,
  rankOrder,
  settleGroup,
  zones,
} from "./engine";

// A synthetic arena: 1,000 players, most with one or two portfolios, some
// with five, spread over the leagues the way a mature arena would be.
const population = (players = 1000) => {
  const out: Competitor[] = [];
  let id = 1;
  for (let u = 1; u <= players; u++) {
    const count = u % 50 === 0 ? 5 : u % 3 === 0 ? 2 : 1;
    for (let k = 0; k < count; k++) {
      const r = (u * 7 + k * 13) % 100;
      const league = r < 55 ? 1 : r < 80 ? 2 : r < 93 ? 3 : r < 98 ? 4 : 5;
      out.push({ portfolioId: id++, userId: u, league });
    }
  }
  return out;
};

describe("groups", () => {
  it("splits every league into groups of about 30, with every portfolio placed once", () => {
    const all = population();
    const groups = assignGroups(all, "2026-11");
    expect(groups.flatMap((g) => g.members).length).toBe(all.length);
    expect(new Set(groups.flatMap((g) => g.members.map((m) => m.portfolioId))).size).toBe(all.length);
    for (const g of groups) {
      const leagueSize = all.filter((c) => c.league === g.league).length;
      if (leagueSize >= 30) {
        expect(g.members.length).toBeGreaterThanOrEqual(20);
        expect(g.members.length).toBeLessThanOrEqual(45);
      }
    }
  });

  it("never puts two portfolios of one player in the same group when the league has room", () => {
    const groups = assignGroups(population(), "2026-11");
    for (const g of groups) {
      const users = g.members.map((m) => m.userId);
      const leagueGroups = groups.filter((x) => x.league === g.league).length;
      const dup = users.length - new Set(users).size;
      // Only a player with more portfolios in a league than it has groups can repeat.
      if (leagueGroups >= 5) expect(dup).toBe(0);
    }
  });

  it("draws the same groups for the same season every time, and different ones next season", () => {
    const all = population(200);
    const a = assignGroups(all, "2026-11").map((g) => g.members.map((m) => m.portfolioId).join(","));
    const b = assignGroups(all, "2026-11").map((g) => g.members.map((m) => m.portfolioId).join(","));
    const c = assignGroups(all, "2026-12").map((g) => g.members.map((m) => m.portfolioId).join(","));
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
  });

  it("keeps every group within one portfolio of the others", () => {
    const groups = assignGroups(population(), "2026-11");
    for (const league of [1, 2, 3, 4, 5]) {
      const sizes = groups.filter((g) => g.league === league).map((g) => g.members.length);
      if (sizes.length) expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
    }
  });

  it("places a million portfolios in seconds, not hours", () => {
    const all = population(700_000); // ~1,000,000 portfolios
    expect(all.length).toBeGreaterThan(950_000);
    const t = Date.now();
    const groups = assignGroups(all, "2026-11");
    expect(Date.now() - t).toBeLessThan(10_000);
    expect(groups.reduce((n, g) => n + g.members.length, 0)).toBe(all.length);
    const big = groups.filter((g) => g.league === 1);
    expect(big.length).toBeGreaterThan(15_000);
  }, 30_000);

  it("sizes groups around the target", () => {
    expect(groupCount(8)).toBe(1);
    expect(groupCount(44)).toBe(1);
    expect(groupCount(46)).toBe(2);
    expect(groupCount(550)).toBe(18);
  });
});

describe("measurement", () => {
  const days = (from: number, values: number[]) =>
    values.map((value, i) => ({ date: `2026-11-${String(from + i).padStart(2, "0")}`, value }));

  it("measures from the last value before the season against the benchmark on the same dates", () => {
    const index = [{ date: "2026-10-31", value: 1.0 }, ...days(1, [1.02, 1.05, 0.99, 1.1])];
    const bench = [{ date: "2026-10-31", value: 500 }, ...days(1, [505, 510, 505, 520])];
    const m = measure(index, bench, "2026-11-01", "2026-11-30")!;
    expect(m.seasonReturn).toBeCloseTo(0.1);
    expect(m.benchmarkReturn).toBeCloseTo(0.04);
    expect(m.excessReturn).toBeCloseTo(0.06);
    expect(m.maxDrawdown).toBeCloseTo(0.99 / 1.05 - 1);
    expect(m.daysMeasured).toBe(4);
    expect(m.through).toBe("2026-11-04");
  });

  it("uses the benchmark's last close on or before a weekend date", () => {
    const index = [{ date: "2026-10-31", value: 1 }, { date: "2026-11-01", value: 1.01 }];
    const bench = [{ date: "2026-10-30", value: 100 }];
    const m = measure(index, bench, "2026-11-01", "2026-11-30")!;
    expect(m.benchmarkReturn).toBe(0);
    expect(m.excessReturn).toBeCloseTo(0.01);
  });

  it("returns nothing without two dates to compare", () => {
    expect(measure([{ date: "2026-10-31", value: 1 }], [{ date: "2026-10-31", value: 1 }], "2026-11-01", "2026-11-30")).toBeNull();
  });
});

describe("the end of a season", () => {
  const group = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ portfolioId: i + 1, excessReturn: (n - i) / 100, maxDrawdown: -0.05 }));

  it("moves the top 20% up and the bottom 20% down in a middle league", () => {
    const settled = settleGroup(group(30), 3);
    expect(settled.filter((s) => s.outcome === "promoted").map((s) => s.rank)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(settled.filter((s) => s.outcome === "relegated").map((s) => s.rank)).toEqual([25, 26, 27, 28, 29, 30]);
    expect(settled.find((s) => s.rank === 1)!.nextLeague).toBe(4);
    expect(settled.find((s) => s.rank === 30)!.nextLeague).toBe(2);
  });

  it("has nowhere to go above Mega Cap or below Startup", () => {
    expect(settleGroup(group(30), 5).some((s) => s.outcome === "promoted")).toBe(false);
    expect(settleGroup(group(30), 1).some((s) => s.outcome === "relegated")).toBe(false);
  });

  it("keeps small groups sensible", () => {
    expect(zones(8, 3)).toEqual({ promoteThrough: 2, relegateFrom: 7 });
    expect(zones(2, 3)).toEqual({ promoteThrough: 0, relegateFrom: null });
  });

  it("ranks unmeasured portfolios last and never promotes them", () => {
    const rows = [
      { portfolioId: 1, excessReturn: null, maxDrawdown: null },
      { portfolioId: 2, excessReturn: -0.02, maxDrawdown: -0.1 },
      { portfolioId: 3, excessReturn: 0.03, maxDrawdown: -0.01 },
    ];
    expect(rankOrder(rows).map((r) => r.portfolioId)).toEqual([3, 2, 1]);
  });

  it("breaks a tie on return with the shallower fall", () => {
    const rows = [
      { portfolioId: 1, excessReturn: 0.05, maxDrawdown: -0.2 },
      { portfolioId: 2, excessReturn: 0.05, maxDrawdown: -0.03 },
    ];
    expect(rankOrder(rows)[0].portfolioId).toBe(2);
  });
});

describe("green months", () => {
  it("counts completed positive months back from the newest", () => {
    expect(greenStreak([0.01, -0.02, 0.03, 0.01, 0.02])).toBe(3);
    expect(greenStreak([0.01, -0.01])).toBe(0);
  });

  it("builds monthly returns from month-end values, leaving out the current month", () => {
    const pts = [
      { date: "2026-08-31", value: 1 },
      { date: "2026-09-30", value: 1.1 },
      { date: "2026-10-31", value: 1.21 },
      { date: "2026-11-15", value: 1.0 },
    ];
    const r = monthlyReturns(pts, "2026-11");
    expect(r.map((x) => Math.round(x * 100) / 100)).toEqual([0.1, 0.1]);
  });
});

describe("discover", () => {
  const candidate = (i: number, over: Partial<DiscoverCandidate> = {}): DiscoverCandidate => ({
    portfolioId: i,
    userId: i,
    lastFeatured: null,
    reasonedShare: 0,
    tradesLast90: 0,
    tradesLast7: 0,
    greenStreak: 0,
    seasonsPlayed: 1,
    ...over,
  });

  it("picks three portfolios of three different players, the same three all day", () => {
    const pool = Array.from({ length: 1000 }, (_, i) => candidate(i + 1, { userId: Math.floor(i / 2) + 1 }));
    const a = pickDiscover(pool, "2026-11-21");
    expect(a).toHaveLength(3);
    expect(new Set(a.map((p) => p.candidate.userId)).size).toBe(3);
    expect(pickDiscover(pool, "2026-11-21").map((p) => p.candidate.portfolioId)).toEqual(a.map((p) => p.candidate.portfolioId));
  });

  it("gives everyone a turn before anyone is featured twice", () => {
    const featured = new Map<number, string>();
    const pool = () => Array.from({ length: 30 }, (_, i) => candidate(i + 1, { lastFeatured: featured.get(i + 1) ?? null }));
    for (let d = 1; d <= 10; d++) {
      const day = `2026-11-${String(d).padStart(2, "0")}`;
      for (const p of pickDiscover(pool(), day)) featured.set(p.candidate.portfolioId, day);
    }
    expect(featured.size).toBe(30);
  });

  it("does not look at return at all, and names an honest reason", () => {
    const [p] = pickDiscover([candidate(1, { tradesLast90: 5, reasonedShare: 0.9 })], "2026-11-21");
    expect(p.reason).toBe("thoughtful");
    const [q] = pickDiscover([candidate(2)], "2026-11-21");
    expect(q.reason).toBe("drawn");
  });
});
