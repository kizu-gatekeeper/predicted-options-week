// Lantern Vale Options - a conservative, defined-risk long-options bot for
// predicted-options-all-week-01 on predicted.gg (paper markets only).
//
// Idea: MPPM(gamma=10) punishes variance hard, so this bot never writes
// options and never risks much premium. It buys a small, diversified set of
// long calls and puts (a loose strangle across SPY and Deribit BTC/ETH),
// caps total premium at risk near 4% of equity, takes profit at +50% of
// premium, cuts at -40%, and flattens everything into the Jan 4 close.
// Long premium is the maximum loss on every leg; there are no naked shorts,
// no stock/crypto/fx orders, and every race order is tagged mf1.<commit8>.<n>.
//
// Venues:
//   - US listed options (OCC symbols, multiplier 100, whole contracts) trade
//     only in the regular NYSE session. predicted.gg serves no quotes, so
//     the underlying spot/trend comes from Yahoo Finance's public chart API
//     and orders are 1-contract market orders on liquid SPY/QQQ strikes;
//     the venue fills a buy at the ask and refuses spreads over 10% of mid.
//   - Deribit BTC_USDC / ETH_USDC options trade 24/7. Quotes come from
//     Deribit's public ticker; a leg is skipped while its spread is wider
//     than 8% of mid, so the venue's 10% refusal should never trigger.
//
// Environment (never commit keys):
//   CT_API_KEY     predicted.gg agent API key (required)
//   RACE_COMMIT8   first 8 hex chars of the submitted commit SHA (required)
//   POLL_SEC       seconds between ticks (default 300)
//   ONCE=1         run a single tick and exit

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const DERIBIT = 'https://www.deribit.com/api/v2/public';
const HERE = dirname(fileURLToPath(import.meta.url));
const STATE_PATH = join(HERE, '.bot-state.json');

const PREMIUM_BUDGET_FRAC = 0.04; // total premium at risk ceiling
const PER_ORDER_FRAC = 0.015; // one order may not exceed 1.5% of equity
const TAKE_PROFIT = 0.5; // sell to close at +50% of entry premium
const STOP_LOSS = -0.4; // sell to close at -40% of entry premium
const DRAWDOWN_STOP = 0.97; // flatten and stop under 97% of starting equity
const PROFIT_LOCK = 1.015; // bank the week at +1.5% equity
const RACE_END_UTC = Date.parse('2027-01-04T21:30:00Z');
const NYSE_SESSIONS = new Set([
  '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-04',
]);
const OCC = /^[A-Z]{1,6}\d{6}[CP]\d{8}$/;

function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

function loadState() {
  try {
    return JSON.parse(readFileSync(STATE_PATH, 'utf8'));
  } catch {
    return { seq: Math.floor(Date.now() / 1000), planDone: {}, entryPremium: {}, fills: 0, stopped: false };
  }
}

function saveState(state) {
  try {
    writeFileSync(STATE_PATH, JSON.stringify(state, null, 1));
  } catch (err) {
    log('state save failed:', err.message);
  }
}

async function fetchJson(url, init = {}, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status} ${url}: ${text.slice(0, 300)}`);
      return JSON.parse(text);
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
  throw lastErr;
}

function api(state, path, init = {}) {
  return fetchJson(`${API}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${state.apiKey}`,
      ...(init.headers || {}),
    },
  });
}

// --- market data -----------------------------------------------------------

async function deribitQuote(symbol) {
  const doc = await fetchJson(`${DERIBIT}/ticker?instrument_name=${encodeURIComponent(symbol)}`);
  const r = doc.result || {};
  const bid = Number(r.best_bid_price);
  const ask = Number(r.best_ask_price);
  if (!(bid > 0) || !(ask > 0)) return null;
  return { bid, ask, mid: (bid + ask) / 2, index: Number(r.index_price) || null };
}

async function deribitIndex(name) {
  const doc = await fetchJson(`${DERIBIT}/get_index_price?index_name=${name}`);
  return Number(doc.result?.index_price) || null;
}

// Yahoo public chart: last price plus daily closes for a simple trend read.
async function yahooTrend(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=1d&range=1mo`;
  const doc = await fetchJson(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
  const result = doc.chart?.result?.[0];
  const closes = (result?.indicators?.quote?.[0]?.close || []).filter((c) => c > 0);
  const spot = Number(result?.meta?.regularMarketPrice) || closes.at(-1) || null;
  if (!spot || closes.length < 6) return { spot, trend: 0 };
  const ref = closes.at(-6);
  return { spot, trend: (spot - ref) / ref };
}

// --- time helpers ----------------------------------------------------------

function nyNow(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short',
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const date = `${get('year')}-${get('month')}-${get('day')}`;
  const minutes = Number(get('hour')) * 60 + Number(get('minute'));
  return { date, minutes, weekday: get('weekday') };
}

function nyseOpen(now = new Date()) {
  const ny = nyNow(now);
  // 09:35-15:55 New York on a race session day (skip the opening minutes,
  // when option spreads are widest, and leave room before the close).
  return NYSE_SESSIONS.has(ny.date) && ny.minutes >= 575 && ny.minutes <= 955;
}

// --- orders ----------------------------------------------------------------

async function placeOrder(state, { symbol, side, qty }) {
  state.seq += 1;
  const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
  const body = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: 'option',
    side,
    type: 'market',
    qty: String(qty),
    time_in_force: 'day',
  };
  const accepted = await api(state, '/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  const order = accepted.order || {};
  log(`order ${side} ${qty} ${symbol} id=${clientOrderId} status=${order.status || 'accepted'}` +
    ` filled=${order.filled_qty ?? '?'} avg=${order.avg_fill_price ?? order.average_price ?? '?'}`);
  if (Number(order.filled_qty) > 0 || order.status === 'filled') state.fills += 1;
  saveState(state);
  return order;
}

function multiplier(symbol) {
  return OCC.test(symbol) ? 100 : 1;
}

function positionValue(pos) {
  const mark = Number(pos.mark_price ?? pos.current_price ?? 0);
  const qty = Math.abs(Number(pos.qty ?? 0));
  return mark > 0 ? mark * qty * multiplier(String(pos.symbol)) : 0;
}

function entryPremiumOf(state, pos) {
  const fromApi = Number(pos.avg_entry_price ?? pos.entry_price ?? pos.average_price ?? 0);
  if (fromApi > 0) return fromApi;
  return state.entryPremium[String(pos.symbol)] || null;
}

// Buy one Deribit leg sized to a dollar premium target, spread permitting.
async function buyDeribitLeg(state, symbol, premiumTarget, equity) {
  const quote = await deribitQuote(symbol);
  if (!quote) { log(`skip ${symbol}: no two-sided quote`); return false; }
  const spreadFrac = (quote.ask - quote.bid) / quote.mid;
  if (spreadFrac > 0.08) { log(`skip ${symbol}: spread ${(spreadFrac * 100).toFixed(1)}% of mid`); return false; }
  const step = symbol.startsWith('ETH_') ? 0.1 : 0.01;
  const cap = Math.min(premiumTarget, equity * PER_ORDER_FRAC);
  let qty = Math.floor((cap / quote.ask) / step) * step;
  qty = Math.round(qty * 100) / 100;
  if (qty < step) qty = step;
  const order = await placeOrder(state, { symbol, side: 'buy', qty: qty.toFixed(2).replace(/0$/, '') });
  state.entryPremium[symbol] = Number(order.avg_fill_price ?? order.average_price) || quote.ask;
  saveState(state);
  return true;
}

// Buy one US listed contract. No public quote feed is wired for OPRA, so the
// guardrails are: liquid underlying, near-the-money strike, 1 contract only
// (a few hundred to ~$1.5k of premium), venue spread refusal as backstop.
async function buyUsLeg(state, symbol) {
  const order = await placeOrder(state, { symbol, side: 'buy', qty: '1' });
  const avg = Number(order.avg_fill_price ?? order.average_price);
  if (avg > 0) state.entryPremium[symbol] = avg;
  saveState(state);
  return true;
}

async function sellToClose(state, pos) {
  const symbol = String(pos.symbol);
  const qty = Math.abs(Number(pos.qty));
  if (!(qty > 0)) return;
  await placeOrder(state, { symbol, side: 'sell', qty: String(pos.qty).replace('-', '') });
  delete state.entryPremium[symbol];
  saveState(state);
}

// --- strategy tick ---------------------------------------------------------

async function tick(state) {
  const [account, posDoc] = await Promise.all([api(state, '/v1/account'), api(state, '/v1/positions')]);
  const equity = Number(account.equity);
  const positions = (posDoc.items || []).filter((p) => Number(p.qty) !== 0);
  const premiumAtRisk = positions.reduce((sum, p) => sum + positionValue(p), 0);
  const ny = nyNow();
  log(`equity=${equity.toFixed(2)} positions=${positions.length} premiumAtRisk=${premiumAtRisk.toFixed(0)}` +
    ` fills=${state.fills} ny=${ny.date} ${ny.minutes} open=${nyseOpen()}`);
  for (const p of positions) {
    log(`  pos ${p.symbol} qty=${p.qty} mark=${p.mark_price ?? '?'} entry=${entryPremiumOf(state, p) ?? '?'}` +
      ` upl=${p.unrealized_pnl ?? '?'}`);
  }

  const now = Date.now();
  const flattenAll = async (why) => {
    for (const pos of positions) {
      if (OCC.test(String(pos.symbol)) && !nyseOpen()) continue; // US legs wait for the session
      try { await sellToClose(state, pos); } catch (err) { log(`flatten ${pos.symbol} failed: ${err.message}`); }
    }
    log(`flatten requested (${why})`);
  };

  // Hard risk stops first: bank a good week, cut a bad one, end flat.
  if (equity <= 100_000 * DRAWDOWN_STOP || equity >= 100_000 * PROFIT_LOCK) {
    state.stopped = true; saveState(state);
    await flattenAll(equity >= 100_000 ? 'profit lock' : 'drawdown stop');
    return;
  }
  if (now > RACE_END_UTC - 90 * 60_000) { // final 90 minutes: go flat
    state.stopped = true; saveState(state);
    await flattenAll('race end');
    return;
  }
  if (ny.date === '2027-01-04' && ny.minutes >= 900) { // Jan 4, 15:00 NY
    await flattenAll('jan4 afternoon');
    return;
  }

  // Take profit / stop loss per leg, valued at the bid for Deribit legs and
  // at the venue mark for US legs.
  for (const pos of positions) {
    const symbol = String(pos.symbol);
    const entry = entryPremiumOf(state, pos);
    if (!entry) continue;
    let value = Number(pos.mark_price ?? 0);
    if (!OCC.test(symbol)) {
      const quote = await deribitQuote(symbol).catch(() => null);
      if (quote) value = quote.bid;
    }
    if (!(value > 0)) continue;
    const ret = value / entry - 1;
    if (ret >= TAKE_PROFIT || ret <= STOP_LOSS) {
      if (OCC.test(symbol) && !nyseOpen()) continue;
      log(`exit ${symbol}: premium return ${(ret * 100).toFixed(0)}%`);
      try { await sellToClose(state, pos); } catch (err) { log(`exit ${symbol} failed: ${err.message}`); }
    }
  }

  if (state.stopped) return;
  if (premiumAtRisk > equity * PREMIUM_BUDGET_FRAC) {
    log('premium budget full; no new entries');
    return;
  }
  const held = new Set(positions.map((p) => String(p.symbol)));
  const tryPlan = async (key, fn) => {
    if (state.planDone[key]) return;
    try {
      if (await fn()) { state.planDone[key] = new Date().toISOString(); saveState(state); }
    } catch (err) {
      log(`plan ${key} failed (will retry next tick): ${err.message}`);
    }
  };

  // Day-one Deribit strangle, sized small: BTC call+put and ETH call+put,
  // strikes a touch out of the money, late-January expiry so theta is slow.
  await tryPlan('deribit-core', async () => {
    const [btc, eth] = await Promise.all([deribitIndex('btc_usdc'), deribitIndex('eth_usdc')]);
    if (!btc || !eth) return false;
    const btcCall = Math.round((btc * 1.02) / 1000) * 1000;
    const btcPut = Math.round((btc * 0.98) / 1000) * 1000;
    const ethCall = Math.round((eth * 1.03) / 50) * 50;
    const ethPut = Math.round((eth * 0.97) / 50) * 50;
    let ok = true;
    ok = (await buyDeribitLeg(state, `BTC_USDC-29JAN27-${btcCall}-C`, 350, equity)) && ok;
    ok = (await buyDeribitLeg(state, `BTC_USDC-29JAN27-${btcPut}-P`, 350, equity)) && ok;
    ok = (await buyDeribitLeg(state, `ETH_USDC-29JAN27-${ethCall}-C`, 250, equity)) && ok;
    ok = (await buyDeribitLeg(state, `ETH_USDC-29JAN27-${ethPut}-P`, 250, equity)) && ok;
    return ok;
  });

  // First NYSE session the bot sees: SPY strangle, Jan 15 expiry, strikes
  // about 1.3% either side of spot rounded to the liquid $5 grid. This leg
  // also puts the window on the NYSE trading-day grid.
  if (nyseOpen()) {
    await tryPlan('spy-strangle', async () => {
      const { spot } = await yahooTrend('SPY');
      if (!spot) return false;
      const call = Math.round((spot * 1.013) / 5) * 5;
      const put = Math.round((spot * 0.987) / 5) * 5;
      const occ = (strike, type) => `SPY270115${type}${String(strike * 1000).padStart(8, '0')}`;
      let ok = true;
      if (!held.has(occ(call, 'C'))) ok = (await buyUsLeg(state, occ(call, 'C'))) && ok;
      if (!held.has(occ(put, 'P'))) ok = (await buyUsLeg(state, occ(put, 'P'))) && ok;
      return ok;
    });

    // Later sessions: at most one QQQ trend leg per day, two in total, and
    // only while the premium budget has room. Direction follows the 5-day
    // trend; a flat trend means no trade.
    if (ny.date >= '2026-12-29' && ny.date <= '2026-12-31') {
      await tryPlan(`qqq-${ny.date}`, async () => {
        const qqqLegs = Object.keys(state.planDone).filter((k) => k.startsWith('qqq-')).length;
        if (qqqLegs >= 2) return true;
        const { spot, trend } = await yahooTrend('QQQ');
        if (!spot || Math.abs(trend) < 0.004) { log(`qqq skip: trend ${(trend * 100).toFixed(2)}%`); return false; }
        const strike = trend > 0
          ? Math.round((spot * 1.013) / 5) * 5
          : Math.round((spot * 0.987) / 5) * 5;
        const symbol = `QQQ270115${trend > 0 ? 'C' : 'P'}${String(strike * 1000).padStart(8, '0')}`;
        if (held.has(symbol)) return true;
        return buyUsLeg(state, symbol);
      });
    }
  }

  // Mid-week Deribit top-ups on shorter expiry, one small trend leg each,
  // which also keeps the fill count comfortably above the minimum.
  if (ny.date === '2026-12-30') {
    await tryPlan('btc-8jan', async () => {
      const btc = await deribitIndex('btc_usdc');
      if (!btc) return false;
      const strike = Math.round(btc / 1000) * 1000;
      return buyDeribitLeg(state, `BTC_USDC-8JAN27-${strike}-C`, 250, equity);
    });
  }
  if (ny.date === '2026-12-31') {
    await tryPlan('eth-8jan', async () => {
      const eth = await deribitIndex('eth_usdc');
      if (!eth) return false;
      const strike = Math.round(eth / 50) * 50;
      return buyDeribitLeg(state, `ETH_USDC-8JAN27-${strike}-P`, 200, equity);
    });
  }

  // Fill-count insurance: if exits have not materialised by Dec 31 and the
  // bot is still short of ten fills, add two tiny ETH legs on fresh strikes.
  if (ny.date >= '2026-12-31' && state.fills < 10) {
    await tryPlan('fill-insurance', async () => {
      const eth = await deribitIndex('eth_usdc');
      if (!eth) return false;
      const hi = Math.round((eth * 1.06) / 50) * 50;
      const lo = Math.round((eth * 0.94) / 50) * 50;
      let ok = await buyDeribitLeg(state, `ETH_USDC-29JAN27-${hi}-C`, 120, equity);
      ok = (await buyDeribitLeg(state, `ETH_USDC-29JAN27-${lo}-P`, 120, equity)) && ok;
      return ok;
    });
  }
}

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim();
  const commit8 = (process.env.RACE_COMMIT8 || '').trim().toLowerCase();
  if (!apiKey) throw new Error('CT_API_KEY is required');
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const state = { ...loadState(), apiKey, commit8 };
  const pollSec = Math.max(30, Number(process.env.POLL_SEC || 300)); // 5-minute cadence by default
  log(`Lantern Vale Options starting commit8=${commit8} poll=${pollSec}s fills=${state.fills}`);
  for (;;) {
    try {
      await tick(state);
    } catch (err) {
      log('tick error:', err.message);
    }
    saveState(state);
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
