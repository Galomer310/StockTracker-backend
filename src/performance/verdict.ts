import pool from "../config/db";
import { localDate } from "../metrics/calendar";
import { loadBenchmark } from "./service";

/* ===========================================================================
   "Vs the market since": how each decision has aged against the S&P 500.
   ---------------------------------------------------------------------------
   For every trade: the stock's move from the price it was traded at to its
   latest stored close, and the benchmark's move over the same days (its
   close on the trade's day, or the last one before, to its close on the
   stock's latest date). Both from end-of-day closes in daily_prices, so the
   two figures always cover the same window.

     buy:  edge = stock move - market move   (it beat the market if the stock
                                               rose more than the market)
     sell: edge = market move - stock move   (the sale was right if the stock
                                               then did worse than the market)

   Percentages only. One query for any number of trades: lateral lookups on
   the (symbol, date) primary key, so the cost follows the trades shown, not
   the size of the price table.
   =========================================================================== */

export interface TradeRef {
  id: number;
  symbol: string;
  action: "buy" | "sell";
  /** When it executed. */
  at: Date | string;
  price: number;
}

export interface Verdict {
  stock_pct: number;
  market_pct: number;
  edge_pct: number;
  /** The close both moves are measured to. */
  through: string;
}

const round2 = (v: number) => Math.round(v * 100) / 100;

export const verdicts = async (trades: TradeRef[]): Promise<Map<number, Verdict>> => {
  const out = new Map<number, Verdict>();
  const usable = trades.filter((t) => Number.isFinite(t.price) && t.price > 0);
  if (usable.length === 0) return out;
  const bench = (await loadBenchmark()).symbol;
  const r = await pool.query(
    `SELECT t.id, s_now.close AS stock_now, to_char(s_now.date, 'YYYY-MM-DD') AS through, b_then.close AS bench_then, b_now.close AS bench_now
     FROM unnest($1::int[], $2::text[], $3::date[]) AS t(id, symbol, day)
     JOIN LATERAL (SELECT close, date FROM daily_prices WHERE symbol = t.symbol ORDER BY date DESC LIMIT 1) s_now ON TRUE
     JOIN LATERAL (SELECT close FROM daily_prices WHERE symbol = $4 AND date <= t.day ORDER BY date DESC LIMIT 1) b_then ON TRUE
     JOIN LATERAL (SELECT close FROM daily_prices WHERE symbol = $4 AND date <= s_now.date ORDER BY date DESC LIMIT 1) b_now ON TRUE
     WHERE s_now.date >= t.day`,
    [usable.map((t) => t.id), usable.map((t) => t.symbol), usable.map((t) => localDate(new Date(t.at))), bench]
  );
  const byId = new Map(usable.map((t) => [t.id, t]));
  for (const row of r.rows) {
    const t = byId.get(row.id)!;
    const stock = (Number(row.stock_now) / t.price - 1) * 100;
    const market = (Number(row.bench_now) / Number(row.bench_then) - 1) * 100;
    const edge = t.action === "buy" ? stock - market : market - stock;
    out.set(t.id, { stock_pct: round2(stock), market_pct: round2(market), edge_pct: round2(edge), through: row.through });
  }
  return out;
};
