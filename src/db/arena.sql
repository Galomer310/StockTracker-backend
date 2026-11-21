-- ===========================================================================
-- The Arena (זירה): monthly leagues for portfolios. See src/arena.
-- ---------------------------------------------------------------------------
-- Each PORTFOLIO competes on its own (a portfolio is a strategy). A season
-- is a calendar month in the platform's time zone. At its start every
-- eligible portfolio is placed in a group of about 30 within its league;
-- two portfolios of the same player never share a group. After every
-- valuation run each entry is measured against the S&P 500 from the start
-- of the season, using the time-weighted performance index, so capital
-- rewards and other external flows move nothing. At the end the top 20% of
-- every group go up a league and the bottom 20% go down.
--
-- Everything here is additive and idempotent: safe to re-run, and nothing
-- outside these tables is changed. Dropping the arena_* tables removes it.
-- ===========================================================================

CREATE TABLE IF NOT EXISTS arena_seasons (
  id                SERIAL PRIMARY KEY,
  month_key         TEXT NOT NULL UNIQUE,             -- '2026-11'
  starts_on         DATE NOT NULL,
  ends_on           DATE NOT NULL,
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
  benchmark_symbol  TEXT NOT NULL DEFAULT 'SPY',
  measured_through  DATE,                             -- last date the entries were measured on
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at         TIMESTAMPTZ
);
-- At most one season is open at a time.
CREATE UNIQUE INDEX IF NOT EXISTS arena_one_active_season ON arena_seasons ((status)) WHERE status = 'active';

-- A portfolio's place in the ladder between seasons. 1 Startup .. 5 Mega Cap.
CREATE TABLE IF NOT EXISTS arena_standing (
  portfolio_id    INTEGER PRIMARY KEY REFERENCES portfolios(id) ON DELETE CASCADE,
  league          SMALLINT NOT NULL CHECK (league BETWEEN 1 AND 5),
  best_league     SMALLINT NOT NULL CHECK (best_league BETWEEN 1 AND 5),
  seasons_played  INTEGER NOT NULL DEFAULT 0,
  green_streak    INTEGER NOT NULL DEFAULT 0,         -- completed positive months in a row
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS arena_groups (
  id         SERIAL PRIMARY KEY,
  season_id  INTEGER NOT NULL REFERENCES arena_seasons(id) ON DELETE CASCADE,
  league     SMALLINT NOT NULL CHECK (league BETWEEN 1 AND 5),
  group_no   INTEGER NOT NULL,
  UNIQUE (season_id, league, group_no)
);

CREATE TABLE IF NOT EXISTS arena_entries (
  season_id          INTEGER NOT NULL REFERENCES arena_seasons(id) ON DELETE CASCADE,
  portfolio_id       INTEGER NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  user_id            INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  group_id           INTEGER NOT NULL REFERENCES arena_groups(id) ON DELETE CASCADE,
  league             SMALLINT NOT NULL CHECK (league BETWEEN 1 AND 5),
  green_streak       INTEGER NOT NULL DEFAULT 0,      -- as it stood when the season began
  -- Live figures, refreshed after every valuation run. Fractions (0.05 = 5%).
  season_return      NUMERIC(12,6),
  benchmark_return   NUMERIC(12,6),
  excess_return      NUMERIC(12,6),
  max_drawdown       NUMERIC(12,6),                   -- 0 or negative
  days_measured      INTEGER NOT NULL DEFAULT 0,
  group_rank         INTEGER,
  overall_rank       INTEGER,
  first_overall_rank INTEGER,                         -- on the season's first measurement, for climbers
  -- Set when the season closes.
  final_rank         INTEGER,
  outcome            TEXT CHECK (outcome IN ('promoted', 'relegated', 'stayed')),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (season_id, portfolio_id)
);
CREATE INDEX IF NOT EXISTS arena_entries_group ON arena_entries (group_id, group_rank);
CREATE INDEX IF NOT EXISTS arena_entries_board ON arena_entries (season_id, excess_return DESC);
CREATE INDEX IF NOT EXISTS arena_entries_user ON arena_entries (user_id, season_id);

-- Last season's champions, one per league, kept for good.
CREATE TABLE IF NOT EXISTS arena_hall_of_fame (
  season_id       INTEGER NOT NULL REFERENCES arena_seasons(id) ON DELETE CASCADE,
  league          SMALLINT NOT NULL CHECK (league BETWEEN 1 AND 5),
  portfolio_id    INTEGER REFERENCES portfolios(id) ON DELETE SET NULL,
  user_id         INTEGER REFERENCES users(id) ON DELETE SET NULL,
  portfolio_name  TEXT NOT NULL,                      -- as it was named when it won
  excess_return   NUMERIC(12,6) NOT NULL,
  season_return   NUMERIC(12,6) NOT NULL,
  PRIMARY KEY (season_id, league)
);

-- Discover: three portfolios a day, chosen for reasons other than return,
-- rotating so that every portfolio in the arena gets its turn.
CREATE TABLE IF NOT EXISTS arena_discover (
  day           DATE NOT NULL,
  slot          SMALLINT NOT NULL CHECK (slot BETWEEN 1 AND 3),
  portfolio_id  INTEGER NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  reason        TEXT NOT NULL,
  PRIMARY KEY (day, slot)
);
CREATE INDEX IF NOT EXISTS arena_discover_portfolio ON arena_discover (portfolio_id, day DESC);

-- ---------------------------------------------------------------------------
-- Built for millions: every board keeps its own rank on the entry, so the
-- screen reads a top five and the viewer's place through an index instead of
-- sorting the season on every request. Counts per league are stored on the
-- season after each measurement.
-- ---------------------------------------------------------------------------
ALTER TABLE arena_entries ADD COLUMN IF NOT EXISTS shield_rank      INTEGER;
ALTER TABLE arena_entries ADD COLUMN IF NOT EXISTS consistency_rank INTEGER;
ALTER TABLE arena_entries ADD COLUMN IF NOT EXISTS climb            INTEGER;
ALTER TABLE arena_entries ADD COLUMN IF NOT EXISTS climb_rank       INTEGER;
CREATE INDEX IF NOT EXISTS arena_entries_overall     ON arena_entries (season_id, overall_rank) WHERE overall_rank IS NOT NULL;
CREATE INDEX IF NOT EXISTS arena_entries_shield      ON arena_entries (season_id, shield_rank) WHERE shield_rank IS NOT NULL;
CREATE INDEX IF NOT EXISTS arena_entries_consistency ON arena_entries (season_id, consistency_rank) WHERE consistency_rank IS NOT NULL;
CREATE INDEX IF NOT EXISTS arena_entries_climb       ON arena_entries (season_id, climb_rank) WHERE climb_rank IS NOT NULL;
DROP INDEX IF EXISTS arena_entries_board;

ALTER TABLE arena_seasons ADD COLUMN IF NOT EXISTS stats JSONB NOT NULL DEFAULT '{}'::jsonb;

-- When a portfolio was last in Discover, so the daily draw reads an index.
ALTER TABLE arena_standing ADD COLUMN IF NOT EXISTS last_featured DATE;
CREATE INDEX IF NOT EXISTS arena_standing_featured ON arena_standing (last_featured NULLS FIRST);

-- Rising stars: young portfolios (in the Arena yet or not), refreshed each run.
CREATE TABLE IF NOT EXISTS arena_rising (
  portfolio_id  INTEGER PRIMARY KEY REFERENCES portfolios(id) ON DELETE CASCADE,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  return_since  NUMERIC(12,6) NOT NULL,
  age_days      INTEGER NOT NULL,
  rank          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS arena_rising_rank ON arena_rising (rank);
CREATE INDEX IF NOT EXISTS arena_rising_user ON arena_rising (user_id);

-- Young portfolios are found by their opening time.
CREATE INDEX IF NOT EXISTS portfolios_created_at ON portfolios (created_at);
