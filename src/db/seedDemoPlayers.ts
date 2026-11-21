/* ===========================================================================
   Fifteen more demo players for the Arena, each with two or three portfolios
   opened during 2026 and traded across the year.
   ---------------------------------------------------------------------------
     npx ts-node --transpile-only src/db/seedDemoPlayers.ts          apply
     npx ts-node --transpile-only src/db/seedDemoPlayers.ts --undo   remove them

   Every account uses an @demo.investments address (removal is exact, and
   seedDemo.js --undo removes them too). Every portfolio follows the real
   rules: it opens with $10,000, every trade is executed at that day's real
   close from daily_prices, quantities are whole shares, cash never goes
   below zero, and the journal, the holdings and the cash agree, so the
   portfolio's daily history rebuilds as consistent. Trades are drawn with a
   fixed seed, so re-running gives the same portfolios.
   =========================================================================== */
import bcrypt from "bcryptjs";
import pool from "../config/db";
import { rng, seedOf } from "../arena/engine";
import { rebuildPortfolio } from "../performance/service";

const DOMAIN = "@demo.investments";
const PASSWORD = "Demo1234$";
const STARTING_CASH = 10000;
const LAST_TRADE_DAY = "2026-11-06";

// Theses in Hebrew, one or two per symbol, as a player would write them.
const THESIS: Record<string, string[]> = {
  AAPL: ["השירותים הם הסיפור עכשיו, והשוק עדיין מתמחר את זה כחברת חומרה.", "בסיס המשתמשים הכי נאמן שיש. קונה ושוכח."],
  MSFT: ["הדרך הכי בטוחה שאני מכיר להחזיק AI בלי להמר על מי ינצח.", "Azure ממשיך לצמוח מהר יותר מהשוק. מחזיק לטווח ארוך."],
  NVDA: ["כל מודל שמתאמן רץ על השבבים שלהם. קונה את כביש האגרה, לא את התנועה.", "הביקוש למרכזי נתונים עוד רחוק מהשיא."],
  GOOGL: ["החיפוש עדיין מכונת מזומנים, והענן מתחיל להרוויח.", "מכפיל נמוך יחסית לשאר הענקיות. זה המקום הזול ב־AI."],
  AMZN: ["AWS לבד שווה את רוב המחיר. הקמעונאות היא בונוס.", "המרווחים בקמעונאות סוף סוף עולים."],
  META: ["מכונת פרסום שממנת לעצמה את המעבר ל־AI.", "תזרים חזק, רכישות חוזרות, ומשתמשים שלא עוזבים."],
  TSLA: ["קונה את עסק אגירת האנרגיה, שאף אחד לא מתמחר בכלל.", "פוזיציה קטנה ומודעת. זו הפינה הספקולטיבית של התיק."],
  KO: ["משעמם בכוונה. דיבידנד שעולה כבר עשרות שנים.", "מקום לשבת בו בזמן שאני מחכה למחירים טובים במקום אחר."],
  PG: ["מוצרים שאנשים קונים גם במיתון. דיבידנד יציב.", "הגנה לתיק. לא מצפה לזינוק, מצפה לשקט."],
  JNJ: ["בריאות פלוס דיבידנד. החלק הדפנסיבי של התיק.", "צנרת תרופות רחבה ומאזן מהחזקים בשוק."],
  JPM: ["הבנק הכי טוב שמנוהל בארה״ב, ובמחיר הגיוני.", "ריבית גבוהה לאורך זמן טובה לבנקים הגדולים."],
  V: ["מס על כל עסקה בעולם. מרווחים שאין כמעט לאף אחד.", "המעבר מכסף מזומן לכרטיס עוד לא נגמר."],
  XOM: ["אנרגיה במחיר זול עם דיבידנד גבוה. גידור לאינפלציה.", "תזרים מזומנים חזק גם כשהנפט לא בשיא."],
  LLY: ["תרופות ההשמנה הן שוק חדש לגמרי, והם מובילים בו.", "יקרה, אבל הצמיחה מצדיקה את זה בעיניי."],
  COST: ["מודל המנויים הכי טוב בקמעונאות. נאמנות של 90%.", "לא זולה אף פעם. קונה איכות ומחכה."],
  AVGO: ["שבבים מותאמים לענקיות הענן, פלוס תוכנה עם תזרים.", "צמיחה ודיבידנד באותה מניה. נדיר."],
  AMD: ["מתחרה רצינית בשבבי AI, במחיר נמוך בהרבה מ־NVDA.", "נתח שוק במעבדים לשרתים ממשיך לגדול."],
  NFLX: ["ניצחו במלחמת הסטרימינג. עכשיו זה עסק של תמחור.", "מסלול הפרסומות רק התחיל להכניס."],
  PLTR: ["תוכנה שממשלות וחברות לא יכולות להחליף. יקרה, אבל מובילה.", "מומנטום חזק בחוזים מסחריים. פוזיציה קטנה."],
  SOFI: ["בנק דיגיטלי שגדל מהר עם לקוחות צעירים.", "הימור על פינטק. סיכון גבוה, אז מחזיק מעט."],
  OKLO: ["כורים גרעיניים קטנים. הימור ארוך על חשמל נקי ל־AI.", "ספקולטיבי מאוד. כסף שאני מוכן להפסיד."],
  VST: ["מרכזי נתונים צריכים חשמל, והם מוכרים אותו.", "תשתית חשמל היא צוואר הבקבוק של ה־AI."],
  SPY: ["הבסיס של התיק: כל השוק במניה אחת.", "כשאין לי רעיון טוב, אני קונה את השוק."],
  QQQ: ["חשיפה לנאסד״ק בלי לבחור מניות בודדות.", "הטכנולוגיה תמשיך להוביל. קונה את כולה."],
  DIA: ["חברות ותיקות ויציבות. משקל נגד לטכנולוגיה.", "הדאו כעוגן לתיק."],
  ONEQ: ["כל הנאסד״ק, לא רק מאה הגדולות. פיזור רחב בטכנולוגיה.", "חשיפה רחבה לצמיחה בלי לבחור מנצחת."],
  IWM: ["מניות קטנות זולות ביחס לגדולות. הימור על הורדת ריבית.", "חשיפה רחבה לחברות קטנות במקום לבחור אחת."],
};
const ADD_NOTES = [
  "מוסיף אחרי הירידה. התזה לא השתנתה.",
  "מגדיל פוזיציה: הדוח האחרון חיזק את מה שחשבתי.",
  "קונה עוד במחיר הזה, זה נראה לי מחיר הוגן.",
];
const TRIM_NOTES = [
  "לוקח חלק מהרווח. הפוזיציה גדלה יותר מדי בתיק.",
  "מקטין סיכון לפני הדוחות.",
  "מוכר חלק כדי לפנות מקום לרעיון חדש.",
];
const EXIT_NOTES = [
  "יוצא מהפוזיציה. התזה כבר לא מחזיקה.",
  "מוכר הכול. מצאתי מקום טוב יותר לכסף.",
  "סוגר את הפוזיציה אחרי שהגיעה ליעד שלי.",
];
const BRIEF: Record<string, string> = { buy: "קנייה", add: "הוספה", trim: "מימוש חלקי", exit: "יציאה" };

interface PortfolioSpec {
  name: string;
  opened: string;
  pool: string[];
  /** Trading style: how many actions after the opening buys. */
  activity: number;
}
interface PlayerSpec {
  local: string;
  name: string;
  nickname: string;
  bio: string;
  avatar: string | null;
  brief?: boolean;
  portfolios: PortfolioSpec[];
}

const PLAYERS: PlayerSpec[] = [
  { local: "itay", name: "Itay Ben David", nickname: "itay_value", avatar: "businessperson", bio: "משקיע ערך. קונה עסקים טובים כשאף אחד לא רוצה אותם.",
    portfolios: [
      { name: "Dividend Snowball", opened: "2026-01-12", pool: ["KO", "DIA", "MSFT", "AAPL", "SPY"], activity: 5 },
      { name: "Deep Value", opened: "2026-04-20", pool: ["GOOGL", "KO", "DIA", "AMZN"], activity: 4 },
    ] },
  { local: "yael", name: "Yael Mizrahi", nickname: "yael.growth", avatar: "entrepreneur", bio: "צמיחה, ענן ו־AI. סבלנית עם המנצחות.",
    portfolios: [
      { name: "Cloud Natives", opened: "2026-02-03", pool: ["MSFT", "GOOGL", "AMZN", "QQQ"], activity: 4 },
      { name: "AI Infrastructure", opened: "2026-05-18", pool: ["NVDA", "VST", "MSFT", "OKLO"], activity: 5 },
      { name: "Late Bloomers", opened: "2026-10-27", pool: ["NVDA", "TSLA", "SOFI"], activity: 1 },
    ] },
  { local: "omer", name: "Omer Katz", nickname: "omer.trades", avatar: "warrior", brief: true, bio: "סוחר מומנטום. נכנס מהר, יוצא מהר.",
    portfolios: [
      { name: "Momentum Core", opened: "2026-01-26", pool: ["NVDA", "TSLA", "SOFI", "OKLO", "VST"], activity: 9 },
      { name: "Small Cap Rockets", opened: "2026-06-08", pool: ["SOFI", "OKLO", "IWM", "VST"], activity: 7 },
    ] },
  { local: "shira", name: "Shira Levy", nickname: "shira_q", avatar: "princess", bio: "רק חברות איכות. קונה מעט, מחזיקה הרבה.",
    portfolios: [
      { name: "Quiet Compounder", opened: "2026-01-05", pool: ["MSFT", "AAPL", "GOOGL", "KO"], activity: 3 },
      { name: "Consumer Icons", opened: "2026-08-24", pool: ["AAPL", "AMZN", "KO", "TSLA"], activity: 2 },
    ] },
  { local: "tomer", name: "Tomer Azulay", nickname: "tomer88", avatar: "space-warrior", bio: "שבבים זה הנפט החדש. ומדדים כדי לישון בלילה.",
    portfolios: [
      { name: "Chip Kings", opened: "2026-03-02", pool: ["NVDA", "QQQ", "ONEQ", "MSFT"], activity: 6 },
      { name: "Index Plus", opened: "2026-03-16", pool: ["SPY", "QQQ", "AAPL", "DIA"], activity: 2 },
    ] },
  { local: "liron", name: "Liron Mor", nickname: "liron.m", avatar: "student", bio: "סטודנטית. משקיעה בזהירות, בעיקר במדדים.",
    portfolios: [
      { name: "Steady Hands", opened: "2026-02-16", pool: ["SPY", "KO", "DIA", "MSFT"], activity: 3 },
      { name: "Defensive Mix", opened: "2026-07-06", pool: ["KO", "SPY", "DIA", "IWM"], activity: 2 },
    ] },
  { local: "ariel", name: "Ariel Shapira", nickname: "ariel.fund", avatar: "king", bio: "איכות במחיר הוגן. בלי סיפורים, רק מספרים.",
    portfolios: [
      { name: "Quality at a Price", opened: "2026-01-19", pool: ["GOOGL", "MSFT", "AMZN", "AAPL"], activity: 4 },
      { name: "Global Leaders", opened: "2026-04-06", pool: ["AAPL", "MSFT", "AMZN", "DIA"], activity: 3 },
      { name: "Fresh Start", opened: "2026-11-02", pool: ["SPY", "KO", "GOOGL"], activity: 0 },
    ] },
  { local: "gili", name: "Gili Peretz", nickname: "gili.stocks", avatar: "freelancer", bio: "אוהבת סיפורי התאוששות ואנרגיה של העתיד.",
    portfolios: [
      { name: "Turnaround Bets", opened: "2026-02-23", pool: ["TSLA", "SOFI", "AMZN", "IWM"], activity: 6 },
      { name: "Energy Transition", opened: "2026-05-04", pool: ["VST", "OKLO", "TSLA"], activity: 5 },
    ] },
  { local: "ben", name: "Ben Rosen", nickname: "ben.r", avatar: "astronaut", brief: true, bio: "רובוטים, דאטה ו־AI. העתיד כבר כאן.",
    portfolios: [
      { name: "Robotics Era", opened: "2026-03-09", pool: ["TSLA", "NVDA", "AMZN", "QQQ"], activity: 5 },
      { name: "Data Center Power", opened: "2026-09-14", pool: ["VST", "NVDA", "OKLO"], activity: 2 },
    ] },
  { local: "adi", name: "Adi Golan", nickname: "adi.long", avatar: "investor", bio: "לטווח ארוך בלבד. לא מסתכלת על המחיר כל יום.",
    portfolios: [
      { name: "Steady Growth", opened: "2026-01-08", pool: ["SPY", "QQQ", "MSFT"], activity: 2 },
      { name: "Kids Fund", opened: "2026-06-22", pool: ["SPY", "AAPL", "MSFT"], activity: 1 },
    ] },
  { local: "eden", name: "Eden Biton", nickname: "eden_capital", avatar: "entrepreneur", bio: "פינטק ותשלומים. הכסף עובר לדיגיטל.",
    portfolios: [
      { name: "Fintech Wave", opened: "2026-02-09", pool: ["SOFI", "AAPL", "AMZN", "GOOGL"], activity: 4 },
      { name: "Digital Banks", opened: "2026-07-27", pool: ["SOFI", "IWM", "DIA", "QQQ"], activity: 4 },
    ] },
  { local: "roni", name: "Roni Klein", nickname: "roni.k", avatar: "businessperson", bio: "תזרים מזומנים מעל הכול. עסקים שמדפיסים כסף.",
    portfolios: [
      { name: "Cash Flow Machines", opened: "2026-03-23", pool: ["AAPL", "MSFT", "GOOGL", "KO"], activity: 3 },
      { name: "Main Street", opened: "2026-05-25", pool: ["SOFI", "DIA", "IWM", "KO"], activity: 4 },
    ] },
  { local: "noam", name: "Noam Dahan", nickname: "noam.d", avatar: "student", brief: true, bio: "בן 17, תיק ראשון. לומד תוך כדי.",
    portfolios: [
      { name: "First Steps", opened: "2026-04-13", pool: ["SPY", "AAPL", "KO", "TSLA"], activity: 3 },
      { name: "Big Tech Starter", opened: "2026-10-12", pool: ["AMZN", "GOOGL", "AAPL"], activity: 1 },
    ] },
  { local: "tamar", name: "Tamar Hadad", nickname: "tamar.invest", avatar: "princess", bio: "אנרגיה נקייה וצרכנות. משקיעה במה שאני רואה ברחוב.",
    portfolios: [
      { name: "Green Grid", opened: "2026-02-02", pool: ["VST", "OKLO", "IWM", "TSLA"], activity: 5 },
      { name: "Consumer Kings", opened: "2026-06-15", pool: ["AMZN", "KO", "AAPL", "SPY"], activity: 3 },
    ] },
  { local: "yoni", name: "Yoni Sasson", nickname: "yoni_s", avatar: "warrior", bio: "מנסה שלוש אסטרטגיות במקביל ורואה מי מנצחת.",
    portfolios: [
      { name: "Nasdaq Plus", opened: "2026-01-14", pool: ["QQQ", "NVDA", "GOOGL", "ONEQ"], activity: 4 },
      { name: "Value Hunter", opened: "2026-03-30", pool: ["KO", "DIA", "GOOGL", "SPY"], activity: 3 },
      { name: "Momentum Lab", opened: "2026-08-03", pool: ["TSLA", "NVDA", "SOFI", "OKLO"], activity: 6 },
    ] },
];
// ---------------------------------------------------------------------------
const addDays = (date: string, n: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const isWeekday = (date: string) => {
  const w = new Date(`${date}T00:00:00Z`).getUTCDay();
  return w !== 0 && w !== 6;
};

type Closes = Map<string, { date: string; close: number }[]>;
const closeOn = (closes: Closes, symbol: string, date: string) => {
  const list = closes.get(symbol) ?? [];
  let found: { date: string; close: number } | null = null;
  for (const c of list) {
    if (c.date > date) break;
    found = c;
  }
  return found;
};

interface Trade {
  date: string;
  symbol: string;
  action: "buy" | "sell";
  quantity: number;
  price: number;
  note: string;
}

/** Draws one portfolio's year of trades against real closes. */
const planTrades = (spec: PortfolioSpec, player: PlayerSpec, closes: Closes) => {
  const next = rng(seedOf(`${player.nickname}:${spec.name}`));
  const pick = <T>(a: T[]) => a[Math.floor(next() * a.length)];
  const held = new Map<string, number>();
  const trades: Trade[] = [];
  let cash = STARTING_CASH;
  const note = (kind: "buy" | "add" | "trim" | "exit", symbol: string) => {
    if (player.brief) return next() < 0.5 ? `${BRIEF[kind]} ${symbol}` : kind === "buy" ? pick(THESIS[symbol] ?? [BRIEF.buy]) : BRIEF[kind];
    if (kind === "buy") return pick(THESIS[symbol] ?? ["פוזיציה חדשה."]);
    return pick(kind === "add" ? ADD_NOTES : kind === "trim" ? TRIM_NOTES : EXIT_NOTES);
  };
  const tradingDay = (date: string) => {
    let d = date;
    while (!isWeekday(d)) d = addDays(d, 1);
    return d;
  };
  const buy = (date: string, symbol: string, dollars: number, kind: "buy" | "add") => {
    const c = closeOn(closes, symbol, date);
    if (!c) return;
    const qty = Math.floor(Math.min(dollars, cash) / c.close);
    if (qty < 1) return;
    cash -= qty * c.close;
    held.set(symbol, (held.get(symbol) ?? 0) + qty);
    trades.push({ date, symbol, action: "buy", quantity: qty, price: c.close, note: note(kind, symbol) });
  };
  const sell = (date: string, symbol: string, share: number) => {
    const c = closeOn(closes, symbol, date);
    const have = held.get(symbol) ?? 0;
    if (!c || have < 1) return;
    const qty = share >= 1 ? have : Math.max(1, Math.floor(have * share));
    cash += qty * c.close;
    held.set(symbol, have - qty);
    if (held.get(symbol) === 0) held.delete(symbol);
    trades.push({ date, symbol, action: "sell", quantity: qty, price: c.close, note: note(qty === have ? "exit" : "trim", symbol) });
  };

  // Opening: three or four positions, 60-90% of the cash, within the first days.
  const first = tradingDay(addDays(spec.opened, Math.floor(next() * 3)));
  const opening = [...spec.pool].sort(() => next() - 0.5).slice(0, Math.min(spec.pool.length, 3 + Math.floor(next() * 2)));
  const budget = STARTING_CASH * (0.6 + next() * 0.3);
  for (const s of opening) buy(first, s, budget / opening.length, "buy");

  // Then the year: adds, new positions, trims and exits, spread to the last trade day.
  const span = Math.max(0, Math.floor((Date.parse(LAST_TRADE_DAY) - Date.parse(first)) / 86_400_000));
  const days = Array.from({ length: spec.activity }, () => Math.floor(next() * span))
    .sort((a, b) => a - b)
    .map((d) => tradingDay(addDays(first, Math.max(7, d))))
    .filter((d) => d <= LAST_TRADE_DAY);
  for (const day of days) {
    const r = next();
    const holding = [...held.keys()];
    const unheld = spec.pool.filter((s) => !held.has(s));
    if (r < 0.35 && holding.length) buy(day, pick(holding), STARTING_CASH * (0.05 + next() * 0.1), "add");
    else if (r < 0.55 && unheld.length) buy(day, pick(unheld), STARTING_CASH * (0.08 + next() * 0.12), "buy");
    else if (r < 0.85 && holding.length) sell(day, pick(holding), 0.25 + next() * 0.35);
    else if (holding.length > 3) sell(day, pick(holding), 1);
    else if (holding.length) buy(day, pick(holding), STARTING_CASH * 0.05, "add");
  }
  // At least three holdings at the end, so a portfolio old enough can enter the Arena.
  const lastDay = days.length ? days[days.length - 1] : first;
  for (const s of spec.pool) {
    if (held.size >= 3) break;
    if (!held.has(s)) buy(lastDay, s, STARTING_CASH * 0.1, "buy");
  }
  return { trades: trades.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)), cash, held };
};

// ---------------------------------------------------------------------------
const emails = PLAYERS.map((p) => `${p.local}${DOMAIN}`);

const undo = async () => {
  const r = await pool.query(`DELETE FROM users WHERE email = ANY($1::text[]) RETURNING email`, [emails]);
  console.log(`removed ${r.rowCount} demo player(s)`);
};

const apply = async () => {
  // Only symbols whose daily closes are already stored: trades are priced at
  // real closes, and fetching new ones needs the market-data key.
  const symbols = [...new Set(PLAYERS.flatMap((p) => p.portfolios.flatMap((f) => f.pool)))].sort();

  const rows = await pool.query(
    `SELECT symbol, to_char(date, 'YYYY-MM-DD') AS d, close FROM daily_prices WHERE symbol = ANY($1::text[]) ORDER BY symbol, date`,
    [symbols]
  );
  const closes: Closes = new Map();
  for (const r of rows.rows) {
    const list = closes.get(r.symbol) ?? [];
    list.push({ date: r.d, close: Number(r.close) });
    closes.set(r.symbol, list);
  }
  const missing = symbols.filter((s) => !(closes.get(s)?.length));
  if (missing.length) throw new Error(`no closes for ${missing.join(", ")}; add their closes first (needs MASSIVE_API_KEY)`);

  // The cached last price the live valuation reads.
  for (const s of symbols) {
    const last = closes.get(s)![closes.get(s)!.length - 1];
    await pool.query(
      `INSERT INTO stocks (stock_symbol, last_price, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (stock_symbol) DO NOTHING`,
      [s, last.close]
    );
  }

  const hash = await bcrypt.hash(PASSWORD, 10);
  const created: number[] = [];
  for (const p of PLAYERS) {
    const firstOpen = p.portfolios.map((f) => f.opened).sort()[0];
    const user = await pool.query(
      `INSERT INTO users (email, password, display_name, nickname, bio, avatar_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name, nickname = EXCLUDED.nickname,
         bio = EXCLUDED.bio, avatar_id = EXCLUDED.avatar_id
       RETURNING id`,
      [`${p.local}${DOMAIN}`, hash, p.name, p.nickname, p.bio, p.avatar, `${addDays(firstOpen, -1)}T12:00:00Z`]
    );
    const userId = user.rows[0].id;
    for (const spec of p.portfolios) {
      const plan = planTrades(spec, p, closes);
      const portfolio = await pool.query(
        `INSERT INTO portfolios (user_id, name, starting_balance, cash, created_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (user_id, name) DO UPDATE SET starting_balance = $3, cash = $4, created_at = $5
         RETURNING id`,
        [userId, spec.name, STARTING_CASH, plan.cash.toFixed(4), `${spec.opened}T08:00:00Z`]
      );
      const pid = portfolio.rows[0].id;
      await pool.query(`DELETE FROM watchlist WHERE portfolio_id = $1`, [pid]);
      await pool.query(`DELETE FROM trade_notes WHERE portfolio_id = $1`, [pid]);

      // The journal, in order; the open lots tracked to write the holdings after.
      const lots = new Map<string, { qty: number; cost: number; since: string; noteId: number }>();
      for (const t of plan.trades) {
        const at = `${t.date}T15:00:00Z`; // 17:00-18:00 in Israel, during the US session
        const n = await pool.query(
          `INSERT INTO trade_notes (user_id, portfolio_id, stock_symbol, action, quantity, price, note, occurred_at, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8) RETURNING id`,
          [userId, pid, t.symbol, t.action, t.quantity, t.price, t.note, at]
        );
        const lot = lots.get(t.symbol);
        if (t.action === "buy") {
          if (lot) {
            lot.cost += t.quantity * t.price;
            lot.qty += t.quantity;
          } else lots.set(t.symbol, { qty: t.quantity, cost: t.quantity * t.price, since: at, noteId: n.rows[0].id });
        } else if (lot) {
          const avg = lot.cost / lot.qty;
          lot.qty -= t.quantity;
          lot.cost = avg * lot.qty;
          if (lot.qty === 0) lots.delete(t.symbol);
        }
      }
      for (const [symbol, lot] of lots) {
        await pool.query(
          `INSERT INTO watchlist (user_id, portfolio_id, stock_symbol, price_at_time, quantity, added_at, trade_note_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [userId, pid, symbol, (lot.cost / lot.qty).toFixed(4), lot.qty, lot.since, lot.noteId]
        );
      }
      created.push(pid);
      console.log(
        `  ${p.nickname.padEnd(14)} ${spec.name.padEnd(20)} opened ${spec.opened}  ${String(plan.trades.length).padStart(2)} trades  ` +
          `${lots.size} holdings  cash $${plan.cash.toFixed(0)}`
      );
    }
  }

  console.log(`rebuilding the daily history of ${created.length} portfolios...`);
  let inconsistent = 0;
  for (const id of created) {
    const r = await rebuildPortfolio(id);
    if (r && !r.consistent) {
      inconsistent++;
      console.log(`  portfolio ${id} inconsistent: ${r.reason}`);
    }
  }
  console.log(`done: ${PLAYERS.length} players, ${created.length} portfolios, ${inconsistent} inconsistent. Password: ${PASSWORD}`);
};

(process.argv.includes("--undo") ? undo() : apply())
  .catch((error) => {
    console.error("SEED ERROR:", error.message ?? error);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
