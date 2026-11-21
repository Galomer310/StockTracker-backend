# Scaling to millions of players

Audit of 2026-11-21 (branch `arena`). The goal: the same code base serves a few hundred players today and millions later, without a rewrite. Rough figures are estimates from query counts and row counts, not benchmarks.

## Done

| What | Where |
|---|---|
| Arena built for millions: linear grouping (1M portfolios ≈ 2 s), batched job, every rank / close / promotion one set-based SQL statement, screen reads only the viewer's groups + 5 rows per board through indexes (cost independent of arena size) | `src/arena` |
| Season close safe with several servers (row lock, no double promotions); requests never open a season | `src/arena/service.ts` |
| Sign-in index on `lower(email)`; feed index on `trade_notes (occurred_at, id)` | `src/db/schema.sql` |
| "Vs the market since" per decision: one lateral query per page | `src/performance/verdict.ts` |

## To do, most severe first

1. **Valuation job rebuilds every portfolio's full history every 6 h**, one portfolio at a time, in the API process (`performance/service.ts` `runValuationJob` / `rebuildPortfolio`). ≈ 2–4 h at 100k portfolios, 17–40 h at 1M, and everything after it (professional medals, Arena) waits.
   **Fix:** append one day for all portfolios in one SQL statement after each close; fully rebuild only portfolios marked dirty (traded or received capital); run on a worker, sharded by id range.
2. **Professional evaluation** re-reads full benchmark history per portfolio, rewrites history rows one by one, and loads the whole `xp_transactions` ledger into memory (`professional/service.ts`).
   **Fix:** evaluate only portfolios whose final date moved; batch writes; record the date each level was reached when it happens; partial index for pending XP.
3. **Old leaderboard returns every portfolio** and aggregates all holdings per request (`leaderboardController.getLeaderboard`). Breaks around 50k portfolios.
   **Fix:** retire it in favour of the Arena (already redirects in the new UI), or serve top N + own rank from precomputed ranks.
4. **`POSITION_VALUES` aggregates the whole `watchlist`** when filtered by user (`portfolioController.ts`, used by the portfolio list and the Player Card).
   **Fix:** LATERAL per portfolio, or a per-portfolio holdings summary table.
5. **Dashboard list computes the full Investment Profile per portfolio** on every load (`portfolioController.ts`).
   **Fix:** the job writes risk score and sparkline to a `portfolio_metrics` table.
6. **Market data: one request per symbol on a 5/min plan**, shared with user pages; per-process budget (`services/massive.ts`).
   **Fix:** Grouped Daily (`/v2/aggs/grouped/locale/us/market/stocks/{date}`): one request a day returns every US close and volume, also on the free plan; write `daily_prices` and `stocks.last_price` from it; serve charts from the database; shared cache.
7. **Several server instances double every job** (in-memory `running` flags, `setInterval` in every process) and multiply every rate limit (in-memory limiter).
   **Fix:** one worker process for jobs (or advisory-lock lease); Redis store for rate limits.
8. **Progression sweep and sync on every read**: ~15 queries per user per sweep, plus a sync before card / titles / achievements / notifications; follower `COUNT(*)` under a row lock on popular players.
   **Fix:** `next_due_at` index and sweep only due users; sync on events; running `total_xp`; follower/following counter columns.
9. **Login CPU**: bcryptjs cost 12 is pure JavaScript (~300 ms CPU per login); progression sync inside the login response.
   **Fix:** native bcrypt/argon2; sync after responding.
10. **Feed**: OFFSET paging and every comment per post.
    **Fix:** keyset cursor; latest 3 comments + count; later a follow-based feed.
11. **Connection pool**: 10 connections, no timeouts, shared with jobs; buys and sells hold a connection while waiting up to 15 s for a price.
    **Fix:** price first, then connect; Neon pooled endpoint; `statement_timeout`; a separate pool for workers.
12. **Table growth**: `portfolio_daily_values` ≈ 365M rows/year at 1M portfolios; `xp_transactions` and `daily_logins` similar.
    **Fix:** monthly partitions; trading days only; roll data older than two years up to monthly.

## Target shape

- **API servers** (stateless, any number): JWT auth, reads through indexes, Redis for rate limits and shared caches.
- **One worker** (or a few, sharded): after each US close, fetch grouped daily prices (1 request), append portfolio values (set-based), evaluate medals for changed portfolios, run the Arena.
- **Postgres** (Neon): partitioned time-series tables, counters instead of counts, every hot query on an index.
