import pool from "../config/db";
import { localDate, localMonth } from "../metrics/calendar";
import { daysBetween, monthEnd, monthStart } from "../professional/periods";
import { loadBenchmark } from "../performance/service";
import {
  assignGroups,
  Competitor,
  DiscoverCandidate,
  DiscoverReason,
  greenStreak,
  LEAGUES,
  measure,
  monthlyReturns,
  pickDiscover,
  Point,
  rankOrder,
  RULES,
  settleGroup,
  zones,
} from "./engine";

/* ===========================================================================
   The Arena: the database side (engine.ts decides, this reads and writes).
   ---------------------------------------------------------------------------
   runArena runs after every valuation job (src/performance/service.ts):
     1. closes the open season once its month is over and its closes are in
        (promotions, relegations, the Hall of Fame);
     2. opens the current month's season and places every eligible portfolio
        in a group within its league;
     3. measures every entry against the benchmark and ranks the groups;
     4. draws today's three Discover portfolios.

   Built for a thousand players and more: every step is a handful of set-
   based queries (no query per portfolio), and the read side keeps one
   in-memory snapshot per season measurement that every request filters.

   Privacy follows the leaderboard's rule: percentages only. No price,
   quantity, cash or value of anyone's portfolio leaves this file.
   =========================================================================== */

const TZ = "Asia/Jerusalem";
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

interface SeasonRow {
  id: number;
  month_key: string;
  starts_on: string;
  ends_on: string;
  status: "active" | "closed";
  benchmark_symbol: string;
  measured_through: string | null;
}

const SEASON_COLUMNS = `id, month_key, to_char(starts_on, 'YYYY-MM-DD') AS starts_on, to_char(ends_on, 'YYYY-MM-DD') AS ends_on,
  status, benchmark_symbol, to_char(measured_through, 'YYYY-MM-DD') AS measured_through`;

const activeSeason = async (): Promise<SeasonRow | null> =>
  (await pool.query(`SELECT ${SEASON_COLUMNS} FROM arena_seasons WHERE status = 'active'`)).rows[0] ?? null;

// ---------------------------------------------------------------------------
// Loading series
// ---------------------------------------------------------------------------
const loadIndex = async (ids: number[], from: string, to: string) => {
  const map = new Map<number, Point[]>();
  if (ids.length === 0) return map;
  const r = await pool.query(
    `SELECT portfolio_id, to_char(date, 'YYYY-MM-DD') AS d, perf_index
     FROM portfolio_daily_values
     WHERE portfolio_id = ANY($1::int[]) AND date BETWEEN $2::date AND $3::date AND perf_index IS NOT NULL
     ORDER BY portfolio_id, date`,
    [ids, from, to]
  );
  for (const row of r.rows) {
    const list = map.get(row.portfolio_id) ?? [];
    list.push({ date: row.d, value: Number(row.perf_index) });
    map.set(row.portfolio_id, list);
  }
  return map;
};

const loadCloses = async (symbol: string, from: string, to: string): Promise<Point[]> =>
  (
    await pool.query(
      `SELECT to_char(date, 'YYYY-MM-DD') AS d, close FROM daily_prices
       WHERE symbol = $1 AND date BETWEEN $2::date AND $3::date ORDER BY date`,
      [symbol, from, to]
    )
  ).rows.map((r) => ({ date: r.d, value: Number(r.close) }));

const addDays = (date: string, n: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

// ---------------------------------------------------------------------------
// Opening a season
// ---------------------------------------------------------------------------

/** Portfolios that may enter a season starting on `startsOn`. */
const eligiblePortfolios = async (startsOn: string) =>
  (
    await pool.query(
      `SELECT p.id AS portfolio_id, p.user_id, COALESCE(s.league, 1) AS league
       FROM portfolios p
       JOIN users u ON u.id = p.user_id
       LEFT JOIN arena_standing s ON s.portfolio_id = p.id
       WHERE NOT u.is_tester
         AND p.status = 'active'
         AND (p.created_at AT TIME ZONE '${TZ}')::date <= $1::date - $2::int
         AND (SELECT COUNT(*) FROM (
               SELECT stock_symbol FROM watchlist w WHERE w.portfolio_id = p.id
               GROUP BY stock_symbol HAVING SUM(quantity) > 0) h) >= $3
       ORDER BY p.id`,
      [startsOn, RULES.minAgeDays, RULES.minHoldings]
    )
  ).rows.map((r) => ({ portfolioId: r.portfolio_id, userId: r.user_id, league: Number(r.league) })) as Competitor[];

/** Completed positive months in a row before `month`, for each portfolio. */
const greenStreaks = async (ids: number[], month: string) => {
  const out = new Map<number, number>();
  if (ids.length === 0) return out;
  // Month-end values only: one row per portfolio per month, not every day.
  const r = await pool.query(
    `SELECT DISTINCT ON (portfolio_id, date_trunc('month', date)) portfolio_id, to_char(date, 'YYYY-MM-DD') AS d, perf_index
     FROM portfolio_daily_values
     WHERE portfolio_id = ANY($1::int[]) AND perf_index IS NOT NULL AND date < $2::date
     ORDER BY portfolio_id, date_trunc('month', date), date DESC`,
    [ids, monthStart(month)]
  );
  const byId = new Map<number, Point[]>();
  for (const row of r.rows) {
    const list = byId.get(row.portfolio_id) ?? [];
    list.push({ date: row.d, value: Number(row.perf_index) });
    byId.set(row.portfolio_id, list);
  }
  for (const id of ids) out.set(id, greenStreak(monthlyReturns(byId.get(id) ?? [], month)));
  return out;
};

const openSeason = async (month: string): Promise<SeasonRow> => {
  const benchmark = (await loadBenchmark()).symbol;
  const startsOn = monthStart(month);
  const competitors = await eligiblePortfolios(startsOn);
  const streaks = await greenStreaks(competitors.map((c) => c.portfolioId), month);
  const groups = assignGroups(competitors, month);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const season = (
      await client.query(
        `INSERT INTO arena_seasons (month_key, starts_on, ends_on, benchmark_symbol)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (month_key) DO NOTHING
         RETURNING ${SEASON_COLUMNS}`,
        [month, startsOn, monthEnd(month), benchmark]
      )
    ).rows[0] as SeasonRow | undefined;
    if (!season) {
      // Another run opened it first.
      await client.query("ROLLBACK");
      return (await pool.query(`SELECT ${SEASON_COLUMNS} FROM arena_seasons WHERE month_key = $1`, [month])).rows[0];
    }
    // Newcomers start at the bottom of the ladder.
    await client.query(
      `INSERT INTO arena_standing (portfolio_id, league, best_league)
       SELECT unnest($1::int[]), 1, 1
       ON CONFLICT (portfolio_id) DO NOTHING`,
      [competitors.map((c) => c.portfolioId)]
    );
    for (const g of groups) {
      const gid = (
        await client.query(`INSERT INTO arena_groups (season_id, league, group_no) VALUES ($1, $2, $3) RETURNING id`, [
          season.id,
          g.league,
          g.groupNo,
        ])
      ).rows[0].id;
      await client.query(
        `INSERT INTO arena_entries (season_id, portfolio_id, user_id, group_id, league, green_streak)
         SELECT $1, p, u, $2, $3, s FROM unnest($4::int[], $5::int[], $6::int[]) AS t(p, u, s)`,
        [
          season.id,
          gid,
          g.league,
          g.members.map((m) => m.portfolioId),
          g.members.map((m) => m.userId),
          g.members.map((m) => streaks.get(m.portfolioId) ?? 0),
        ]
      );
    }
    await client.query(
      `UPDATE arena_standing s SET green_streak = t.g, updated_at = NOW()
       FROM unnest($1::int[], $2::int[]) AS t(p, g) WHERE s.portfolio_id = t.p`,
      [competitors.map((c) => c.portfolioId), competitors.map((c) => streaks.get(c.portfolioId) ?? 0)]
    );
    await client.query("COMMIT");
    console.log(`[arena] season ${month} opened: ${competitors.length} portfolios in ${groups.length} groups`);
    return season;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
};

// ---------------------------------------------------------------------------
// Measuring
// ---------------------------------------------------------------------------
interface EntryRow {
  portfolio_id: number;
  group_id: number;
  league: number;
  green_streak: number;
}

const measureSeason = async (season: SeasonRow, through: string) => {
  const entries = (
    await pool.query(`SELECT portfolio_id, group_id, league, green_streak FROM arena_entries WHERE season_id = $1`, [season.id])
  ).rows as EntryRow[];
  if (entries.length === 0) return { entries, results: new Map<number, ReturnType<typeof measure>>() };

  // Ten days of slack before the start, so a baseline exists over a holiday weekend.
  const from = addDays(season.starts_on, -10);
  const [index, bench] = await Promise.all([
    loadIndex(entries.map((e) => e.portfolio_id), from, through),
    loadCloses(season.benchmark_symbol, from, through),
  ]);
  const results = new Map(entries.map((e) => [e.portfolio_id, measure(index.get(e.portfolio_id) ?? [], bench, season.starts_on, through)]));

  const rows = entries.map((e) => {
    const m = results.get(e.portfolio_id);
    return { ...e, portfolioId: e.portfolio_id, excessReturn: m?.excessReturn ?? null, maxDrawdown: m?.maxDrawdown ?? null };
  });
  const groupRank = new Map<number, number>();
  const byGroup = new Map<number, typeof rows>();
  for (const r of rows) byGroup.set(r.group_id, [...(byGroup.get(r.group_id) ?? []), r]);
  for (const list of byGroup.values()) rankOrder(list).forEach((r, i) => groupRank.set(r.portfolioId, i + 1));
  const overall = new Map<number, number>();
  rankOrder(rows.filter((r) => r.excessReturn !== null)).forEach((r, i) => overall.set(r.portfolioId, i + 1));

  const ids = rows.map((r) => r.portfolioId);
  const pick = (f: (m: NonNullable<ReturnType<typeof measure>>) => number) => ids.map((id) => (results.get(id) ? f(results.get(id)!) : null));
  await pool.query(
    `UPDATE arena_entries e SET
       season_return = t.sr, benchmark_return = t.br, excess_return = t.er, max_drawdown = t.dd,
       days_measured = COALESCE(t.days, 0), group_rank = t.gr, overall_rank = t.orank,
       first_overall_rank = COALESCE(e.first_overall_rank, t.orank), updated_at = NOW()
     FROM unnest($2::int[], $3::numeric[], $4::numeric[], $5::numeric[], $6::numeric[], $7::int[], $8::int[], $9::int[])
       AS t(p, sr, br, er, dd, days, gr, orank)
     WHERE e.season_id = $1 AND e.portfolio_id = t.p`,
    [
      season.id,
      ids,
      pick((m) => m.seasonReturn),
      pick((m) => m.benchmarkReturn),
      pick((m) => m.excessReturn),
      pick((m) => m.maxDrawdown),
      pick((m) => m.daysMeasured),
      ids.map((id) => groupRank.get(id) ?? null),
      ids.map((id) => overall.get(id) ?? null),
    ]
  );
  const latest = [...results.values()].reduce<string | null>((a, m) => (m && (!a || m.through > a) ? m.through : a), null);
  if (latest) await pool.query(`UPDATE arena_seasons SET measured_through = $2 WHERE id = $1`, [season.id, latest]);
  invalidate();
  return { entries, results };
};

// ---------------------------------------------------------------------------
// Closing a season
// ---------------------------------------------------------------------------
const closeSeason = async (season: SeasonRow) => {
  const { entries, results } = await measureSeason(season, season.ends_on);
  const names = new Map<number, { name: string; user_id: number }>(
    (
      await pool.query(`SELECT id, name, user_id FROM portfolios WHERE id = ANY($1::int[])`, [entries.map((e) => e.portfolio_id)])
    ).rows.map((r) => [r.id, { name: r.name, user_id: r.user_id }])
  );
  const rows = entries.map((e) => {
    const m = results.get(e.portfolio_id);
    return { ...e, portfolioId: e.portfolio_id, excessReturn: m?.excessReturn ?? null, maxDrawdown: m?.maxDrawdown ?? null, m };
  });
  const byGroup = new Map<number, typeof rows>();
  for (const r of rows) byGroup.set(r.group_id, [...(byGroup.get(r.group_id) ?? []), r]);

  const settled = [...byGroup.values()].flatMap((list) => settleGroup(list, list[0].league));
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `UPDATE arena_entries e SET final_rank = t.r, outcome = t.o, updated_at = NOW()
       FROM unnest($2::int[], $3::int[], $4::text[]) AS t(p, r, o)
       WHERE e.season_id = $1 AND e.portfolio_id = t.p`,
      [season.id, settled.map((s) => s.row.portfolioId), settled.map((s) => s.rank), settled.map((s) => s.outcome)]
    );
    // The ladder for next month, and the green-month streak carried on.
    await client.query(
      `UPDATE arena_standing s SET
         league = t.l, best_league = GREATEST(s.best_league, t.l), seasons_played = s.seasons_played + 1,
         green_streak = CASE WHEN t.sr IS NULL THEN s.green_streak WHEN t.sr > 0 THEN s.green_streak + 1 ELSE 0 END,
         updated_at = NOW()
       FROM unnest($1::int[], $2::int[], $3::numeric[]) AS t(p, l, sr)
       WHERE s.portfolio_id = t.p`,
      [settled.map((s) => s.row.portfolioId), settled.map((s) => s.nextLeague), settled.map((s) => s.row.m?.seasonReturn ?? null)]
    );
    // The Hall of Fame: the best of each league, among portfolios that were measured.
    for (const { id: league } of LEAGUES) {
      const best = rankOrder(rows.filter((r) => r.league === league && r.excessReturn !== null))[0];
      if (!best || !best.m) continue;
      const p = names.get(best.portfolioId);
      await client.query(
        `INSERT INTO arena_hall_of_fame (season_id, league, portfolio_id, user_id, portfolio_name, excess_return, season_return)
         VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (season_id, league) DO NOTHING`,
        [season.id, league, best.portfolioId, p?.user_id ?? null, p?.name ?? "", best.m.excessReturn, best.m.seasonReturn]
      );
    }
    await client.query(`UPDATE arena_seasons SET status = 'closed', closed_at = NOW() WHERE id = $1`, [season.id]);
    await client.query("COMMIT");
    console.log(
      `[arena] season ${season.month_key} closed: ${settled.filter((s) => s.outcome === "promoted").length} up, ` +
        `${settled.filter((s) => s.outcome === "relegated").length} down`
    );
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  invalidate();
};

// ---------------------------------------------------------------------------
// Discover
// ---------------------------------------------------------------------------
const ensureDiscover = async (season: SeasonRow, day: string) => {
  const existing = await pool.query(`SELECT 1 FROM arena_discover WHERE day = $1 LIMIT 1`, [day]);
  if (existing.rows.length) return;
  const r = await pool.query(
    `SELECT e.portfolio_id, e.user_id, e.green_streak, COALESCE(s.seasons_played, 0) AS seasons_played,
            (SELECT to_char(MAX(d.day), 'YYYY-MM-DD') FROM arena_discover d WHERE d.portfolio_id = e.portfolio_id) AS last_featured,
            COALESCE(t.n90, 0) AS n90, COALESCE(t.reasoned, 0) AS reasoned, COALESCE(t.n7, 0) AS n7
     FROM arena_entries e
     JOIN portfolios p ON p.id = e.portfolio_id AND p.status = 'active'
     LEFT JOIN arena_standing s ON s.portfolio_id = e.portfolio_id
     LEFT JOIN (
       SELECT portfolio_id,
              COUNT(*) AS n90,
              COUNT(*) FILTER (WHERE length(trim(note)) >= 40 AND note NOT LIKE 'Imported from an existing holding%') AS reasoned,
              COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '7 days') AS n7
       FROM trade_notes WHERE created_at > NOW() - INTERVAL '90 days' GROUP BY portfolio_id
     ) t ON t.portfolio_id = e.portfolio_id
     WHERE e.season_id = $1`,
    [season.id]
  );
  const candidates: DiscoverCandidate[] = r.rows.map((row) => ({
    portfolioId: row.portfolio_id,
    userId: row.user_id,
    lastFeatured: row.last_featured,
    reasonedShare: Number(row.n90) ? Number(row.reasoned) / Number(row.n90) : 0,
    tradesLast90: Number(row.n90),
    tradesLast7: Number(row.n7),
    greenStreak: row.green_streak,
    seasonsPlayed: Number(row.seasons_played),
  }));
  const picks = pickDiscover(candidates, day);
  if (picks.length === 0) return;
  await pool.query(
    `INSERT INTO arena_discover (day, slot, portfolio_id, reason)
     SELECT $1, s, p, r FROM unnest($2::int[], $3::int[], $4::text[]) AS t(s, p, r)
     ON CONFLICT (day, slot) DO NOTHING`,
    [day, picks.map((_, i) => i + 1), picks.map((p) => p.candidate.portfolioId), picks.map((p) => p.reason)]
  );
};

// ---------------------------------------------------------------------------
// The job
// ---------------------------------------------------------------------------
let running: Promise<unknown> | null = null;

/** Close, open, measure, draw. One run at a time; safe to call again. */
export const runArena = (now: Date = new Date()) => {
  if (running) return running;
  running = (async () => {
    const today = localDate(now);
    let season = await activeSeason();
    if (season && daysBetween(season.ends_on, today) >= RULES.closeGraceDays) {
      await closeSeason(season);
      season = null;
    }
    if (!season) {
      const month = localMonth(now);
      const existing = (await pool.query(`SELECT ${SEASON_COLUMNS} FROM arena_seasons WHERE month_key = $1`, [month])).rows[0];
      // Between a month's end and its close, the old season stays open.
      season = existing ?? (today > monthEnd(month) ? null : await openSeason(month));
    }
    if (!season || season.status !== "active") return null;
    const through = today < season.ends_on ? today : season.ends_on;
    await measureSeason(season, through);
    await ensureDiscover(season, today);
    return season.month_key;
  })().finally(() => {
    running = null;
  });
  return running;
};

// ---------------------------------------------------------------------------
// The read side: one snapshot per measurement, filtered per request.
// ---------------------------------------------------------------------------
interface SnapRow {
  portfolio_id: number;
  user_id: number;
  group_id: number;
  group_no: number;
  league: number;
  green_streak: number;
  season_return: number | null;
  excess_return: number | null;
  max_drawdown: number | null;
  group_rank: number | null;
  overall_rank: number | null;
  first_overall_rank: number | null;
  name: string;
  owner_name: string;
  nickname: string | null;
  avatar_id: string | null;
  seasons_played: number;
}

interface Snapshot {
  key: string;
  at: number;
  season: SeasonRow;
  rows: SnapRow[];
  byGroup: Map<number, SnapRow[]>;
  rising: { portfolio_id: number; user_id: number; name: string; owner_name: string; nickname: string | null; avatar_id: string | null; league: number | null; ret: number; age: number }[];
}

let cache: Snapshot | null = null;
const invalidate = () => {
  cache = null;
};
const SNAPSHOT_TTL_MS = 5 * 60 * 1000;

const loadSnapshot = async (season: SeasonRow): Promise<Snapshot> => {
  const key = `${season.id}:${season.measured_through ?? ""}`;
  if (cache && cache.key === key && Date.now() - cache.at < SNAPSHOT_TTL_MS) return cache;
  const [entries, rising] = await Promise.all([
    pool.query(
      `SELECT e.portfolio_id, e.user_id, e.group_id, g.group_no, e.league, e.green_streak,
              e.season_return, e.excess_return, e.max_drawdown, e.group_rank, e.overall_rank, e.first_overall_rank,
              p.name, COALESCE(u.display_name, split_part(u.email, '@', 1)) AS owner_name, u.nickname, u.avatar_id,
              COALESCE(s.seasons_played, 0) AS seasons_played
       FROM arena_entries e
       JOIN arena_groups g ON g.id = e.group_id
       JOIN portfolios p ON p.id = e.portfolio_id
       JOIN users u ON u.id = e.user_id
       LEFT JOIN arena_standing s ON s.portfolio_id = e.portfolio_id
       WHERE e.season_id = $1`,
      [season.id]
    ),
    // Rising stars: young portfolios, in the arena yet or not.
    pool.query(
      `SELECT p.id AS portfolio_id, p.user_id, p.name, COALESCE(u.display_name, split_part(u.email, '@', 1)) AS owner_name,
              u.nickname, u.avatar_id, s.league,
              (CURRENT_DATE - (p.created_at AT TIME ZONE '${TZ}')::date) AS age, v.perf_index
       FROM portfolios p
       JOIN users u ON u.id = p.user_id AND NOT u.is_tester
       LEFT JOIN arena_standing s ON s.portfolio_id = p.id
       JOIN LATERAL (
         SELECT perf_index FROM portfolio_daily_values d
         WHERE d.portfolio_id = p.id AND d.perf_index IS NOT NULL ORDER BY d.date DESC LIMIT 1
       ) v ON TRUE
       WHERE p.status = 'active'
         AND p.created_at > NOW() - make_interval(days => $1)
         AND p.created_at <= NOW() - make_interval(days => $2)`,
      [RULES.risingMaxDays, RULES.risingMinDays]
    ),
  ]);
  const rows: SnapRow[] = entries.rows.map((r) => ({
    ...r,
    league: Number(r.league),
    season_return: num(r.season_return),
    excess_return: num(r.excess_return),
    max_drawdown: num(r.max_drawdown),
    seasons_played: Number(r.seasons_played),
  }));
  const byGroup = new Map<number, SnapRow[]>();
  for (const r of rows) byGroup.set(r.group_id, [...(byGroup.get(r.group_id) ?? []), r]);
  for (const list of byGroup.values()) list.sort((a, b) => (a.group_rank ?? 1e9) - (b.group_rank ?? 1e9) || a.portfolio_id - b.portfolio_id);
  cache = {
    key,
    at: Date.now(),
    season,
    rows,
    byGroup,
    rising: rising.rows.map((r) => ({
      portfolio_id: r.portfolio_id,
      user_id: r.user_id,
      name: r.name,
      owner_name: r.owner_name,
      nickname: r.nickname,
      avatar_id: r.avatar_id,
      league: r.league === null ? null : Number(r.league),
      ret: Number(r.perf_index) - 1,
      age: Number(r.age),
    })),
  };
  return cache;
};

const pct = (v: number | null) => (v === null ? null : Math.round(v * 10000) / 100);
const owner = (r: { user_id: number; owner_name: string; nickname: string | null; avatar_id: string | null }) => ({
  id: r.user_id,
  name: r.owner_name,
  nickname: r.nickname,
  avatar_id: r.avatar_id,
});

type BoardKey = "beat_market" | "capital_shield" | "consistency" | "rising_stars" | "climbers";

/** A board: its top five, and where the viewer's best portfolio stands on it. */
const board = <T extends { portfolio_id: number; user_id: number }>(
  key: BoardKey,
  list: T[],
  viewerId: number,
  value: (r: T) => number | null,
  extra: (r: T) => Record<string, unknown>
) => {
  const mineAt = list.findIndex((r) => r.user_id === viewerId);
  return {
    key,
    size: list.length,
    rows: list.slice(0, 5).map((r, i) => ({ place: i + 1, portfolio_id: r.portfolio_id, value: value(r), mine: r.user_id === viewerId, ...extra(r) })),
    me: mineAt < 0 ? null : { place: mineAt + 1, portfolio_id: list[mineAt].portfolio_id, value: value(list[mineAt]) },
  };
};

/** Everything the Arena screen shows, for one viewer. */
export const arenaView = async (viewerId: number, now: Date = new Date()) => {
  let season = await activeSeason();
  if (!season) {
    await runArena(now);
    season = await activeSeason();
  }
  const today = localDate(now);
  const lastClosed = (
    await pool.query(`SELECT id, month_key FROM arena_seasons WHERE status = 'closed' ORDER BY starts_on DESC LIMIT 1`)
  ).rows[0];
  const hall = lastClosed
    ? (
        await pool.query(
          `SELECT h.league, h.portfolio_id, h.portfolio_name, h.excess_return, h.season_return,
                  h.user_id, COALESCE(u.display_name, split_part(u.email, '@', 1)) AS owner_name, u.nickname, u.avatar_id
           FROM arena_hall_of_fame h LEFT JOIN users u ON u.id = h.user_id
           WHERE h.season_id = $1`,
          [lastClosed.id]
        )
      ).rows
    : [];
  const hallOfFame = {
    season: lastClosed?.month_key ?? null,
    champions: LEAGUES.map((l) => {
      const h = hall.find((x) => Number(x.league) === l.id);
      return h
        ? {
            league: l.id,
            portfolio_id: h.portfolio_id,
            name: h.portfolio_name,
            owner: h.user_id ? owner(h) : null,
            excess_pct: pct(num(h.excess_return)),
          }
        : { league: l.id, portfolio_id: null, name: null, owner: null, excess_pct: null };
    }).reverse(),
  };

  // The viewer's own portfolios: competing, or why not yet.
  const own = (
    await pool.query(
      `SELECT p.id, p.name, (p.created_at AT TIME ZONE '${TZ}')::date AS opened,
              (CURRENT_DATE - (p.created_at AT TIME ZONE '${TZ}')::date) AS age,
              (SELECT COUNT(*) FROM (SELECT stock_symbol FROM watchlist w WHERE w.portfolio_id = p.id
                 GROUP BY stock_symbol HAVING SUM(quantity) > 0) h)::int AS holdings,
              s.league AS standing_league, u.is_tester
       FROM portfolios p JOIN users u ON u.id = p.user_id LEFT JOIN arena_standing s ON s.portfolio_id = p.id
       WHERE p.user_id = $1 AND p.status = 'active' ORDER BY p.id`,
      [viewerId]
    )
  ).rows;

  if (!season) {
    return { season: null, leagues: [], hall_of_fame: hallOfFame, mine: [], boards: [], discover: [], rules: RULES, today };
  }
  const snap = await loadSnapshot(season);
  const daysTotal = daysBetween(season.starts_on, season.ends_on) + 1;
  const daysLeft = Math.max(0, daysBetween(today, season.ends_on));

  const groupRows = (groupId: number) => {
    const list = snap.byGroup.get(groupId) ?? [];
    return list.map((r) => ({
      rank: r.group_rank,
      portfolio_id: r.portfolio_id,
      name: r.name,
      owner: owner(r),
      excess_pct: pct(r.excess_return),
      mine: r.user_id === viewerId,
    }));
  };

  const mine = own.map((p) => {
    const e = snap.rows.find((r) => r.portfolio_id === p.id);
    if (e) {
      const size = snap.byGroup.get(e.group_id)?.length ?? 0;
      const z = zones(size, e.league);
      const zone =
        e.group_rank === null ? "unranked" : e.group_rank <= z.promoteThrough ? "promote" : z.relegateFrom !== null && e.group_rank >= z.relegateFrom ? "relegate" : "safe";
      return {
        portfolio_id: p.id,
        name: p.name,
        state: "competing" as const,
        league: e.league,
        group_id: e.group_id,
        group_no: e.group_no,
        group_size: size,
        rank: e.group_rank,
        excess_pct: pct(e.excess_return),
        promote_through: z.promoteThrough,
        relegate_from: z.relegateFrom,
        zone,
        group: groupRows(e.group_id),
      };
    }
    const tooYoung = Number(p.age) < RULES.minAgeDays;
    return {
      portfolio_id: p.id,
      name: p.name,
      state: "waiting" as const,
      league: p.standing_league === null ? 1 : Number(p.standing_league),
      reason: p.is_tester ? "tester" : tooYoung ? "too_young" : p.holdings < RULES.minHoldings ? "few_holdings" : "next_season",
      days_to_eligible: tooYoung ? RULES.minAgeDays - Number(p.age) : 0,
      holdings: p.holdings,
    };
  });

  const leagueCounts = LEAGUES.map((l) => ({
    league: l.id,
    key: l.key,
    name: l.name,
    portfolios: snap.rows.filter((r) => r.league === l.id).length,
    mine: snap.rows.filter((r) => r.league === l.id && r.user_id === viewerId).length,
  })).reverse();

  const measured = snap.rows.filter((r) => r.excess_return !== null);
  const ident = (r: SnapRow) => ({ name: r.name, owner: owner(r), league: r.league });
  const boards = [
    board("beat_market", [...measured].sort((a, b) => (a.overall_rank ?? 1e9) - (b.overall_rank ?? 1e9)), viewerId, (r) => pct(r.excess_return), ident),
    board(
      "capital_shield",
      measured.filter((r) => (r.season_return ?? 0) > 0).sort((a, b) => (b.max_drawdown ?? -1) - (a.max_drawdown ?? -1) || (b.excess_return ?? 0) - (a.excess_return ?? 0)),
      viewerId,
      (r) => pct(r.max_drawdown),
      ident
    ),
    board(
      "consistency",
      snap.rows.filter((r) => r.green_streak > 0).sort((a, b) => b.green_streak - a.green_streak || (b.excess_return ?? -1) - (a.excess_return ?? -1)),
      viewerId,
      (r) => r.green_streak,
      ident
    ),
    board(
      "rising_stars",
      [...snap.rising].sort((a, b) => b.ret - a.ret),
      viewerId,
      (r) => pct(r.ret),
      (r) => ({ name: r.name, owner: owner(r), league: r.league, age_days: r.age })
    ),
    board(
      "climbers",
      measured
        .filter((r) => r.first_overall_rank !== null && r.overall_rank !== null && r.first_overall_rank > r.overall_rank)
        .sort((a, b) => b.first_overall_rank! - b.overall_rank! - (a.first_overall_rank! - a.overall_rank!)),
      viewerId,
      (r) => r.first_overall_rank! - r.overall_rank!,
      ident
    ),
  ];

  const picks = (
    await pool.query(`SELECT slot, portfolio_id, reason FROM arena_discover WHERE day = $1 ORDER BY slot`, [today])
  ).rows;
  const discover = picks
    .map((d) => {
      const r = snap.rows.find((x) => x.portfolio_id === d.portfolio_id);
      if (!r) return null;
      return {
        portfolio_id: r.portfolio_id,
        name: r.name,
        owner: owner(r),
        league: r.league,
        excess_pct: pct(r.excess_return),
        seasons_played: r.seasons_played,
        reason: d.reason as DiscoverReason,
        mine: r.user_id === viewerId,
      };
    })
    .filter(Boolean);

  return {
    season: {
      key: season.month_key,
      starts_on: season.starts_on,
      ends_on: season.ends_on,
      measured_through: season.measured_through,
      days_total: daysTotal,
      days_left: daysLeft,
      benchmark: "S&P 500",
      portfolios: snap.rows.length,
    },
    leagues: leagueCounts,
    hall_of_fame: hallOfFame,
    mine,
    boards,
    discover,
    rules: RULES,
    today,
  };
};
