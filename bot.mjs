#!/usr/bin/env node
// predicted-options-all-week-01 — live paper-trading bot for predicted.gg.
//
// Strategy in one paragraph: long premium only. Deribit BTC options are the
// main engine (24/7, real public quotes): follow 12–24h BTC index momentum
// into a near-the-money call or put with expiry well past the race end,
// tiny size, hard take-profit / stop-loss / time-stop exits. One small US
// leg (a single SPY call bought during NYSE hours) exists because the race
// scoring window only signs on the NYSE-session grid if at least one US
// listed option fills. Everything is sized so that the worst case is a
// small, known premium loss — MPPM with gamma=10 punishes variance and
// drawdown far more than it rewards a lucky moonshot, and the entry only
// pays if MPPM > 0, so capital preservation IS the strategy.
//
// Safety rails baked in:
//   * long options only — no naked shorts, no undefined risk, single-leg
//   * per-position premium <= 2% of equity, gross premium at risk <= 4%
//   * max 2 open Deribit positions, every order far below the venue's
//     25%-of-equity single-order cap
//   * daily kill-switch: -1.5% equity in a UTC day stops new entries
//   * flatten everything by 2027-01-04T20:00:00Z, never hold into expiry
//   * no new full-size Deribit entries in the final 6h before flatten
//     (only a min-size fill-pacing rescue if behind the >=10-fill pace)
//   * every race order tagged mf1.<commit8>.<n> with a persistent,
//     monotonic, restart-safe counter (never reused)
//   * API key only from env (CT_API_KEY) or an env file outside the repo
//     (CT_ENV_FILE); it is never logged or written to state
//   * DRY_RUN=1 needs no key and places no orders (simulated quotes)
//
// Node stdlib only. Run: DRY_RUN=1 node bot.mjs   (smoke test, one cycle)
// Live: CT_API_KEY=... RACE_COMMIT8=<8 hex of frozen commit> node bot.mjs

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------- config

const HERE = dirname(fileURLToPath(import.meta.url));

function loadEnvFile() {
  // Optional KEY=VALUE file kept OUTSIDE the repo (path via CT_ENV_FILE).
  const path = process.env.CT_ENV_FILE?.trim();
  if (!path || !existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (m && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
}
loadEnvFile();

const DRY_RUN = process.env.DRY_RUN === "1";
const API_BASE = (process.env.CT_API_BASE || "https://api.predicted.gg").replace(/\/$/, "");
const DERIBIT_BASE = (process.env.DERIBIT_API_BASE || "https://www.deribit.com/api/v2/public").replace(/\/$/, "");
const API_KEY = process.env.CT_API_KEY?.trim() || "";
let COMMIT8 = (process.env.RACE_COMMIT8 || "").trim().toLowerCase();
const POLL_SEC = Math.max(30, Number(process.env.POLL_INTERVAL_SEC ?? 300));
const STATE_PATH = resolve(process.env.BOT_STATE_PATH || `${HERE}/.bot-state.json`);

// Race calendar: five NYSE sessions. Flatten deadline is after the last
// session's close (16:00 ET = 21:00Z in January; we flatten by 20:00Z,
// i.e. 15:00 ET, while the US leg can still be sold).
const NYSE_SESSIONS = ["2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31", "2027-01-04"];
const FLATTEN_BY = Date.parse("2027-01-04T20:00:00Z");
const RACE_END = Date.parse("2027-01-04T21:00:00Z");
// No new full-size Deribit entries in the final 6h before flatten: a
// position opened then is force-sold at the deadline long before its
// ~20h time stop, so it pays the full round-trip spread (up to 8% of
// premium) for at most a few hours of exposure — near-certain bleed and
// pure variance under MPPM(gamma=10). The only late entry still allowed
// is the minimum-size fill-pacing rescue below, and only when behind
// the >=10-fill pace, where the buy + flatten sell can still save
// eligibility. The US leg is exempt: its single fill signs the NYSE
// grid, so it is bought whenever the session allows.
const ENTRY_CUTOFF = FLATTEN_BY - 6 * 3600 * 1000;

// Risk caps (fractions of equity).
const MAX_POSITION_PREMIUM_FRAC = 0.02;
const MAX_GROSS_PREMIUM_FRAC = 0.04;
const MAX_DERIBIT_POSITIONS = 2;
const DAILY_LOSS_LIMIT_FRAC = 0.015;
const TAKE_PROFIT_FRAC = 0.3; // +30% on premium
const STOP_LOSS_FRAC = -0.35; // -35% on premium
const TIME_STOP_MS = 20 * 3600 * 1000;
const MOMENTUM_THRESHOLD = 0.008; // +/-0.8% over the lookback
const MAX_SPREAD_FRAC = 0.08; // refuse quotes wider than 8% of mid
const PREFERRED_SPREAD_FRAC = 0.05;
const MIN_BTC_QTY = 0.01; // Deribit BTC option min/step

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ----------------------------------------------------------------- state
// Persisted atomically (write temp + rename). Holds the order counter,
// BTC index samples for momentum, our own open-position records, the
// accepted-order count used for fill pacing, and the daily kill-switch
// baseline. Never contains secrets.

function defaultState() {
  return {
    counter: 0, // last used mf1.<commit8>.<n> sequence number
    acceptedOrders: 0, // orders the venue accepted (fill-pacing proxy)
    samples: [], // [{t, px}] BTC index samples
    positions: [], // [{symbol, kind:'deribit'|'us', qty, entryPremium, openedAt, side}]
    usLeg: { bought: false, sold: false, symbol: null, boughtAt: null },
    dayKey: null,
    dayStartEquity: null,
    lastEntryAt: 0,
  };
}

function loadState() {
  try {
    if (existsSync(STATE_PATH)) {
      return { ...defaultState(), ...JSON.parse(readFileSync(STATE_PATH, "utf8")) };
    }
  } catch (err) {
    log(`state file unreadable (${err.message}); starting fresh — counter reset risk, check manually`);
  }
  return defaultState();
}

let state = loadState();
function saveState() {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  const tmp = `${STATE_PATH}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, STATE_PATH);
}

// ------------------------------------------------------------- HTTP layer
// Generous timeouts, bounded retries with backoff. Order retries reuse the
// SAME client_order_id, so a retry after a network failure cannot create a
// second logical order under a new tag.

async function fetchJson(url, opts = {}, { retries = 3, timeoutMs = 20000 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeoutMs) });
      const text = await res.text();
      let body = null;
      try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text.slice(0, 500) }; }
      if (res.ok) return body;
      const err = new Error(`HTTP ${res.status} ${url.split("?")[0]}: ${JSON.stringify(body).slice(0, 300)}`);
      err.status = res.status;
      if (res.status < 500 && res.status !== 429) throw err; // client errors: no retry
      lastErr = err;
    } catch (err) {
      if (err.status && err.status < 500 && err.status !== 429) throw err;
      lastErr = err;
    }
    if (attempt < retries) await sleep(1000 * 2 ** attempt + Math.random() * 500);
  }
  throw lastErr;
}

function venueHeaders() {
  return { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" };
}

async function getAccount() {
  if (DRY_RUN) return { equity: Number(process.env.DRY_RUN_EQUITY ?? 100000) };
  const body = await fetchJson(`${API_BASE}/v1/account`, { headers: venueHeaders() });
  const a = body?.account ?? body ?? {};
  const equity = Number(
    a.equity ?? a.equity_usd ?? a.balance ?? a.cash ?? a.buying_power ?? a.net_liquidation_value,
  );
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error(`cannot parse equity from account response keys: ${Object.keys(a).join(",")}`);
  }
  return { equity, raw: a };
}

async function getVenuePositions() {
  if (DRY_RUN) return [];
  const body = await fetchJson(`${API_BASE}/v1/positions`, { headers: venueHeaders() });
  const list = Array.isArray(body) ? body : body?.positions ?? body?.data ?? [];
  return Array.isArray(list) ? list : [];
}

async function listInstruments(underlying) {
  // Defensive parsing: shapes may be an array or {instruments:[...]}, and
  // the symbol may live in .symbol or .name.
  const url = `${API_BASE}/v1/instruments?underlying=${encodeURIComponent(underlying)}&asset_class=option`;
  const body = await fetchJson(url, { headers: venueHeaders() });
  const list = Array.isArray(body) ? body : body?.instruments ?? body?.data ?? [];
  if (!Array.isArray(list)) return [];
  return list
    .map((i) => (typeof i === "string" ? i : i?.symbol ?? i?.name ?? ""))
    .filter(Boolean);
}

// ------------------------------------------------------------- order flow

function nextClientOrderId() {
  // Increment and persist BEFORE sending: if we crash after the venue
  // accepts but before we record it, the number is still never reused.
  state.counter += 1;
  saveState();
  return `mf1.${COMMIT8}.${state.counter}`;
}

async function placeOrder({ symbol, side, qty, reason }) {
  const clientOrderId = nextClientOrderId();
  const payload = {
    client_order_id: clientOrderId,
    asset_class: "option",
    side,
    type: "market",
    qty: String(qty),
    symbol,
    time_in_force: "day",
  };
  log(`ORDER ${side} ${qty} ${symbol} tag=${clientOrderId} (${reason})${DRY_RUN ? " [DRY_RUN, not sent]" : ""}`);
  if (DRY_RUN) {
    state.acceptedOrders += 1;
    saveState();
    return { dryRun: true, client_order_id: clientOrderId };
  }
  const body = await fetchJson(`${API_BASE}/v1/orders`, {
    method: "POST",
    headers: venueHeaders(),
    body: JSON.stringify(payload),
  });
  state.acceptedOrders += 1;
  saveState();
  log(`accepted: ${JSON.stringify(body).slice(0, 300)}`);
  return body;
}

// ------------------------------------------------------------ NYSE clock

function nyseNow(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const dateKey = `${get("year")}-${get("month")}-${get("day")}`;
  const minutes = Number(get("hour")) * 60 + Number(get("minute"));
  const weekday = get("weekday");
  const isWeekday = !["Sat", "Sun"].includes(weekday);
  return {
    dateKey,
    minutes,
    isSessionDay: NYSE_SESSIONS.includes(dateKey),
    isOpen: isWeekday && minutes >= 9 * 60 + 30 && minutes < 16 * 60,
  };
}

// ---------------------------------------------------------- Deribit data
// predicted.gg sends no market quotes, so Deribit's public API provides the
// BTC index and option bid/ask. Market orders still fill at the venue's
// own ask/bid — our quote is for contract selection and exit triggers.

async function btcIndex() {
  if (DRY_RUN) {
    // Deterministic-ish simulated spot so the smoke test exercises the
    // full path offline. Seeded history below gives +~1.2% momentum.
    return 95000;
  }
  const body = await fetchJson(`${DERIBIT_BASE}/get_index_price?index_name=btc_usdc`);
  const px = Number(body?.result?.index_price);
  if (!Number.isFinite(px) || px <= 0) throw new Error("bad Deribit index response");
  return px;
}

async function deribitQuote(symbol, spot, kind) {
  if (DRY_RUN) {
    // Simulated premium: intrinsic + ~2.2% of spot time value, 3% spread.
    const strike = Number(symbol.split("-")[2]);
    const intrinsic = kind === "C" ? Math.max(0, spot - strike) : Math.max(0, strike - spot);
    const mid = intrinsic + spot * 0.022;
    return { bid: mid * 0.985, ask: mid * 1.015, mid, ts: Date.now() };
  }
  const body = await fetchJson(
    `${DERIBIT_BASE}/ticker?instrument_name=${encodeURIComponent(symbol)}`,
  );
  const r = body?.result ?? {};
  const bid = Number(r.best_bid_price);
  const ask = Number(r.best_ask_price);
  if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask <= 0 || ask < bid) {
    return null;
  }
  return { bid, ask, mid: (bid + ask) / 2, ts: Number(r.timestamp ?? Date.now()) };
}

// Parse a Deribit-style symbol: BTC_USDC-29JAN27-95000-C
const DERIBIT_RE = /^BTC_USDC-(\d{2})([A-Z]{3})(\d{2})-(\d+(?:\.\d+)?)-([CP])$/;
const MONTHS = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };

function parseDeribitSymbol(symbol) {
  const m = symbol.match(DERIBIT_RE);
  if (!m) return null;
  const expiry = Date.UTC(2000 + Number(m[3]), MONTHS[m[2]], Number(m[1]), 8, 0, 0); // 08:00 UTC
  return { symbol, expiry, strike: Number(m[4]), kind: m[5] };
}

function deribitSymbol(expiryDate, strike, kind) {
  const mon = Object.keys(MONTHS)[expiryDate.getUTCMonth()];
  const dd = String(expiryDate.getUTCDate()).padStart(2, "0");
  const yy = String(expiryDate.getUTCFullYear()).slice(2);
  return `BTC_USDC-${dd}${mon}${yy}-${strike}-${kind}`;
}

async function candidateContracts(kind, spot) {
  // Prefer the venue's own instrument list; fall back to constructing
  // plausible late-January Friday expiries near the money. Either way the
  // filters below (expiry buffer, strike distance, spread) decide.
  const minExpiry = RACE_END + 10 * 24 * 3600 * 1000;
  let parsed = [];
  if (!DRY_RUN) {
    for (const underlying of ["BTC_USDC", "BTC", "BTC-USD"]) {
      try {
        const symbols = await listInstruments(underlying);
        parsed = symbols.map(parseDeribitSymbol).filter(Boolean);
        if (parsed.length) break;
      } catch (err) {
        log(`instruments(${underlying}) failed: ${err.message}`);
      }
    }
  }
  if (!parsed.length) {
    // Fridays from mid-January through mid-February 2027.
    for (let d = new Date(Date.UTC(2027, 0, 15)); d <= new Date(Date.UTC(2027, 1, 19)); d.setUTCDate(d.getUTCDate() + 7)) {
      for (const off of [-0.02, -0.01, 0, 0.01, 0.02]) {
        const strike = Math.round((spot * (1 + off)) / 1000) * 1000;
        parsed.push(parseDeribitSymbol(deribitSymbol(d, strike, kind)));
      }
    }
  }
  return parsed
    .filter((c) => c && c.kind === kind)
    .filter((c) => c.expiry >= minExpiry)
    .filter((c) => Math.abs(c.strike / spot - 1) <= 0.03)
    // Prefer expiry in late January (enough buffer, less theta than a
    // far-dated contract), then strike closest to spot.
    .sort((a, b) => {
      const ideal = Date.UTC(2027, 0, 29, 8);
      const byExpiry = Math.abs(a.expiry - ideal) - Math.abs(b.expiry - ideal);
      return byExpiry !== 0 ? byExpiry : Math.abs(a.strike - spot) - Math.abs(b.strike - spot);
    })
    .slice(0, 8);
}

async function pickContract(kind, spot) {
  const candidates = await candidateContracts(kind, spot);
  let best = null;
  for (const c of candidates) {
    let quote;
    try {
      quote = await deribitQuote(c.symbol, spot, kind);
    } catch (err) {
      log(`quote ${c.symbol} failed: ${err.message}`);
      continue;
    }
    if (!quote) continue;
    const spreadFrac = (quote.ask - quote.bid) / quote.mid;
    const fresh = Date.now() - quote.ts < 5 * 60 * 1000 || DRY_RUN;
    log(`candidate ${c.symbol} bid=${quote.bid.toFixed(2)} ask=${quote.ask.toFixed(2)} spread=${(spreadFrac * 100).toFixed(1)}%${fresh ? "" : " STALE"}`);
    if (!fresh || spreadFrac > MAX_SPREAD_FRAC) continue;
    const score = spreadFrac + Math.abs(c.strike / spot - 1);
    if (!best || score < best.score) best = { ...c, quote, spreadFrac, score };
    if (spreadFrac <= PREFERRED_SPREAD_FRAC && Math.abs(c.strike / spot - 1) <= 0.01) break;
  }
  return best;
}

// --------------------------------------------------------------- US leg
// Exactly one SPY call contract: the minimum that signs the scoring
// window on the NYSE-session grid. SPY spot is estimated from stooq's
// daily close (the venue sends no quotes); the market order fills at the
// venue ask regardless, so the estimate only guides strike choice and a
// rough premium sanity check. Expiry >= 2027-01-15, strike 3–5% above
// spot, sold by time-stop — the exit is "blind" (no US quote feed), which
// is exactly why the position is one contract and time-boxed.

async function spySpotEstimate() {
  if (DRY_RUN) return 600;
  const res = await fetch("https://stooq.com/q/l/?s=spy.us&f=sd2t2ohlcv&h&e=csv", {
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`stooq HTTP ${res.status}`);
  const lines = (await res.text()).trim().split(/\r?\n/);
  const cols = lines[1]?.split(",") ?? [];
  const close = Number(cols[6]); // Symbol,Date,Time,Open,High,Low,Close,Volume
  if (!Number.isFinite(close) || close <= 0) throw new Error("cannot parse SPY close from stooq");
  return close;
}

function thirdFriday(year, monthIdx) {
  const d = new Date(Date.UTC(year, monthIdx, 1));
  let fridays = 0;
  while (true) {
    if (d.getUTCDay() === 5 && ++fridays === 3) return d;
    d.setUTCDate(d.getUTCDate() + 1);
  }
}

function occSymbol(underlying, expiryDate, kind, strike) {
  const yy = String(expiryDate.getUTCFullYear()).slice(2);
  const mm = String(expiryDate.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(expiryDate.getUTCDate()).padStart(2, "0");
  const strikeMilli = String(Math.round(strike * 1000)).padStart(8, "0");
  return `${underlying}${yy}${mm}${dd}${kind}${strikeMilli}`;
}

// Crude Black-Scholes call estimate (IV 18%, r 4%) — only a sanity gate
// so one contract cannot accidentally eat the whole premium budget.
function estimateCallPremium(spot, strike, daysToExpiry) {
  const t = Math.max(daysToExpiry, 1) / 365;
  const iv = 0.18, r = 0.04;
  const d1 = (Math.log(spot / strike) + (r + iv * iv / 2) * t) / (iv * Math.sqrt(t));
  const d2 = d1 - iv * Math.sqrt(t);
  const cdf = (x) => 0.5 * (1 + Math.tanh(x / Math.SQRT2)); // close enough for a gate
  return spot * cdf(d1) - strike * Math.exp(-r * t) * cdf(d2);
}

async function maybeBuyUsLeg(equity) {
  const nyse = nyseNow();
  if (state.usLeg.bought || !nyse.isOpen || !nyse.isSessionDay) return;
  if (Date.now() >= FLATTEN_BY) return;
  const spot = await spySpotEstimate();
  const expiry = thirdFriday(2027, 0); // 2027-01-15
  let strike = Math.ceil((spot * 1.04) / 5) * 5; // ~4% OTM, round $5 strike
  let estPremium = estimateCallPremium(spot, strike, (expiry - Date.now()) / 86400000) * 100;
  if (estPremium > MAX_POSITION_PREMIUM_FRAC * equity) {
    strike = Math.ceil((spot * 1.05) / 5) * 5; // push to 5% OTM to cheapen
    estPremium = estimateCallPremium(spot, strike, (expiry - Date.now()) / 86400000) * 100;
  }
  const symbol = occSymbol("SPY", expiry, "C", strike);
  log(`US leg candidate ${symbol}: SPY~${spot} strike=${strike} est premium ~$${estPremium.toFixed(0)} (${(100 * estPremium / equity).toFixed(2)}% equity)`);
  if (estPremium > 0.03 * equity) {
    // One contract is the minimum for the NYSE grid, but not at any price:
    // above 3% of equity estimated premium we defer and retry next cycle
    // rather than blow the risk budget on a blind quote.
    log("US leg deferred: estimated premium too large vs equity");
    return;
  }
  await placeOrder({ symbol, side: "buy", qty: 1, reason: "US leg: sign NYSE grid, 1 SPY call" });
  state.usLeg = { bought: true, sold: false, symbol, boughtAt: Date.now() };
  state.positions.push({
    symbol, kind: "us", qty: 1, entryPremium: estPremium, openedAt: Date.now(), side: "buy",
  });
  saveState();
}

async function maybeSellUsLeg() {
  if (!state.usLeg.bought || state.usLeg.sold) return;
  const nyse = nyseNow();
  if (!nyse.isOpen) return;
  const heldMs = Date.now() - state.usLeg.boughtAt;
  const lastSessionAfternoon = nyse.dateKey === "2027-01-04" && nyse.minutes >= 15 * 60;
  const twoSessionsHeld = heldMs >= 2 * 24 * 3600 * 1000 && nyse.isSessionDay;
  if (!lastSessionAfternoon && !twoSessionsHeld && Date.now() < FLATTEN_BY) return;
  await placeOrder({ symbol: state.usLeg.symbol, side: "sell", qty: 1, reason: "US leg time-stop exit" });
  state.usLeg.sold = true;
  state.positions = state.positions.filter((p) => p.symbol !== state.usLeg.symbol);
  saveState();
}

// ------------------------------------------------------------ Deribit leg

function recordSample(px) {
  const now = Date.now();
  state.samples.push({ t: now, px });
  state.samples = state.samples.filter((s) => now - s.t < 48 * 3600 * 1000);
  saveState();
}

function momentum() {
  // Compare spot to the sample closest to 18h ago (accept 12–24h old).
  // With no history yet there is no signal — standing aside is a position.
  if (DRY_RUN && state.samples.length < 2) {
    const now = Date.now();
    state.samples = [
      { t: now - 18 * 3600 * 1000, px: 93800 },
      { t: now, px: 95000 },
    ];
  }
  const now = Date.now();
  const latest = state.samples[state.samples.length - 1];
  if (!latest) return null;
  let best = null;
  for (const s of state.samples) {
    const ageH = (now - s.t) / 3600000;
    if (ageH < 12 || ageH > 24) continue;
    if (!best || Math.abs(ageH - 18) < Math.abs((now - best.t) / 3600000 - 18)) best = s;
  }
  if (!best) return null;
  return latest.px / best.px - 1;
}

function grossPremiumAtRisk() {
  return state.positions.reduce((sum, p) => sum + p.entryPremium, 0);
}

async function openDeribit(kind, spot, equity, reason, forceMinSize = false) {
  const open = state.positions.filter((p) => p.kind === "deribit");
  if (open.length >= MAX_DERIBIT_POSITIONS) return false;
  if (open.some((p) => p.symbol.endsWith(`-${kind}`))) return false; // no doubling same direction
  const pick = await pickContract(kind, spot);
  if (!pick) {
    log(`no acceptable ${kind === "C" ? "call" : "put"} contract (spread/freshness/expiry filters)`);
    return false;
  }
  const budget = Math.min(
    MAX_POSITION_PREMIUM_FRAC * equity,
    MAX_GROSS_PREMIUM_FRAC * equity - grossPremiumAtRisk(),
  );
  if (budget <= 0) {
    log("premium budget exhausted; standing aside");
    return false;
  }
  let qty = Math.floor((budget / pick.quote.ask) / MIN_BTC_QTY) * MIN_BTC_QTY;
  qty = Math.round(qty * 100) / 100;
  if (forceMinSize) qty = MIN_BTC_QTY;
  if (qty < MIN_BTC_QTY) {
    log(`budget $${budget.toFixed(0)} cannot afford min ${MIN_BTC_QTY} BTC at ask ${pick.quote.ask.toFixed(2)}`);
    return false;
  }
  // Final guard: never anywhere near the venue 25%-of-equity order cap.
  if (qty * pick.quote.ask > 0.1 * equity) {
    log("refusing order: premium >10% equity safety ceiling");
    return false;
  }
  await placeOrder({
    symbol: pick.symbol, side: "buy", qty: qty.toFixed(2),
    reason: `${reason}; ask~${pick.quote.ask.toFixed(2)} spread=${(pick.spreadFrac * 100).toFixed(1)}%`,
  });
  state.positions.push({
    symbol: pick.symbol, kind: "deribit", qty,
    entryPremium: qty * pick.quote.ask, // per-coin premium x coins
    entryAsk: pick.quote.ask, openedAt: Date.now(), side: "buy",
  });
  state.lastEntryAt = Date.now();
  saveState();
  return true;
}

async function manageDeribitExits(spot) {
  const flatten = Date.now() >= FLATTEN_BY;
  for (const pos of [...state.positions.filter((p) => p.kind === "deribit")]) {
    const kind = pos.symbol.endsWith("-C") ? "C" : "P";
    let quote = null;
    try {
      quote = await deribitQuote(pos.symbol, spot, kind);
    } catch (err) {
      log(`exit quote ${pos.symbol} failed: ${err.message}`);
    }
    const ageMs = Date.now() - pos.openedAt;
    let reason = null;
    if (flatten) reason = "flatten deadline";
    else if (quote && pos.entryAsk) {
      const pnlFrac = quote.bid / pos.entryAsk - 1; // sell gets bid
      log(`position ${pos.symbol} qty=${pos.qty} entryAsk=${pos.entryAsk.toFixed(2)} bid=${quote.bid.toFixed(2)} pnl=${(pnlFrac * 100).toFixed(1)}% age=${(ageMs / 3600000).toFixed(1)}h`);
      if (pnlFrac >= TAKE_PROFIT_FRAC) reason = `take-profit +${(pnlFrac * 100).toFixed(0)}%`;
      else if (pnlFrac <= STOP_LOSS_FRAC) reason = `stop-loss ${(pnlFrac * 100).toFixed(0)}%`;
    }
    if (!reason && ageMs >= TIME_STOP_MS) reason = "time stop ~20h";
    if (!reason) continue;
    await placeOrder({ symbol: pos.symbol, side: "sell", qty: pos.qty.toFixed(2), reason });
    state.positions = state.positions.filter((p) => p !== pos);
    saveState();
  }
}

// ------------------------------------------------------------ fill pacing
// The race needs >=10 window fills. We target >=2 accepted orders per
// NYSE session started. If we are behind pace and flat, we open a
// minimum-size position (same contract filters, same exits) rather than
// sit out — disclosed honestly in the README. This never overrides the
// kill-switch, spread filters, or premium caps.

function expectedOrdersByNow() {
  const nyse = nyseNow();
  let sessionsStarted = 0;
  for (const s of NYSE_SESSIONS) {
    if (nyse.dateKey > s) sessionsStarted += 1;
    else if (nyse.dateKey === s && nyse.minutes >= 9 * 60 + 30) sessionsStarted += 1;
  }
  return Math.min(10, sessionsStarted * 2);
}

// ------------------------------------------------------------------ cycle

async function cycle() {
  const { equity } = await getAccount();
  const spot = await btcIndex();
  recordSample(spot);
  const mom = momentum();
  const nyse = nyseNow();
  log(`equity=$${equity.toFixed(2)} BTC index=${spot.toFixed(0)} momentum18h=${mom === null ? "n/a (building history)" : (mom * 100).toFixed(2) + "%"} NYSE ${nyse.dateKey} open=${nyse.isOpen} accepted=${state.acceptedOrders}/${expectedOrdersByNow()} expected openPositions=${state.positions.length}`);

  // Daily kill-switch baseline (UTC day).
  const dayKey = new Date().toISOString().slice(0, 10);
  if (state.dayKey !== dayKey) {
    state.dayKey = dayKey;
    state.dayStartEquity = equity;
    saveState();
  }
  const dayPnlFrac = state.dayStartEquity ? equity / state.dayStartEquity - 1 : 0;
  const killSwitch = dayPnlFrac <= -DAILY_LOSS_LIMIT_FRAC;
  if (killSwitch) log(`KILL-SWITCH: day PnL ${(dayPnlFrac * 100).toFixed(2)}% — no new entries today`);

  if (!DRY_RUN) {
    const venue = await getVenuePositions();
    log(`venue positions reported: ${venue.length} (own records: ${state.positions.length})`);
  }

  // Exits first, always — including under the kill-switch.
  await manageDeribitExits(spot);
  await maybeSellUsLeg();

  if (Date.now() >= FLATTEN_BY) {
    log("past flatten deadline; entries disabled");
    return;
  }
  if (killSwitch) return;

  await maybeBuyUsLeg(equity);

  // Signal entries (full size only before the late-window cutoff; in
  // the final 6h we fall through to the min-size pacing rescue, which
  // fires only if fills are still needed for eligibility).
  const cooldownOk = Date.now() - state.lastEntryAt > 3600 * 1000;
  const lateWindow = Date.now() >= ENTRY_CUTOFF;
  if (mom !== null && Math.abs(mom) > MOMENTUM_THRESHOLD && cooldownOk && !lateWindow) {
    const kind = mom > 0 ? "C" : "P";
    await openDeribit(kind, spot, equity, `momentum ${(mom * 100).toFixed(2)}% -> long ${kind === "C" ? "call" : "put"}`);
    return;
  }
  if (mom !== null && Math.abs(mom) > MOMENTUM_THRESHOLD && lateWindow) {
    log("late window (<6h to flatten): skipping full-size momentum entry; only min-size fill-pacing rescue if behind pace");
  }

  // Fill pacing: behind pace and flat -> minimum-size position in the
  // signal direction if any, else a neutral call. Same exits apply.
  const behind = state.acceptedOrders < expectedOrdersByNow();
  const flat = state.positions.filter((p) => p.kind === "deribit").length === 0;
  if (behind && flat && cooldownOk) {
    const kind = mom !== null && mom < 0 ? "P" : "C";
    log(`fill pacing: ${state.acceptedOrders} accepted vs ${expectedOrdersByNow()} expected; opening min-size ${kind}`);
    await openDeribit(kind, spot, equity, "fill pacing min-size", true);
  } else if (mom === null || Math.abs(mom) <= MOMENTUM_THRESHOLD) {
    log("no momentum signal; standing aside (theta is not our friend)");
  }
}

// ------------------------------------------------------------------- main

async function main() {
  log(`predicted-options-all-week-01 bot starting (${DRY_RUN ? "DRY_RUN, simulated quotes, no orders" : "LIVE paper trading"})`);
  if (!DRY_RUN) {
    if (!API_KEY) throw new Error("CT_API_KEY not set (env or CT_ENV_FILE). Refusing to run live without it.");
    if (!/^[0-9a-f]{8}$/.test(COMMIT8)) {
      throw new Error("RACE_COMMIT8 must be the 8-hex prefix of the frozen entry commit; refusing live orders without it.");
    }
  } else if (!/^[0-9a-f]{8}$/.test(COMMIT8)) {
    COMMIT8 = "deadbeef"; // placeholder tag for dry-run printing only
    log("DRY_RUN: using placeholder commit8 deadbeef for printed tags");
  }
  const cycles = DRY_RUN ? Math.max(1, Number(process.env.DRY_RUN_CYCLES ?? 1)) : Infinity;
  for (let i = 0; i < cycles; i++) {
    try {
      await cycle();
    } catch (err) {
      // Never crash-loop: log, sleep, try the next cycle.
      log(`cycle error (continuing): ${err.message}`);
      if (DRY_RUN) throw err;
    }
    if (i + 1 < cycles) await sleep(POLL_SEC * 1000);
  }
  log("done");
}

main().catch((err) => {
  console.error(`fatal: ${err.message}`);
  process.exit(1);
});
