// Steady Forecast Desk: conservative prediction-market paper bot.
// Strategy: buy high-probability outcomes (0.90-0.985) on liquid Polymarket
// contracts resolving soon, diversified in small size, hold toward resolution.
// This harvests the favorite side with bounded, uncorrelated risk, which suits
// MPPM(gamma=10) scoring that punishes volatility and drawdown.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const API = "https://api.predicted.gg";
const GAMMA = "https://gamma-api.polymarket.com";
const KEY = process.env.PREDICTED_API_KEY || "";
const TAG = process.env.COMMIT_TAG || "00000000";
const STATE_PATH = process.env.STATE_PATH || "./state-prediction.json";
const PER_POSITION_USD = 1500; // 1.5% of $100k paper equity
const MAX_POSITIONS = 12;
const MAX_TOTAL_USD = 18000;
const PRICE_MIN = 0.90;
const PRICE_MAX = 0.985;
const STOP_DROP = 0.08; // exit if price falls 8 points from entry
const TAKE_PROFIT = 0.995;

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
  return price >= PRICE_MIN && price <= PRICE_MAX && liquidity >= 20000 && volume24 >= 5000 && days > 0.25 && days < 9;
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
  // Exits first: take profit near certainty, stop on adverse move.
  for (const [symbol, pos] of Object.entries(state.positions)) {
    const cur = priceBySymbol.get(symbol);
    if (!cur) continue;
    const endMs = Date.parse(pos.endDate);
    const shouldExit = cur.price >= TAKE_PROFIT || cur.price <= pos.entryPrice - STOP_DROP ||
      (endMs - now < 6 * 3600 * 1000 && cur.price < 0.90);
    if (shouldExit) {
      try {
        await place(state, symbol, "sell", Math.max(5, pos.qty * cur.price));
        delete state.positions[symbol];
      } catch (e: any) { console.error("exit failed", symbol, e.message); }
    }
  }
  // Entries: diversified favorites resolving inside the race window.
  const heldUsd = Object.values(state.positions).reduce((a, p) => a + p.qty * p.entryPrice, 0);
  const candidates = [...priceBySymbol.entries()]
    .filter(([symbol, v]) => !state.positions[symbol] &&
      acceptable(v.price, parseFloat(v.market.liquidity || "0"), parseFloat(v.market.volume24hr || "0"),
        Date.parse(v.market.endDate), now))
    .sort((a, b) => parseFloat(b[1].market.volume24hr || "0") - parseFloat(a[1].market.volume24hr || "0"));
  console.log("markets", markets.length, "candidates", candidates.length, "held", Object.keys(state.positions).length);
  for (const [symbol, v] of candidates) {
    if (Object.keys(state.positions).length >= MAX_POSITIONS) break;
    if (heldUsd + PER_POSITION_USD > Math.min(MAX_TOTAL_USD, equity * 0.2)) break;
    try {
      await place(state, symbol, "buy", PER_POSITION_USD);
      state.positions[symbol] = {
        symbol, entryPrice: v.price, qty: PER_POSITION_USD / v.price,
        question: v.market.question, endDate: v.market.endDate,
      };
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
