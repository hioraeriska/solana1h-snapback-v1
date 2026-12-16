// Schedule: entries close 2026-12-17T00:00:00Z; the final window is the
// 72 hourly bars 2026-12-17T00:00:00Z to 2026-12-20T00:00:00Z, graded on
// net PnL with guardrails of at least 8 trades, max drawdown 25%, and a
// prize only above the buy-and-hold baseline. The dev window is 136 bars.
// Snapback Ladder: two-tier dip rotation, cash when cold, flat after the
// bounce. Decisions use closed bars only; fills land at the next bar open.
import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const FINAL_FIRST_CLOSE_MS = Date.UTC(2026, 11, 17, 1, 0, 0);
const DEEP_24H = -0.05;        // tier A: 24h washout
const DEEP_DD48 = -0.09;       // tier A alt: 48h drawdown with a 6h flush
const SNAP_6H = -0.032;        // tier B: 6h flush inside a 24h dip
const WEIGHT_A = 0.24;
const WEIGHT_B = 0.17;
const WEIGHT_FLOOR = 0.12;
const TP_A = 0.034;
const TP_B = 0.026;
const TP_FLOOR = 0.012;
const STOP = -0.05;
const TRAIL_ARM = 0.02;
const TRAIL_PULLBACK = -0.022;
const MAX_SLOTS = 6;
const MAX_GROSS = 0.96;
const COOLDOWN_BARS = 3;
const SLIPPAGE_BPS = 800;

type Tier = 'A' | 'B' | 'F';
interface Held { tier: Tier; entrySeq: number; peak: number }

const closes = new Map<string, number[]>();
const held = new Map<string, Held>();
const pendingTier = new Map<string, Tier>();
const cooldownUntil = new Map<string, number>();
let fills = 0;
let peakEquity = 0;

function priceOf(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const info = state.symbols.get(symbol);
  if (!bar || !info) return null;
  return Number(BigInt(bar.c)) / 10 ** info.price_scale;
}

// Return over the last h bars, using whatever history exists on a cold
// start (the final window opens with no warm-up bars).
function ret(symbol: string, h: number, minBars: number): number | null {
  const hist = closes.get(symbol);
  if (!hist || hist.length < 2) return null;
  const lb = Math.min(h, hist.length - 1);
  if (lb < minBars) return null;
  return hist[hist.length - 1] / hist[hist.length - 1 - lb] - 1;
}

function vol24(symbol: string): number {
  const hist = (closes.get(symbol) ?? []).slice(-25);
  if (hist.length < 5) return 0.01;
  const rs: number[] = [];
  for (let j = 1; j < hist.length; j++) rs.push(Math.log(hist[j] / hist[j - 1]));
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const sd = Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length);
  return Math.max(sd, 0.002);
}

function rsi14(symbol: string): number {
  const hist = (closes.get(symbol) ?? []).slice(-15);
  if (hist.length < 5) return 50;
  let gain = 0;
  let loss = 0;
  for (let j = 1; j < hist.length; j++) {
    const d = hist[j] - hist[j - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}

function mean(values: (number | null)[]): number {
  const ok = values.filter((v): v is number => v !== null);
  return ok.length ? ok.reduce((a, b) => a + b, 0) / ok.length : 0;
}

const bot = {
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (!info) continue;
      const px = Number(BigInt(bar.c)) / 10 ** info.price_scale;
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(px);
      closes.set(bar.symbol, hist);
    }
    const seq = state.seq - state.warmupBars;
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        if (fill.side === 'buy') pendingTier.delete(fill.symbol);
        continue;
      }
      fills++;
      if (fill.side === 'buy') {
        const px = priceOf(state, fill.symbol) ?? 0;
        held.set(fill.symbol, { tier: pendingTier.get(fill.symbol) ?? 'B', entrySeq: seq, peak: px });
        pendingTier.delete(fill.symbol);
      } else {
        held.delete(fill.symbol);
        cooldownUntil.set(fill.symbol, seq + COOLDOWN_BARS);
      }
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity) / 1e6;
    const cash = Number(state.cash) / 1e6;
    if (equity <= 0) return [];
    peakEquity = Math.max(peakEquity, equity);
    const drawdown = 1 - equity / peakEquity;
    const isFinal = state.hello.first_close_ms >= FINAL_FIRST_CLOSE_MS;
    const totalBars = isFinal ? 72 : 136;
    const symbols = [...state.symbols.keys()].sort();
    const index6 = mean(symbols.map((s) => ret(s, 6, 3)));
    const index24 = mean(symbols.map((s) => ret(s, 24, 6)));

    const orders: OrderInput[] = [];
    const selling = new Set<string>();

    // Exits first: take the bounce, trail pullbacks, cut by stop/time,
    // leave overbought pops, and step aside in an index-wide flush.
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      const meta = held.get(symbol);
      const px = priceOf(state, symbol);
      if (!pos || !meta || px === null) continue;
      meta.peak = Math.max(meta.peak, px);
      const value = Number(state.value(symbol, pos.qty)) / 1e6;
      const cost = Number(pos.cost) / 1e6;
      if (cost <= 0) continue;
      const gain = value / cost - 1;
      const entryPx = cost / (Number(pos.qty) / 10 ** (state.symbols.get(symbol)?.qty_scale ?? 0));
      const tp = meta.tier === 'A' ? TP_A : meta.tier === 'B' ? TP_B : TP_FLOOR;
      const timeStop = meta.tier === 'A' ? 36 : meta.tier === 'B' ? 24 : 10;
      const armed = entryPx > 0 && meta.peak / entryPx - 1 >= TRAIL_ARM;
      if (
        gain >= tp ||
        gain <= STOP ||
        seq - meta.entrySeq >= timeStop ||
        (armed && px / meta.peak - 1 <= TRAIL_PULLBACK) ||
        (rsi14(symbol) >= 76 && gain >= 0.012) ||
        (index6 <= -0.06 && gain > 0)
      ) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        selling.add(symbol);
      }
    }

    if (seq >= totalBars - 4) return orders;

    let sizeMult = 1;
    if (index24 < -0.08) sizeMult *= 0.5;
    if (drawdown > 0.06) sizeMult *= 0.5;

    interface Cand { symbol: string; tier: Tier; weight: number; score: number }
    const cands: Cand[] = [];
    for (const symbol of symbols) {
      if (state.positions.has(symbol) || pendingTier.has(symbol) || selling.has(symbol)) continue;
      if ((cooldownUntil.get(symbol) ?? -1) > seq) continue;
      const r6 = ret(symbol, 6, 3);
      if (r6 === null) continue;
      const r24 = ret(symbol, 24, 6);
      const r1 = ret(symbol, 1, 1);
      // Do not catch a free fall unless it is already capitulation-deep.
      if (r1 !== null && r1 < -0.025 && r6 > -0.06) continue;
      const hist48 = (closes.get(symbol) ?? []).slice(-48);
      const dd48 = hist48.length ? hist48[hist48.length - 1] / Math.max(...hist48) - 1 : 0;
      let tier: Tier | null = null;
      let weight = 0;
      if ((r24 !== null && r24 <= DEEP_24H) || (dd48 <= DEEP_DD48 && r6 <= -0.02)) {
        tier = 'A'; weight = WEIGHT_A;
      } else if (r6 <= SNAP_6H && (r24 === null || r24 <= -0.015)) {
        tier = 'B'; weight = WEIGHT_B;
      }
      if (tier) {
        cands.push({ symbol, tier, weight, score: -((r6 ?? 0) + (r24 ?? 0)) / vol24(symbol) });
      }
    }

    // Trade floor: protect the 8-trade guardrail late in a quiet window.
    if (cands.length === 0 && fills < 8 && seq >= totalBars - 28) {
      const threshold = seq < totalBars - 14 ? -0.01 : -0.005;
      const pool = symbols
        .filter((s) => !state.positions.has(s) && !pendingTier.has(s) && !selling.has(s))
        .map((s) => ({ s, r6: ret(s, 6, 3) }))
        .filter((x): x is { s: string; r6: number } => x.r6 !== null && x.r6 <= threshold)
        .sort((a, b) => a.r6 - b.r6 || (a.s < b.s ? -1 : 1));
      if (pool.length) cands.push({ symbol: pool[0].s, tier: 'F', weight: WEIGHT_FLOOR, score: 1 });
    }

    cands.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    let gross = 0;
    for (const [symbol, pos] of state.positions) {
      if (!selling.has(symbol)) gross += Number(state.value(symbol, pos.qty)) / 1e6 / equity;
    }
    let slots = MAX_SLOTS - [...state.positions.keys()].filter((s) => !selling.has(s)).length;
    let cashLeft = cash * 0.995;
    for (const cand of cands) {
      if (slots <= 0 || gross >= MAX_GROSS) break;
      if (drawdown > 0.12 && cand.tier !== 'F') continue;
      const room = Number(state.weightRoom(cand.symbol)) / 1e6;
      const amount = Math.min(equity * cand.weight * sizeMult, equity * (0.98 - gross), room, cashLeft);
      if (amount < 50) continue;
      orders.push({
        side: 'buy',
        symbol: cand.symbol,
        notional_quote_units: BigInt(Math.floor(amount * 1e6)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      pendingTier.set(cand.symbol, cand.tier);
      gross += amount / equity;
      cashLeft -= amount;
      slots--;
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
};

await runBars(bot);
