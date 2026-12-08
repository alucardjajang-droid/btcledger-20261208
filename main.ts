// BTC Ledger bot — EMA 8/24 trend-following with a Kaufman efficiency gate.
//
// One line in per 15-minute candle (ETH, SOL, RAY, quoted in pBTC), exactly one
// JSON decision out per line: {"action":"hold"} | {"action":"buy","pct":N} |
// {"action":"sell","pct":N}. The bot stays in BTC by default and only enters a
// confirmed, efficient uptrend; every exit is guarded by a hard stop, a trailing
// stop, a trend-reversal exit and a portfolio drawdown guard. Zero dependencies,
// erasable TypeScript, Node 22+.
//
// Ledger mirror (exact integers, pBTC = 10^-12 BTC): a buy of N% spends
// floor(E*N/100) of total holdings E and fills at the next candle's open with a
// 0.3% fee; a sell fills the same way. Total holdings E = BTC balance +
// positions valued at their latest close. Score = final BTC x (1 - worst
// drawdown); at least one filled trade is required, so a minimal forced trade
// fires at step 282 if none has filled yet.

import * as readline from 'node:readline';

const STEP_MS = 900_000; // 15 minutes
const START_BTC = 1_000_000_000_000n; // 1 BTC in pBTC
const SCALE = 1_000_000_000_000n; // 10^12, pBTC per whole unit
const FEE_NUM = 9_970n; // 0.3% fee: keep 9970/10000 of the traded value
const FEE_DEN = 10_000n;

const HOLD = { action: 'hold' } as const;

// --- Strategy constants: auditable risk limits, nothing fitted to a window. ---
const WARMUP_BARS = 16; // candles needed before any entry
const EMA_FAST_ALPHA = 2 / 9; // EMA span 8 (2h)
const EMA_SLOW_ALPHA = 2 / 25; // EMA span 24 (6h)
const TREND_GAP = 0.003; // fast EMA must clear slow EMA by +0.30%
const RET12_MIN = 0.012; // 12-bar (3h) return must clear 1.2% ...
const MOM_VOL_MULT = 2.5; // ... or 2.5x the 16-bar volatility
const RET4_MIN = 0.0025; // 1-hour return must clear +0.25%
const ER_MIN = 0.4; // 12-bar Kaufman efficiency ratio gate
const SPIKE_MAX = 0.03; // skip single-candle jumps over 3%
const BEAR_CLOSE = 0.997; // skip bearish closes (close < 0.997 x open)
const BASE_PCT = 30; // buy size, % of total holdings
const CALM_PCT = 20; // throttled size when volatile or drawn down
const VOL_THROTTLE = 0.005; // 16-bar vol above this -> 20%
const DD_THROTTLE = 0.008; // portfolio drawdown above this -> 20%
const HARD_STOP = 0.015; // exit 100% at -1.5% below fill open
const TRAIL_ARM = 0.01; // trailing stop arms at +1.0% from fill open
const TRAIL_MULT = 2.2; // trailing distance = 2.2x vol16 ...
const TRAIL_MIN = 0.009; // ... clamped to [0.9%, 1.5%]
const TRAIL_MAX = 0.015;
const REVERSAL_MIN_BARS = 4; // trend-reversal exit needs 4 bars held
const REVERSAL_EMA = 0.999; // fast EMA below 0.999x slow EMA ...
const REVERSAL_RET4 = -0.003; // ... with 1h return under -0.3%
const DD_BLOCK = 0.02; // block new entries at 2.0% portfolio drawdown
const DD_CLOSE = 0.028; // close losing positions at 2.8% drawdown
const FORCED_STEP = 282; // minimal trade if none filled by step 282
const FORCED_PCT = 20;

interface Pending {
  side: 'buy' | 'sell';
  t: number;
  spend: bigint; // buy: pBTC committed (0n for sells)
  qty: bigint; // sell: units to sell (0n for buys)
  forced: boolean; // opened by the minimum-trade guardrail
}

interface Position {
  qty: bigint; // in 10^-12 units
  fillOpen: bigint; // pBTC per unit at fill
  highClose: number; // highest close since entry (pBTC, as a number)
  barsHeld: number;
  forced: boolean; // opened by the minimum-trade guardrail
}

interface AssetState {
  closes: number[]; // close prices, pBTC per unit, as numbers (ratios only)
  emaFast: number;
  emaSlow: number;
  seeded: boolean;
  lastClose: bigint;
  position: Position | null;
  pending: Pending | null;
}

const assets = new Map<string, AssetState>();

let btcBalance: bigint = START_BTC;
let pendingBuySpend = 0n; // pBTC committed by buys still waiting to fill
let filledTrades = 0;
let stepIndex = -1; // 0-based index of the current 15-minute step
let lastStepT = -1;
let peakE: bigint = START_BTC;
let forcedDone = false;

/** floor(qty * price / 10^12): the BTC value of a quantity at a price. */
function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price) / SCALE;
}

/** Total holdings E: BTC balance + every position at its latest close. */
function totalHoldings(): bigint {
  let e = btcBalance;
  for (const a of assets.values()) {
    if (a.position !== null) e += valueOf(a.position.qty, a.lastClose);
  }
  return e;
}

/** Portfolio drawdown against the running peak of total holdings. */
function drawdown(e: bigint): number {
  if (e >= peakE) peakE = e;
  return Number(peakE - e) / Number(peakE);
}

/** Population std of log returns over the last 16 closes (15 returns). */
function vol16(closes: number[]): number {
  const n = Math.min(closes.length - 1, 15);
  if (n < 2) return 0;
  const rets: number[] = [];
  for (let i = closes.length - n; i < closes.length; i++) {
    rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) * (r - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

/** 12-bar Kaufman efficiency ratio: |net move| / sum of |single-bar moves|. */
function efficiency12(closes: number[]): number {
  const last = closes.length - 1;
  const net = Math.abs(closes[last] - closes[last - 12]);
  let path = 0;
  for (let i = last - 11; i <= last; i++) path += Math.abs(closes[i] - closes[i - 1]);
  return path === 0 ? 0 : net / path;
}

/**
 * Entry size in percent of total holdings, or 0 when no entry is allowed.
 * Every gate must pass: warmup, EMA alignment, fee-hurdle momentum, Kaufman
 * efficiency, anti-spike, drawdown block and the BTC-availability check.
 */
function entryPct(a: AssetState, openNum: number, closeNum: number, e: bigint, dd: number): number {
  const c = a.closes;
  if (c.length < WARMUP_BARS) return 0;
  if (a.emaFast <= a.emaSlow * (1 + TREND_GAP)) return 0;
  const last = c.length - 1;
  const ret12 = c[last] / c[last - 12] - 1;
  const ret4 = c[last] / c[last - 4] - 1;
  const vol = vol16(c);
  if (ret12 < Math.max(RET12_MIN, MOM_VOL_MULT * vol)) return 0;
  if (ret4 < RET4_MIN) return 0;
  if (efficiency12(c) < ER_MIN) return 0;
  const ret1 = c[last] / c[last - 1] - 1;
  if (Math.abs(ret1) > SPIKE_MAX) return 0;
  if (closeNum < openNum * BEAR_CLOSE) return 0;
  if (dd >= DD_BLOCK) return 0;
  const pct = vol > VOL_THROTTLE || dd > DD_THROTTLE ? CALM_PCT : BASE_PCT;
  // Never decide a buy the replay would reject: spend must fit the BTC balance
  // less the buys still waiting to fill, with a 2% safety buffer.
  const spend = (e * BigInt(pct)) / 100n;
  const available = ((btcBalance - pendingBuySpend) * 98n) / 100n;
  if (spend > available) return 0;
  return pct;
}

/** Exit reason for a held position, or null to keep holding. */
function exitReason(a: AssetState, closeNum: number, e: bigint, dd: number): string | null {
  const p = a.position;
  if (p === null) return null;
  // The minimum-trade guardrail closes its position on the following step.
  if (p.forced) return 'forced-close';
  const fillOpenNum = Number(p.fillOpen);
  if (closeNum < fillOpenNum * (1 - HARD_STOP)) return 'hard-stop';
  if (p.highClose >= fillOpenNum * (1 + TRAIL_ARM)) {
    const vol = vol16(a.closes);
    const trail = Math.min(TRAIL_MAX, Math.max(TRAIL_MIN, TRAIL_MULT * vol));
    if (closeNum < p.highClose * (1 - trail)) return 'trailing-stop';
  }
  const c = a.closes;
  const last = c.length - 1;
  const ret4 = c[last] / c[last - 4] - 1;
  if (p.barsHeld >= REVERSAL_MIN_BARS && a.emaFast < a.emaSlow * REVERSAL_EMA && ret4 < REVERSAL_RET4) {
    return 'trend-reversal';
  }
  if (dd >= DD_CLOSE && closeNum < fillOpenNum) return 'drawdown-guard';
  return null;
}

/**
 * The decision for one candle line. Settles the pending order first (it filled
 * at this candle's open when this is the very next step), updates the
 * indicators, then decides an exit, an entry, or a hold.
 */
function decide(line: string): object {
  let parsed: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    parsed = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (parsed === null || typeof parsed !== 'object') return HOLD;
  const { asset, t, open, close } = parsed;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tNum = t as number;
  const openBig = BigInt(open);
  const closeBig = BigInt(close);
  const openNum = Number(openBig);
  const closeNum = Number(closeBig);

  // A zero or negative price would poison every ratio below (division by
  // zero, NaN EMAs); answer hold and keep it out of the history. The replay
  // never sends one — this is only a seatbelt.
  if (closeNum <= 0 || openNum <= 0) return HOLD;

  let a = assets.get(asset);
  if (a === undefined) {
    a = { closes: [], emaFast: 0, emaSlow: 0, seeded: false, lastClose: 0n, position: null, pending: null };
    assets.set(asset, a);
  }

  // A new 15-minute step begins when the close time changes.
  if (tNum !== lastStepT) {
    stepIndex += 1;
    lastStepT = tNum;
  }

  // Settle the order decided on this asset's previous line: it filled at this
  // candle's open only when this is the very next step; otherwise it was
  // rejected (no candle at the next step) and nothing changed.
  if (a.pending !== null) {
    const pending = a.pending;
    a.pending = null;
    if (tNum === pending.t + STEP_MS) {
      if (pending.side === 'buy') {
        pendingBuySpend -= pending.spend;
        const net = (pending.spend * FEE_NUM) / FEE_DEN;
        const qty = (net * SCALE) / openBig;
        if (qty > 0n) {
          btcBalance -= pending.spend;
          a.position = { qty, fillOpen: openBig, highClose: closeNum, barsHeld: 0, forced: pending.forced };
          filledTrades += 1;
        }
        // A buy whose quantity floors to 0 is rejected at the fill: no BTC moves.
      } else {
        const proceeds = (valueOf(pending.qty, openBig) * FEE_NUM) / FEE_DEN;
        btcBalance += proceeds;
        if (a.position !== null) {
          a.position.qty -= pending.qty;
          if (a.position.qty <= 0n) a.position = null;
        }
        filledTrades += 1;
      }
    } else if (pending.side === 'buy') {
      pendingBuySpend -= pending.spend;
    }
  }

  // Update history and indicators with this candle's close. Every window the
  // strategy reads needs at most 17 closes, so the history is trimmed to the
  // last 32 to bound memory without changing any signal (the EMAs live in
  // their own state, not in this array).
  a.closes.push(closeNum);
  if (a.closes.length > 32) a.closes.splice(0, a.closes.length - 32);
  a.lastClose = closeBig;
  if (!a.seeded) {
    a.emaFast = closeNum;
    a.emaSlow = closeNum;
    a.seeded = true;
  } else {
    a.emaFast = EMA_FAST_ALPHA * closeNum + (1 - EMA_FAST_ALPHA) * a.emaFast;
    a.emaSlow = EMA_SLOW_ALPHA * closeNum + (1 - EMA_SLOW_ALPHA) * a.emaSlow;
  }
  if (a.position !== null) {
    a.position.barsHeld += 1;
    if (closeNum > a.position.highClose) a.position.highClose = closeNum;
  }

  const e = totalHoldings();
  const dd = drawdown(e);

  // Exit a held position first.
  if (a.position !== null) {
    if (exitReason(a, closeNum, e, dd) !== null) {
      const qty = a.position.qty;
      a.pending = { side: 'sell', t: tNum, spend: 0n, qty, forced: false };
      return { action: 'sell', pct: 100 };
    }
    return HOLD;
  }

  // Never stack orders: one pending order per asset at a time.
  if (a.pending !== null) return HOLD;

  // Minimum-trade guardrail: one minimal buy at step 282 when nothing filled.
  if (stepIndex === FORCED_STEP && filledTrades === 0 && !forcedDone) {
    const spend = (e * BigInt(FORCED_PCT)) / 100n;
    const available = ((btcBalance - pendingBuySpend) * 98n) / 100n;
    if (spend <= available) {
      forcedDone = true;
      pendingBuySpend += spend;
      a.pending = { side: 'buy', t: tNum, spend, qty: 0n, forced: true };
      return { action: 'buy', pct: FORCED_PCT };
    }
  }

  // Gated entry.
  const pct = entryPct(a, openNum, closeNum, e, dd);
  if (pct > 0) {
    const spend = (e * BigInt(pct)) / 100n;
    pendingBuySpend += spend;
    a.pending = { side: 'buy', t: tNum, spend, qty: 0n, forced: false };
    return { action: 'buy', pct };
  }
  return HOLD;
}

// Read lines until end of input, answering each before the next is read.
const rl = readline.createInterface({ input: process.stdin, terminal: false });
for await (const line of rl) {
  // Wait for the pipe to take the answer before reading on: one line out per
  // line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
