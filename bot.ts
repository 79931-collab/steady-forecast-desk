// Steady Forecast Desk: prediction-market paper bot, "push when odds pay,
// stay steady otherwise". Core book: high-probability favorites (0.90-0.985)
// in larger size. Satellite book: 0.82-0.90 contracts with real odds, smaller
// size. Hard per-theme caps stop one story (e.g. Cuba) dominating the book.
// All parameters are env-tunable so tuning needs no code change. Stop-loss
// and take-profit exits protect MPPM(gamma=10), which punishes drawdown.
// Exits are driven by /v1/positions (authoritative qty, avg_cost and
// mark_price = the bid a long closes at), never by the curated
// /v1/instruments list: a held contract can leave that list and become
// close_only, and it must still be stop-lossable. Gamma search by question
// is the fallback price when the venue has no mark.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const API = "https://api.predicted.gg";
const GAMMA = "https://gamma-api.polymarket.com";
const KEY = process.env.PREDICTED_API_KEY || "";
const TAG = process.env.COMMIT_TAG || "00000000";
const STATE_PATH = process.env.STATE_PATH || "./state-prediction.json";
const num = (name: string, dflt: number) => {
  const v = parseFloat(process.env[name] || "");
  return Number.isFinite(v) ? v : dflt;
};
const DRY_RUN = process.env.DRY_RUN === "1";
const PER_POSITION_USD = num("PER_POSITION_USD", 2500); // core favorite size
const MAX_POSITIONS = num("MAX_POSITIONS", 14);
const MAX_TOTAL_USD = num("MAX_TOTAL_USD", 35000);
const MAX_EQUITY_FRAC = num("MAX_EQUITY_FRAC", 0.35);
const PRICE_MIN = num("PRICE_MIN", 0.82);
const PRICE_MAX = num("PRICE_MAX", 0.985);
const LIQ_MIN = num("LIQ_MIN", 10000);
const VOL_MIN = num("VOL_MIN", 2000);
const STOP_DROP = num("STOP_DROP", 0.06); // exit if price falls 6 points
const TAKE_PROFIT = num("TAKE_PROFIT", 0.99);
const THEME_MAX_POSITIONS = num("THEME_MAX_POSITIONS", 3);
const THEME_MAX_USD = num("THEME_MAX_USD", 6000);
// Odds-aware sizing: favorites get full size, longer odds get less.
export function positionUsd(price: number): number {
  if (price >= 0.93) return PER_POSITION_USD;
  if (price >= 0.87) return PER_POSITION_USD * 0.8;
  return PER_POSITION_USD * 0.6;
}
// Theme key for correlation caps: known story clusters first, else the
// question's own significant words.
const THEMES: [string, string[]][] = [
  ["cuba", ["cuba", "cuban", "diaz canel", "diaz-canel"]],
  ["iran-israel", ["iran", "israel", "ceasefire"]],
  ["ai-model", ["ai model", "openai", "google", "anthropic", "gemini", "chatgpt"]],
  ["ukraine-russia", ["ukraine", "russia", "putin", "zelensky"]],
  ["china-taiwan", ["taiwan", "china", "xi jinping"]],
  ["us-politics", ["trump", "biden", "congress", "senate", "shutdown"]],
  ["crypto", ["bitcoin", "ethereum", "btc", "eth", "solana"]],
];
export function themeOf(question: string): string {
  const q = question.toLowerCase();
  for (const [theme, keys] of THEMES) if (keys.some((k) => q.includes(k))) return theme;
  const words = q.replace(/[^a-z0-9 ]+/g, " ").split(/\s+/)
    .filter((w) => w.length > 3 && !["will", "the", "2026", "2027", "december", "january", "before", "after"].includes(w));
  return words.slice(0, 2).join("-") || "misc";
}

type Pos = { symbol: string; entryPrice: number; qty: number; question: string; endDate: string };
type State = { seq: number; positions: Record<string, Pos>; lastRun: string };
function loadState(): State {
  if (existsSync(STATE_PATH)) return JSON.parse(readFileSync(STATE_PATH, "utf8"));
  return { seq: 0, positions: {}, lastRun: "" };
}
function saveState(s: State) {
  mkdirSync(dirname(STATE_PATH) || ".", { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(s, null, 2));
}
async function api(path: string, init: any = {}) {
  const r = await fetch(API + path, {
    ...init,
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", ...(init.headers || {}) },
  });
  const text = await r.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { body = text; }
  if (!r.ok) throw new Error(`${path} ${r.status} ${JSON.stringify(body).slice(0, 300)}`);
  return body;
}
// predicted.gg symbol for a Polymarket binary contract, e.g.
// "Clarity Act signed in 2026?" + No -> CLARITY_ACT_SIGNED_IN_2026_NO.POLYMARKET
export function candidateSymbol(question: string, outcome: string): string {
  const base = question.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  const side = outcome.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return `${base}_${side}.POLYMARKET`;
}
export function acceptable(price: number, liquidity: number, volume24: number, endMs: number, nowMs: number): boolean {
  const days = (endMs - nowMs) / 86400000;
  return price >= PRICE_MIN && price <= PRICE_MAX && liquidity >= LIQ_MIN && volume24 >= VOL_MIN && days > 0.25 && days < 9;
}
async function gammaMarkets(): Promise<any[]> {
  const out: any[] = [];
  for (const offset of [0, 100, 200]) {
    const url = `${GAMMA}/markets?limit=100&offset=${offset}&active=true&closed=false&order=volume24hr&ascending=false`;
    const r = await fetch(url);
    if (!r.ok) break;
    const page = await r.json();
    if (!Array.isArray(page) || page.length === 0) break;
    out.push(...page);
  }
  return out;
}
async function listInstruments(): Promise<any[]> {
  const out: any[] = [];
  let cursor = "";
  for (let page = 0; page < 20; page++) {
    const q = `asset_class=prediction&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const res = await api(`/v1/instruments?${q}`);
    out.push(...(res.items || []));
    if (!res.has_more) break;
    cursor = res.next_cursor;
  }
  return out;
}
function normalize(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}
async function place(state: State, symbol: string, side: string, notional: number) {
  if (DRY_RUN) {
    console.log("dry-run order", side, symbol, notional.toFixed(2));
    return { status: "dry-run" };
  }
  state.seq += 1;
  const order = {
    client_order_id: `mf1.${TAG}.${state.seq}`,
    symbol, asset_class: "prediction", side, type: "market",
    time_in_force: "gtc", notional: notional.toFixed(2),
  };
  const res = await api("/v1/orders", { method: "POST", body: JSON.stringify(order) });
  console.log("order", order.client_order_id, side, symbol, order.notional, res.order?.status || res.status || "accepted");
  saveState(state);
  return res;
}
// Exit by exact qty with position_effect=close: the only order a close_only
// or resolution-disputed contract still accepts, and it can never overshoot
// flat or leave a dust remainder the way a notional sell can.
async function placeClose(state: State, symbol: string, qty: number) {
  if (DRY_RUN) {
    console.log("dry-run close", symbol, qty);
    return { status: "dry-run" };
  }
  // Venue qty increment is 0.01: fractional share counts from notional buys
  // (e.g. 3568.702912) are refused with qty_increment, which silently
  // disabled every stop-loss. Floor to the increment; dust <0.01 remains.
  const q = Math.floor(qty * 100) / 100;
  if (q <= 0) return { status: "dust" };
  state.seq += 1;
  const order = {
    client_order_id: `mf1.${TAG}.${state.seq}`,
    symbol, asset_class: "prediction", side: "sell", type: "market",
    time_in_force: "gtc", qty: q.toFixed(2), position_effect: "close",
  };
  const res = await api("/v1/orders", { method: "POST", body: JSON.stringify(order) });
  console.log("order", order.client_order_id, "sell-close", symbol, order.qty, res.order?.status || res.status || "accepted");
  saveState(state);
  return res;
}
// Fallback price for a held contract with no venue mark: search Gamma by the
// exact question and read the matching outcome price.
async function gammaPriceByQuestion(question: string, symbol: string): Promise<number | null> {
  try {
    const r = await fetch(`${GAMMA}/public-search?q=${encodeURIComponent(question)}&limit_per_type=10`);
    if (!r.ok) return null;
    const body = await r.json();
    const side = symbol.endsWith("_YES.POLYMARKET") ? "yes" : "no";
    for (const ev of body.events || []) {
      for (const m of ev.markets || []) {
        if (normalize(m.question || "") !== normalize(question)) continue;
        const outcomes = JSON.parse(m.outcomes || "[]");
        const prices = JSON.parse(m.outcomePrices || "[]");
        const idx = outcomes.findIndex((o: string) => normalize(o) === side);
        if (idx >= 0 && Number.isFinite(parseFloat(prices[idx]))) return parseFloat(prices[idx]);
      }
    }
  } catch { /* fall through to unpriced handling */ }
  return null;
}
async function main() {
  if (!KEY) throw new Error("PREDICTED_API_KEY not set");
  const state = loadState();
  const account = await api("/v1/account");
  const equity = parseFloat(account.equity);
  const markets = await gammaMarkets();
  const now = Date.now();
  // predicted.gg lists a curated set of prediction contracts; start from its
  // instrument list and match each contract to its Polymarket price by name.
  const instruments = await listInstruments();
  const gammaByQuestion = new Map<string, any>();
  for (const m of markets) gammaByQuestion.set(normalize(m.question || ""), m);
  const priceBySymbol = new Map<string, { price: number; market: any; outcome: string }>();
  for (const inst of instruments) {
    if (!inst.tradable || inst.asset_class !== "prediction") continue;
    const m = gammaByQuestion.get(normalize(inst.name || ""));
    if (!m) continue;
    let outcomes: string[] = [], prices: string[] = [];
    try { outcomes = JSON.parse(m.outcomes || "[]"); prices = JSON.parse(m.outcomePrices || "[]"); } catch { continue; }
    const idx = outcomes.findIndex((o) => normalize(o) === normalize(inst.outcome_side || ""));
    if (idx < 0) continue;
    priceBySymbol.set(inst.symbol, { price: parseFloat(prices[idx]), market: m, outcome: outcomes[idx] });
  }
  console.log("instruments", instruments.length, "priced", priceBySymbol.size);
  // Reconcile with the venue: /v1/positions is the source of truth for what
  // is held, at what cost, and at what mark. Local state only remembers the
  // question and end date. This covers contracts that left the curated
  // instruments list (close_only) and any fill drift.
  const live = await api("/v1/positions");
  const liveBySymbol = new Map<string, any>();
  for (const p of live.items || []) {
    if (p.asset_class !== "prediction" || parseFloat(p.qty) <= 0) continue;
    liveBySymbol.set(p.symbol, p);
    const known = state.positions[p.symbol];
    state.positions[p.symbol] = {
      symbol: p.symbol,
      entryPrice: parseFloat(p.avg_cost),
      qty: parseFloat(p.qty),
      question: known?.question || p.symbol,
      endDate: known?.endDate || "2099-01-01T00:00:00Z",
    };
  }
  for (const symbol of Object.keys(state.positions)) {
    if (!liveBySymbol.has(symbol)) delete state.positions[symbol];
  }
  const unlisted = [...liveBySymbol.keys()].filter((s) => !instruments.some((i) => i.symbol === s));
  console.log("live positions", liveBySymbol.size, "not in instruments list", unlisted.length, unlisted.join(","));
  // Exits first: take profit near certainty, stop on adverse move. Price
  // priority: venue mark_price (the bid a long closes at), then Gamma
  // matched price, then Gamma search by question. Never silently skip a
  // held contract for lack of a quote.
  for (const [symbol, pos] of Object.entries(state.positions)) {
    const livePos = liveBySymbol.get(symbol);
    let price: number | null = livePos?.mark_price != null ? parseFloat(livePos.mark_price) : null;
    let source = "mark";
    if (price == null || !Number.isFinite(price)) {
      price = priceBySymbol.get(symbol)?.price ?? null;
      source = "gamma-list";
    }
    if (price == null) {
      price = await gammaPriceByQuestion(pos.question, symbol);
      source = "gamma-search";
    }
    if (price == null) {
      console.error("UNPRICED held position, cannot evaluate exit", symbol);
      continue;
    }
    const endMs = Date.parse(pos.endDate);
    const reason = price >= TAKE_PROFIT ? "take-profit"
      : price <= pos.entryPrice - STOP_DROP ? "stop-loss"
      : (endMs - now < 6 * 3600 * 1000 && price < 0.85) ? "near-expiry-weak" : null;
    console.log("held", symbol, "entry", pos.entryPrice.toFixed(4), "price", price.toFixed(4), source, reason || "hold");
    if (reason) {
      try {
        await placeClose(state, symbol, pos.qty);
        delete state.positions[symbol];
      } catch (e: any) { console.error("exit failed", symbol, e.message); }
    }
  }
  saveState(state);
  // Entries: favorites plus odds satellites, per-theme correlation caps.
  let heldUsd = Object.values(state.positions).reduce((a, p) => a + p.qty * p.entryPrice, 0);
  const themeCount = new Map<string, number>();
  const themeUsd = new Map<string, number>();
  for (const p of Object.values(state.positions)) {
    const t = themeOf(p.question);
    themeCount.set(t, (themeCount.get(t) || 0) + 1);
    themeUsd.set(t, (themeUsd.get(t) || 0) + p.qty * p.entryPrice);
  }
  const candidates = [...priceBySymbol.entries()]
    .filter(([symbol, v]) => !state.positions[symbol] &&
      acceptable(v.price, parseFloat(v.market.liquidity || "0"), parseFloat(v.market.volume24hr || "0"),
        Date.parse(v.market.endDate), now))
    .sort((a, b) => parseFloat(b[1].market.volume24hr || "0") - parseFloat(a[1].market.volume24hr || "0"));
  console.log("markets", markets.length, "candidates", candidates.length, "held", Object.keys(state.positions).length,
    "heldUsd", Math.round(heldUsd), "themes", JSON.stringify([...themeCount.entries()]));
  for (const [symbol, v] of candidates) {
    if (Object.keys(state.positions).length >= MAX_POSITIONS) break;
    const size = positionUsd(v.price);
    if (heldUsd + size > Math.min(MAX_TOTAL_USD, equity * MAX_EQUITY_FRAC)) break;
    const theme = themeOf(v.market.question);
    if ((themeCount.get(theme) || 0) >= THEME_MAX_POSITIONS) {
      console.log("skip theme cap", theme, v.market.question);
      continue;
    }
    if ((themeUsd.get(theme) || 0) + size > THEME_MAX_USD) continue;
    try {
      await place(state, symbol, "buy", size);
      state.positions[symbol] = {
        symbol, entryPrice: v.price, qty: size / v.price,
        question: v.market.question, endDate: v.market.endDate,
      };
      heldUsd += size;
      themeCount.set(theme, (themeCount.get(theme) || 0) + 1);
      themeUsd.set(theme, (themeUsd.get(theme) || 0) + size);
      saveState(state);
    } catch (e: any) { console.error("entry failed", symbol, e.message); }
  }
  state.lastRun = new Date().toISOString();
  saveState(state);
  console.log("equity", equity, "positions", Object.keys(state.positions).length, "seq", state.seq);
}
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
