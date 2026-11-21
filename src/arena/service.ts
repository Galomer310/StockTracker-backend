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
  RULES,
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
     3. measures every entry against the benchmark, then ranks the groups
        and every board;
     4. refreshes rising stars and draws today's three Discover portfolios.

   Built for millions of portfolios:
     - the job works in batches of BATCH portfolios, and every rank, close
       and promotion is ONE set-based statement in the database, never a
       query per portfolio or a season held in memory;
     - the screen reads only what it shows, through indexes: the viewer's
       groups (about 30 rows each), the top five of each board, the viewer's
       own places, and today's three Discover picks. Its cost does not grow
       with the size of the Arena.
   Run the job on a worker, not on the servers that answer requests (see
   ARENA_HOURS in server.ts).

   Privacy follows the leaderboard's rule: percentages only. No price,
   quantity, cash or value of anyone's portfolio leaves this file.
   =========================================================================== */

const TZ = "Asia/Jerusalem";
const BATCH = 5000;
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const batches = <T>(items: T[], size = BATCH) => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

interface SeasonRow {
  id: number;
  month_key: string;
  starts_on: string;
  ends_on: string;
  status: "active" | "closed";
  benchmark_symbol: string;
  measured_through: string | null;
  stats: { portfolios?: number; leagues?: Record<string, number>; boards?: Record<string, number> };
}

const SEASON_COLUMNS = `id, month_key, to_char(starts_on, 'YYYY-MM-DD') AS starts_on, to_char(ends_on, 'YYYY-MM-DD') AS ends_on,
  status, benchmark_symbol, to_char(measured_through, 'YYYY-MM-DD') AS measured_through, stats`;

const activeSeason = async (): Promise<SeasonRow | null> =>
  (await pool.query(`SELECT ${SEASON_COLUMNS} FROM arena_seasons WHERE status = 'active'`)).rows[0] ?? null;

const addDays = (date: string, n: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

// ---------------------------------------------------------------------------
// Series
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
    const list = map.get(row.portfolio_id);
    const p = { date: row.d, value: Number(row.perf_index) };
    if (list) list.push(p);
    else map.set(row.portfolio_id, [p]);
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

// ---------------------------------------------------------------------------
// Opening a season
// ---------------------------------------------------------------------------

/** Portfolios that may enter a season starting on `startsOn`, with their standing. */
const eligiblePortfolios = async (startsOn: string) =>
  (
    await pool.query(
      `WITH held AS (
         SELECT portfolio_id, COUNT(*) AS n FROM (
           SELECT portfolio_id, stock_symbol FROM watchlist GROUP BY portfolio_id, stock_symbol HAVING SUM(quantity) > 0
         ) h GROUP BY portfolio_id
       )
       SELECT p.id AS portfolio_id, p.user_id, COALESCE(s.league, 1) AS league, s.green_streak
       FROM portfolios p
       JOIN users u ON u.id = p.user_id AND NOT u.is_tester
       JOIN held ON held.portfolio_id = p.id AND held.n >= $3
       LEFT JOIN arena_standing s ON s.portfolio_id = p.id
       WHERE p.status = 'active' AND (p.created_at AT TIME ZONE '${TZ}')::date <= $1::date - $2::int`,
      [startsOn, RULES.minAgeDays, RULES.minHoldings]
    )
  ).rows.map((r) => ({
    portfolioId: r.portfolio_id as number,
    userId: r.user_id as number,
    league: Number(r.league),
    streak: r.green_streak === null ? null : Number(r.green_streak),
  }));

/** Completed positive months in a row before `month`, for portfolios new to the Arena. */
const greenStreaks = async (ids: number[], month: string) => {
  const out = new Map<number, number>();
  for (const part of batches(ids)) {
    // Month-end values only: one row per portfolio per month, not every day.
    const r = await pool.query(
      `SELECT DISTINCT ON (portfolio_id, date_trunc('month', date)) portfolio_id, to_char(date, 'YYYY-MM-DD') AS d, perf_index
       FROM portfolio_daily_values
       WHERE portfolio_id = ANY($1::int[]) AND perf_index IS NOT NULL AND date < $2::date
       ORDER BY portfolio_id, date_trunc('month', date), date DESC`,
      [part, monthStart(month)]
    );
    const byId = new Map<number, Point[]>();
    for (const row of r.rows) {
      const list = byId.get(row.portfolio_id) ?? [];
      list.push({ date: row.d, value: Number(row.perf_index) });
      byId.set(row.portfolio_id, list);
    }
    for (const id of part) out.set(id, greenStreak(monthlyReturns(byId.get(id) ?? [], month)));
  }
  return out;
};

const openSeason = async (month: string): Promise<SeasonRow> => {
  const benchmark = (await loadBenchmark()).symbol;
  const startsOn = monthStart(month);
  const eligible = await eligiblePortfolios(startsOn);
  // A streak carries over between seasons; only newcomers are read from history.
  const fresh = await greenStreaks(eligible.filter((e) => e.streak === null).map((e) => e.portfolioId), month);
  const streakOf = new Map(eligible.map((e) => [e.portfolioId, e.streak ?? fresh.get(e.portfolioId) ?? 0]));
  const groups = assignGroups(eligible as Competitor[], month);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const season = (
      await client.query(
        `INSERT INTO arena_seasons (month_key, starts_on, ends_on, benchmark_symbol)
         VALUES ($1, $2, $3, $4) ON CONFLICT (month_key) DO NOTHING RETURNING ${SEASON_COLUMNS}`,
        [month, startsOn, monthEnd(month), benchmark]
      )
    ).rows[0] as SeasonRow | undefined;
    if (!season) {
      await client.query("ROLLBACK");
      return (await pool.query(`SELECT ${SEASON_COLUMNS} FROM arena_seasons WHERE month_key = $1`, [month])).rows[0];
    }
    for (const part of batches(eligible.filter((e) => e.streak === null))) {
      await client.query(
        `INSERT INTO arena_standing (portfolio_id, league, best_league, green_streak)
         SELECT p, 1, 1, g FROM unnest($1::int[], $2::int[]) AS t(p, g)
         ON CONFLICT (portfolio_id) DO NOTHING`,
        [part.map((e) => e.portfolioId), part.map((e) => streakOf.get(e.portfolioId) ?? 0)]
      );
    }
    // Every group in one statement, then every entry in batches.
    const gids = new Map<string, number>();
    for (const part of batches(groups)) {
      const r = await client.query(
        `INSERT INTO arena_groups (season_id, league, group_no)
         SELECT $1, l, n FROM unnest($2::int[], $3::int[]) AS t(l, n)
         RETURNING id, league, group_no`,
        [season.id, part.map((g) => g.league), part.map((g) => g.groupNo)]
      );
      for (const row of r.rows) gids.set(`${row.league}:${row.group_no}`, row.id);
    }
    const entries = groups.flatMap((g) => g.members.map((m) => ({ ...m, groupId: gids.get(`${g.league}:${g.groupNo}`)! })));
    for (const part of batches(entries)) {
      await client.query(
        `INSERT INTO arena_entries (season_id, portfolio_id, user_id, group_id, league, green_streak)
         SELECT $1, p, u, g, l, s FROM unnest($2::int[], $3::int[], $4::int[], $5::int[], $6::int[]) AS t(p, u, g, l, s)`,
        [
          season.id,
          part.map((e) => e.portfolioId),
          part.map((e) => e.userId),
          part.map((e) => e.groupId),
          part.map((e) => e.league),
          part.map((e) => streakOf.get(e.portfolioId) ?? 0),
        ]
      );
    }
    await client.query("COMMIT");
    console.log(`[arena] season ${month} opened: ${entries.length} portfolios in ${groups.length} groups`);
    return season;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
};

// ---------------------------------------------------------------------------
// Measuring and ranking
// ---------------------------------------------------------------------------

// The group order is engine.rankOrder's, in SQL: most above the market, then
// the shallower fall, then the older portfolio; unmeasured last.
const GROUP_ORDER = `excess_return DESC NULLS LAST, COALESCE(max_drawdown, -1) DESC, portfolio_id`;

/** Every rank of a season, for every board, in one pass over the season. */
const rankSeason = async (seasonId: number) => {
  await pool.query(
    `UPDATE arena_entries e SET
       group_rank = r.gr,
       overall_rank = r.orank,
       first_overall_rank = COALESCE(e.first_overall_rank, r.orank),
       shield_rank = r.sr,
       consistency_rank = r.cr
     FROM (
       SELECT portfolio_id,
              ROW_NUMBER() OVER (PARTITION BY group_id ORDER BY ${GROUP_ORDER}) AS gr,
              CASE WHEN excess_return IS NOT NULL
                   THEN ROW_NUMBER() OVER (ORDER BY ${GROUP_ORDER}) END AS orank,
              CASE WHEN season_return > 0
                   THEN ROW_NUMBER() OVER (PARTITION BY (season_return > 0) ORDER BY max_drawdown DESC, excess_return DESC, portfolio_id) END AS sr,
              CASE WHEN green_streak > 0
                   THEN ROW_NUMBER() OVER (PARTITION BY (green_streak > 0) ORDER BY green_streak DESC, excess_return DESC NULLS LAST, portfolio_id) END AS cr
       FROM arena_entries WHERE season_id = $1
     ) r
     WHERE e.season_id = $1 AND e.portfolio_id = r.portfolio_id`,
    [seasonId]
  );
  // Climbers: places gained since the season's first measurement.
  await pool.query(
    `UPDATE arena_entries e SET climb = r.climb, climb_rank = r.cr
     FROM (
       SELECT portfolio_id, first_overall_rank - overall_rank AS climb,
              CASE WHEN first_overall_rank - overall_rank > 0
                   THEN ROW_NUMBER() OVER (PARTITION BY (first_overall_rank - overall_rank > 0)
                                           ORDER BY first_overall_rank - overall_rank DESC, overall_rank, portfolio_id) END AS cr
       FROM arena_entries WHERE season_id = $1
     ) r
     WHERE e.season_id = $1 AND e.portfolio_id = r.portfolio_id`,
    [seasonId]
  );
};

const measureSeason = async (season: SeasonRow, through: string) => {
  const ids = (await pool.query(`SELECT portfolio_id FROM arena_entries WHERE season_id = $1 ORDER BY portfolio_id`, [season.id])).rows.map(
    (r) => r.portfolio_id as number
  );
  // Ten days of slack before the start, so a baseline exists over a holiday weekend.
  const from = addDays(season.starts_on, -10);
  const bench = await loadCloses(season.benchmark_symbol, from, through);
  let latest: string | null = null;

  for (const part of batches(ids)) {
    const index = await loadIndex(part, from, through);
    const m = part.map((id) => measure(index.get(id) ?? [], bench, season.starts_on, through));
    for (const x of m) if (x && (!latest || x.through > latest)) latest = x.through;
    await pool.query(
      `UPDATE arena_entries e SET
         season_return = t.sr, benchmark_return = t.br, excess_return = t.er, max_drawdown = t.dd,
         days_measured = COALESCE(t.days, 0), updated_at = NOW()
       FROM unnest($2::int[], $3::numeric[], $4::numeric[], $5::numeric[], $6::numeric[], $7::int[]) AS t(p, sr, br, er, dd, days)
       WHERE e.season_id = $1 AND e.portfolio_id = t.p`,
      [
        season.id,
        part,
        m.map((x) => x?.seasonReturn ?? null),
        m.map((x) => x?.benchmarkReturn ?? null),
        m.map((x) => x?.excessReturn ?? null),
        m.map((x) => x?.maxDrawdown ?? null),
        m.map((x) => x?.daysMeasured ?? null),
      ]
    );
  }
  await rankSeason(season.id);

  // What the screen shows without counting the season on every request.
  await pool.query(
    `UPDATE arena_seasons s SET measured_through = COALESCE($2::date, s.measured_through), stats = jsonb_build_object(
       'portfolios', (SELECT COUNT(*) FROM arena_entries WHERE season_id = $1),
       'leagues', COALESCE((SELECT jsonb_object_agg(league, n) FROM (
          SELECT league, COUNT(*) AS n FROM arena_entries WHERE season_id = $1 GROUP BY league) x), '{}'::jsonb),
       'boards', jsonb_build_object(
          'beat_market', (SELECT COUNT(*) FROM arena_entries WHERE season_id = $1 AND overall_rank IS NOT NULL),
          'capital_shield', (SELECT COUNT(*) FROM arena_entries WHERE season_id = $1 AND shield_rank IS NOT NULL),
          'consistency', (SELECT COUNT(*) FROM arena_entries WHERE season_id = $1 AND consistency_rank IS NOT NULL),
          'climbers', (SELECT COUNT(*) FROM arena_entries WHERE season_id = $1 AND climb_rank IS NOT NULL),
          'rising_stars', (SELECT COUNT(*) FROM arena_rising)))
     WHERE s.id = $1`,
    [season.id, latest]
  );
  invalidate();
};

// ---------------------------------------------------------------------------
// Closing a season: promotions, relegations and the Hall of Fame, set-based.
// The zones are engine.zones in SQL: 20% (at least one from three up) at
// each end, nobody above Mega Cap or below Startup, and only a measured
// portfolio can go up.
// ---------------------------------------------------------------------------
const closeSeason = async (season: SeasonRow) => {
  await measureSeason(season, season.ends_on);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Only one closer, however many servers run the job: the row lock makes
    // a second one wait, and it then finds the season already closed.
    const open = await client.query(`SELECT id FROM arena_seasons WHERE id = $1 AND status = 'active' FOR UPDATE`, [season.id]);
    if (open.rows.length === 0) {
      await client.query("ROLLBACK");
      return;
    }
    await client.query(
      `WITH g AS (
         SELECT portfolio_id, league, group_rank, excess_return, COUNT(*) OVER (PARTITION BY group_id) AS n
         FROM arena_entries WHERE season_id = $1
       ), z AS (
         SELECT *, CASE WHEN league < 5 AND n >= 3 THEN GREATEST(1, ROUND(n * $2::numeric)) ELSE 0 END AS up,
                   CASE WHEN league > 1 AND n >= 3 THEN GREATEST(1, ROUND(n * $3::numeric)) ELSE 0 END AS down0
         FROM g
       ), o AS (
         SELECT portfolio_id, group_rank,
                CASE WHEN group_rank <= up AND excess_return IS NOT NULL THEN 'promoted'
                     WHEN LEAST(down0, n - up) > 0 AND group_rank >= n - LEAST(down0, n - up) + 1 THEN 'relegated'
                     ELSE 'stayed' END AS outcome
         FROM z
       )
       UPDATE arena_entries e SET final_rank = o.group_rank, outcome = o.outcome, updated_at = NOW()
       FROM o WHERE e.season_id = $1 AND e.portfolio_id = o.portfolio_id`,
      [season.id, RULES.promoteShare, RULES.relegateShare]
    );
    await client.query(
      `UPDATE arena_standing s SET
         league = e.league + CASE e.outcome WHEN 'promoted' THEN 1 WHEN 'relegated' THEN -1 ELSE 0 END,
         best_league = GREATEST(s.best_league, e.league + CASE e.outcome WHEN 'promoted' THEN 1 WHEN 'relegated' THEN -1 ELSE 0 END),
         seasons_played = s.seasons_played + 1,
         green_streak = CASE WHEN e.season_return IS NULL THEN s.green_streak WHEN e.season_return > 0 THEN s.green_streak + 1 ELSE 0 END,
         updated_at = NOW()
       FROM arena_entries e
       WHERE e.season_id = $1 AND s.portfolio_id = e.portfolio_id`,
      [season.id]
    );
    await client.query(
      `INSERT INTO arena_hall_of_fame (season_id, league, portfolio_id, user_id, portfolio_name, excess_return, season_return)
       SELECT DISTINCT ON (e.league) $1, e.league, e.portfolio_id, e.user_id, p.name, e.excess_return, e.season_return
       FROM arena_entries e JOIN portfolios p ON p.id = e.portfolio_id
       WHERE e.season_id = $1 AND e.excess_return IS NOT NULL
       ORDER BY e.league, ${GROUP_ORDER.replace(/(excess_return|max_drawdown|portfolio_id)/g, "e.$1")}
       ON CONFLICT (season_id, league) DO NOTHING`,
      [season.id]
    );
    await client.query(`UPDATE arena_seasons SET status = 'closed', closed_at = NOW() WHERE id = $1`, [season.id]);
    await client.query("COMMIT");
    const o = await pool.query(`SELECT outcome, COUNT(*) AS n FROM arena_entries WHERE season_id = $1 GROUP BY outcome`, [season.id]);
    console.log(`[arena] season ${season.month_key} closed: ${o.rows.map((r) => `${r.n} ${r.outcome}`).join(", ")}`);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  invalidate();
};

// ---------------------------------------------------------------------------
// Rising stars and Discover
// ---------------------------------------------------------------------------
const refreshRising = async () => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM arena_rising");
    await client.query(
      `INSERT INTO arena_rising (portfolio_id, user_id, return_since, age_days, rank)
       SELECT p.id, p.user_id, v.perf_index - 1, CURRENT_DATE - (p.created_at AT TIME ZONE '${TZ}')::date,
              ROW_NUMBER() OVER (ORDER BY v.perf_index DESC, p.id)
       FROM portfolios p
       JOIN users u ON u.id = p.user_id AND NOT u.is_tester
       JOIN LATERAL (
         SELECT perf_index FROM portfolio_daily_values d
         WHERE d.portfolio_id = p.id AND d.perf_index IS NOT NULL ORDER BY d.date DESC LIMIT 1
       ) v ON TRUE
       WHERE p.status = 'active'
         AND p.created_at > NOW() - make_interval(days => $1)
         AND p.created_at <= NOW() - make_interval(days => $2)`,
      [RULES.risingMaxDays, RULES.risingMinDays]
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
};

const ensureDiscover = async (season: SeasonRow, day: string) => {
  const existing = await pool.query(`SELECT 1 FROM arena_discover WHERE day = $1 LIMIT 1`, [day]);
  if (existing.rows.length) return;
  // The front of the queue only: those featured longest ago (never first),
  // in an order fixed for the day. One indexed read, whatever the Arena's size.
  const front = (
    await pool.query(
      `SELECT e.portfolio_id, e.user_id, e.green_streak, s.seasons_played, to_char(s.last_featured, 'YYYY-MM-DD') AS last_featured
       FROM arena_entries e
       JOIN arena_standing s ON s.portfolio_id = e.portfolio_id
       JOIN portfolios p ON p.id = e.portfolio_id AND p.status = 'active'
       WHERE e.season_id = $1
       ORDER BY s.last_featured NULLS FIRST, md5(e.portfolio_id::text || $2)
       LIMIT $3`,
      [season.id, day, RULES.discoverSlots * 6]
    )
  ).rows;
  if (front.length === 0) return;
  const stats = new Map(
    (
      await pool.query(
        `SELECT portfolio_id, COUNT(*) AS n90,
                COUNT(*) FILTER (WHERE length(trim(note)) >= 40 AND note NOT LIKE 'Imported from an existing holding%') AS reasoned,
                COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '7 days') AS n7
         FROM trade_notes WHERE portfolio_id = ANY($1::int[]) AND created_at > NOW() - INTERVAL '90 days'
         GROUP BY portfolio_id`,
        [front.map((r) => r.portfolio_id)]
      )
    ).rows.map((r) => [r.portfolio_id, r])
  );
  const candidates: DiscoverCandidate[] = front.map((row) => {
    const s = stats.get(row.portfolio_id);
    return {
      portfolioId: row.portfolio_id,
      userId: row.user_id,
      lastFeatured: row.last_featured,
      reasonedShare: s && Number(s.n90) ? Number(s.reasoned) / Number(s.n90) : 0,
      tradesLast90: s ? Number(s.n90) : 0,
      tradesLast7: s ? Number(s.n7) : 0,
      greenStreak: row.green_streak,
      seasonsPlayed: Number(row.seasons_played),
    };
  });
  const picks = pickDiscover(candidates, day);
  if (picks.length === 0) return;
  const ids = picks.map((p) => p.candidate.portfolioId);
  await pool.query(
    `INSERT INTO arena_discover (day, slot, portfolio_id, reason)
     SELECT $1, s, p, r FROM unnest($2::int[], $3::int[], $4::text[]) AS t(s, p, r)
     ON CONFLICT (day, slot) DO NOTHING`,
    [day, picks.map((_, i) => i + 1), ids, picks.map((p) => p.reason)]
  );
  await pool.query(`UPDATE arena_standing SET last_featured = $1 WHERE portfolio_id = ANY($2::int[])`, [day, ids]);
};

// ---------------------------------------------------------------------------
// The job
// ---------------------------------------------------------------------------
let running: Promise<string | null> | null = null;

/** Close, open, measure, draw. One run at a time; safe to call again. */
export const runArena = (now: Date = new Date()): Promise<string | null> => {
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
    await refreshRising();
    await measureSeason(season, today < season.ends_on ? today : season.ends_on);
    await ensureDiscover(season, today);
    return season.month_key;
  })().finally(() => {
    running = null;
  });
  return running;
};

// ---------------------------------------------------------------------------
// The read side
// ---------------------------------------------------------------------------
const pct = (v: unknown) => (v === null || v === undefined ? null : Math.round(Number(v) * 10000) / 100);
const OWNER_COLUMNS = `p.name, COALESCE(u.display_name, split_part(u.email, '@', 1)) AS owner_name, u.nickname, u.avatar_id`;
const owner = (r: { user_id: number; owner_name: string; nickname: string | null; avatar_id: string | null }) => ({
  id: r.user_id,
  name: r.owner_name,
  nickname: r.nickname,
  avatar_id: r.avatar_id,
});

type BoardKey = "beat_market" | "capital_shield" | "consistency" | "rising_stars" | "climbers";
const BOARD_RANK: Record<Exclude<BoardKey, "rising_stars">, { rank: string; value: string }> = {
  beat_market: { rank: "overall_rank", value: "excess_return" },
  capital_shield: { rank: "shield_rank", value: "max_drawdown" },
  consistency: { rank: "consistency_rank", value: "green_streak" },
  climbers: { rank: "climb_rank", value: "climb" },
};
const boardValue = (key: BoardKey, v: unknown) => (key === "consistency" || key === "climbers" ? num(v) : pct(v));

// The boards' top five are the same for everyone: kept per measurement.
let boardCache: { key: string; at: number; tops: Record<BoardKey, any[]> } | null = null;
const invalidate = () => {
  boardCache = null;
};
const BOARD_TTL_MS = 5 * 60 * 1000;

const boardTops = async (season: SeasonRow) => {
  const key = `${season.id}:${season.measured_through ?? ""}`;
  if (boardCache && boardCache.key === key && Date.now() - boardCache.at < BOARD_TTL_MS) return boardCache.tops;
  const tops = {} as Record<BoardKey, any[]>;
  const ranked = Object.entries(BOARD_RANK) as [Exclude<BoardKey, "rising_stars">, { rank: string; value: string }][];
  const [rising, ...lists] = await Promise.all([
    pool
      .query(
        `SELECT r.rank AS place, r.portfolio_id, r.user_id, s.league, r.return_since AS value, r.age_days, ${OWNER_COLUMNS}
         FROM arena_rising r JOIN portfolios p ON p.id = r.portfolio_id JOIN users u ON u.id = r.user_id
         LEFT JOIN arena_standing s ON s.portfolio_id = r.portfolio_id
         WHERE r.rank <= 5 ORDER BY r.rank`
      )
      .then((r) => r.rows),
    ...ranked.map(([, { rank, value }]) =>
      pool
        .query(
          `SELECT e.${rank} AS place, e.portfolio_id, e.user_id, e.league, e.${value} AS value, ${OWNER_COLUMNS}
           FROM arena_entries e JOIN portfolios p ON p.id = e.portfolio_id JOIN users u ON u.id = e.user_id
           WHERE e.season_id = $1 AND e.${rank} <= 5 ORDER BY e.${rank}`,
          [season.id]
        )
        .then((r) => r.rows)
    ),
  ]);
  ranked.forEach(([board], i) => (tops[board] = lists[i]));
  tops.rising_stars = rising;
  boardCache = { key, at: Date.now(), tops };
  return tops;
};

/** Everything the Arena screen shows, for one viewer. Cost independent of the Arena's size. */
export const arenaView = async (viewerId: number, now: Date = new Date()) => {
  // Seasons are opened and closed by the job, never by a page request.
  const season = await activeSeason();
  const today = localDate(now);

  // Every read below is small and independent, so they go side by side: two
  // round trips to the database instead of a dozen in a row.
  const seasonId = season?.id ?? 0;
  const [hall, own, entries, risingMine, discoverRows, tops] = await Promise.all([
    pool
      .query(
        `SELECT s.month_key, h.league, h.portfolio_id, h.portfolio_name, h.excess_return, h.user_id,
                COALESCE(u.display_name, split_part(u.email, '@', 1)) AS owner_name, u.nickname, u.avatar_id
         FROM (SELECT id, month_key FROM arena_seasons WHERE status = 'closed' ORDER BY starts_on DESC LIMIT 1) s
         LEFT JOIN arena_hall_of_fame h ON h.season_id = s.id
         LEFT JOIN users u ON u.id = h.user_id`
      )
      .then((r) => r.rows),
    // The viewer's own portfolios: competing, or why not yet.
    pool
      .query(
        `SELECT p.id, p.name, (CURRENT_DATE - (p.created_at AT TIME ZONE '${TZ}')::date) AS age,
                (SELECT COUNT(*) FROM (SELECT stock_symbol FROM watchlist w WHERE w.portfolio_id = p.id
                   GROUP BY stock_symbol HAVING SUM(quantity) > 0) h)::int AS holdings,
                s.league AS standing_league, u.is_tester
         FROM portfolios p JOIN users u ON u.id = p.user_id LEFT JOIN arena_standing s ON s.portfolio_id = p.id
         WHERE p.user_id = $1 AND p.status = 'active' ORDER BY p.id`,
        [viewerId]
      )
      .then((r) => r.rows),
    pool
      .query(
        `SELECT e.*, g.group_no FROM arena_entries e JOIN arena_groups g ON g.id = e.group_id
         WHERE e.season_id = $1 AND e.user_id = $2`,
        [seasonId, viewerId]
      )
      .then((r) => r.rows),
    pool
      .query(`SELECT rank, portfolio_id, return_since FROM arena_rising WHERE user_id = $1 ORDER BY rank LIMIT 1`, [viewerId])
      .then((r) => r.rows[0]),
    pool
      .query(
        `SELECT d.slot, d.reason, e.portfolio_id, e.user_id, e.league, e.excess_return, COALESCE(s.seasons_played, 0) AS seasons_played, ${OWNER_COLUMNS}
         FROM arena_discover d
         JOIN arena_entries e ON e.portfolio_id = d.portfolio_id AND e.season_id = $2
         JOIN portfolios p ON p.id = e.portfolio_id JOIN users u ON u.id = e.user_id
         LEFT JOIN arena_standing s ON s.portfolio_id = e.portfolio_id
         WHERE d.day = $1 ORDER BY d.slot`,
        [today, seasonId]
      )
      .then((r) => r.rows),
    season ? boardTops(season) : Promise.resolve(null),
  ]);
  const lastClosed = hall[0] ? { month_key: hall[0].month_key } : null;
  const hallOfFame = {
    season: lastClosed?.month_key ?? null,
    champions: LEAGUES.map((l) => {
      const h = hall.find((x) => Number(x.league) === l.id);
      return h
        ? { league: l.id, portfolio_id: h.portfolio_id, name: h.portfolio_name, owner: h.user_id ? owner(h) : null, excess_pct: pct(h.excess_return) }
        : { league: l.id, portfolio_id: null, name: null, owner: null, excess_pct: null };
    }).reverse(),
  };

  if (!season || !tops) return { season: null, leagues: [], hall_of_fame: hallOfFame, mine: [], boards: [], discover: [], rules: RULES, today };

  const groupIds = [...new Set(entries.map((e) => e.group_id))];
  const members = groupIds.length
    ? (
        await pool.query(
          `SELECT e.group_id, e.group_rank, e.portfolio_id, e.user_id, e.excess_return, ${OWNER_COLUMNS}
           FROM arena_entries e JOIN portfolios p ON p.id = e.portfolio_id JOIN users u ON u.id = e.user_id
           WHERE e.group_id = ANY($1::int[])
           ORDER BY e.group_id, e.group_rank NULLS LAST, e.portfolio_id`,
          [groupIds]
        )
      ).rows
    : [];

  const mine = own.map((p) => {
    const e = entries.find((x) => x.portfolio_id === p.id);
    if (e) {
      const group = members.filter((m) => m.group_id === e.group_id);
      const z = zones(group.length, Number(e.league));
      const rank = e.group_rank as number | null;
      const zone =
        rank === null ? "unranked" : rank <= z.promoteThrough ? "promote" : z.relegateFrom !== null && rank >= z.relegateFrom ? "relegate" : "safe";
      return {
        portfolio_id: p.id,
        name: p.name,
        state: "competing" as const,
        league: Number(e.league),
        group_id: e.group_id,
        group_no: e.group_no,
        group_size: group.length,
        rank,
        excess_pct: pct(e.excess_return),
        promote_through: z.promoteThrough,
        relegate_from: z.relegateFrom,
        zone,
        group: group.map((m) => ({
          rank: m.group_rank,
          portfolio_id: m.portfolio_id,
          name: m.name,
          owner: owner(m),
          excess_pct: pct(m.excess_return),
          mine: m.user_id === viewerId,
        })),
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

  const stats = season.stats ?? {};
  const leagueCounts = LEAGUES.map((l) => ({
    league: l.id,
    key: l.key,
    name: l.name,
    portfolios: Number(stats.leagues?.[String(l.id)] ?? 0),
    mine: entries.filter((e) => Number(e.league) === l.id).length,
  })).reverse();

  // Boards: everyone's top five, and the viewer's own best place on each.
  const keys: BoardKey[] = ["beat_market", "capital_shield", "consistency", "rising_stars", "climbers"];
  const boards = keys.map((key) => {
    let me: { place: number; portfolio_id: number; value: number | null } | null = null;
    if (key === "rising_stars") {
      if (risingMine) me = { place: risingMine.rank, portfolio_id: risingMine.portfolio_id, value: pct(risingMine.return_since) };
    } else {
      const { rank, value } = BOARD_RANK[key];
      const best = entries.filter((e) => e[rank] !== null).sort((a, b) => a[rank] - b[rank])[0];
      if (best) me = { place: best[rank], portfolio_id: best.portfolio_id, value: boardValue(key, best[value]) };
    }
    return {
      key,
      size: Number(stats.boards?.[key] ?? 0),
      rows: tops[key].map((r) => ({
        place: r.place,
        portfolio_id: r.portfolio_id,
        value: boardValue(key, r.value),
        mine: r.user_id === viewerId,
        name: r.name,
        owner: owner(r),
        league: r.league === null ? null : Number(r.league),
        ...(key === "rising_stars" ? { age_days: r.age_days } : {}),
      })),
      me,
    };
  });

  const discover = discoverRows.map((r) => ({
    portfolio_id: r.portfolio_id,
    name: r.name,
    owner: owner(r),
    league: Number(r.league),
    excess_pct: pct(r.excess_return),
    seasons_played: Number(r.seasons_played),
    reason: r.reason as DiscoverReason,
    mine: r.user_id === viewerId,
  }));

  return {
    season: {
      key: season.month_key,
      starts_on: season.starts_on,
      ends_on: season.ends_on,
      measured_through: season.measured_through,
      days_total: daysBetween(season.starts_on, season.ends_on) + 1,
      days_left: Math.max(0, daysBetween(today, season.ends_on)),
      benchmark: "S&P 500",
      portfolios: Number(stats.portfolios ?? 0),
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
