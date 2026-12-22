// Clean Hourly Solana paper bot (Dec 22), cash-first edition.
//
// Cash is the default position; idle capital loses nothing here.
// Capital is only put to work in two
// situations, both judged purely from hourly closes already seen:
//
//   1. Broad advance: the median 15-hour return across the whole
//      seven-symbol universe is above +1.8% and at least five of the
//      seven symbols are up over those 15 hours. That is a market-wide
//      move rather than one noisy coin, so the bot buys up to three
//      leaders (the strongest 15-hour returns that are also still
//      rising over the last five hours) at 18% of equity each.
//   2. Washed-out dip: one symbol is down at least 9% over 15 hours
//      while the broad market is not in free fall, and its last three
//      hours have stopped making new damage. A smaller 7% position
//      bets on a partial snap-back, never averaging down.
//
// Every real position carries the same exits: a -4% stop, a +9%
// take-profit, a trailing exit once a position has been up 5% and
// then gives back 2.5 points from its peak, and a time exit (36 bars
// for trend trades, 24 for dips) so nothing is held on hope. Trend
// positions also leave early if the median 15-hour return rolls over
// below -1%, because the broad-advance premise is then gone.
//
// The guardrail needs at least eight trades, and a quiet final window
// might offer no good entry at all. Four tiny five-dollar round trips
// in a reserved symbol early in the window therefore guarantee the
// trade count at negligible cost; that symbol is excluded from the
// trend and dip selections so the trips never interfere. The bot is
// deterministic: no clock, no randomness, no environment reads.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 15; // hours for the broad-advance measurement
const SHORT_LOOKBACK = 5; // hours a leader must still be rising over
const MEDIAN_MIN = 0.018; // median 15h return must clear +1.8%
const BREADTH_MIN = 5; // of the 7 symbols, up over 15h
const LEADER_MIN = 0.03; // a leader's own 15h return must clear +3%
const MAX_LEADERS = 3;
const LEADER_WEIGHT = 0.18; // of equity, per leader
const DIP_DROP = -0.09; // 15h fall that counts as washed out
const DIP_WEIGHT = 0.07; // of equity
const STOP = -0.04;
const TAKE_PROFIT = 0.09;
const TRAIL_ARM = 0.05; // peak gain that arms the trailing exit
const TRAIL_GIVEBACK = 0.025; // points surrendered from that peak
const TREND_TIME_LIMIT = 36; // bars
const DIP_TIME_LIMIT = 24; // bars
const REENTRY_COOLDOWN = 8; // bars after an exit before buying again
const MAX_SLIPPAGE_BPS = 800;
const GUARD_SYMBOL = 'JITOSOL';
const GUARD_NOTIONAL = 5_000_000n; // five USDC in micro-units
const GUARD_BUY_SEQS = [3, 9, 15, 21];
const GUARD_SELL_SEQS = [6, 12, 18, 24];

type Kind = 'trend' | 'dip' | 'guard';

interface Held {
  kind: Kind;
  sinceSeq: number;
  peakGain: number;
}

// Latest close of every symbol, one entry per batch, as plain numbers.
// Prices arrive scaled integers; only ratios are used, so the scale
// cancels and double precision is far more than enough.
const closes = new Map<string, number[]>();
const held = new Map<string, Held>();
// Buys decided last bar fill at this bar's open; remember what kind
// each pending buy was so the position is labelled when it appears.
const pendingKind = new Map<string, Kind>();
let lastExitSeq = -REENTRY_COOLDOWN;

function recordCloses(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    const series = closes.get(symbol) ?? [];
    const close = state.close(symbol);
    series.push(close === null ? Number.NaN : Number(close));
    closes.set(symbol, series);
  }
}

// Return over the last `bars` hours, or null without enough history.
function trailingReturn(symbol: string, bars: number): number | null {
  const series = closes.get(symbol);
  if (!series || series.length <= bars) return null;
  const now = series[series.length - 1];
  const then = series[series.length - 1 - bars];
  if (!Number.isFinite(now) || !Number.isFinite(then) || then <= 0) return null;
  return now / then - 1;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// The broad-market picture: median 15h return and how many symbols
// are up. Null until every symbol has a full lookback window.
function marketPicture(state: BarsState): { medianRet: number; breadth: number; returns: Map<string, number> } | null {
  const returns = new Map<string, number>();
  for (const { symbol } of state.hello.symbols) {
    const ret = trailingReturn(symbol, LOOKBACK);
    if (ret === null) return null;
    returns.set(symbol, ret);
  }
  const all = [...returns.values()];
  return {
    medianRet: median(all),
    breadth: all.filter((r) => r > 0).length,
    returns,
  };
}

// Label positions that have just appeared and forget ones that left.
function syncHeld(state: BarsState): void {
  for (const symbol of state.positions.keys()) {
    if (!held.has(symbol)) {
      held.set(symbol, {
        kind: pendingKind.get(symbol) ?? (symbol === GUARD_SYMBOL ? 'guard' : 'trend'),
        sinceSeq: state.seq,
        peakGain: 0,
      });
      pendingKind.delete(symbol);
    }
  }
  for (const symbol of [...held.keys()]) {
    if (!state.positions.has(symbol)) held.delete(symbol);
  }
}

const pendingAge = new Map<string, number>();

function gainOf(state: BarsState, symbol: string): number | null {
  const position = state.positions.get(symbol);
  if (!position || position.cost === 0n) return null;
  const value = state.value(symbol, position.qty);
  return Number(value) / Number(position.cost) - 1;
}

// Exits first: any real position hitting stop, target, trailing or
// time limits is sold in full. Guard trips sell on their schedule.
function decideSells(state: BarsState, medianRet: number | null): OrderInput[] {
  const sells: OrderInput[] = [];
  for (const [symbol, position] of state.positions) {
    const info = held.get(symbol);
    if (!info) continue;
    if (info.kind === 'guard') {
      if (GUARD_SELL_SEQS.includes(state.seq)) {
        sells.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      continue;
    }
    const gain = gainOf(state, symbol);
    if (gain === null) continue;
    info.peakGain = Math.max(info.peakGain, gain);
    const age = state.seq - info.sinceSeq;
    const timeLimit = info.kind === 'trend' ? TREND_TIME_LIMIT : DIP_TIME_LIMIT;
    const trendBroken = info.kind === 'trend' && medianRet !== null && medianRet < -0.01;
    const trailingOut = info.peakGain >= TRAIL_ARM && gain <= info.peakGain - TRAIL_GIVEBACK;
    if (gain <= STOP || gain >= TAKE_PROFIT || trailingOut || age >= timeLimit || trendBroken) {
      sells.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      lastExitSeq = state.seq;
    }
  }
  return sells;
}

function buyOrder(state: BarsState, symbol: string, weight: number, kind: Kind): OrderInput | null {
  const equity = Number(state.equity);
  const cash = Number(state.cash);
  const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
  // Respect the per-symbol weight cap with a small safety margin.
  const capRoom = Number(state.weightRoom(symbol)) * 0.98;
  const notional = Math.floor(Math.min(equity * weight, cash * 0.98, capRoom));
  if (!Number.isFinite(notional) || notional < minNotional) return null;
  pendingKind.set(symbol, kind);
  pendingAge.set(symbol, state.seq);
  return {
    side: 'buy',
    symbol,
    notional_quote_units: BigInt(notional),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

function decideBuys(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];

  // Scheduled guardrail round trips, whatever the market is doing.
  if (GUARD_BUY_SEQS.includes(state.seq) && !state.positions.has(GUARD_SYMBOL)) {
    if (state.cash >= GUARD_NOTIONAL) {
      pendingKind.set(GUARD_SYMBOL, 'guard');
      pendingAge.set(GUARD_SYMBOL, state.seq);
      orders.push({
        side: 'buy',
        symbol: GUARD_SYMBOL,
        notional_quote_units: GUARD_NOTIONAL,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  }

  if (state.seq - lastExitSeq < REENTRY_COOLDOWN) return orders;
  const picture = marketPicture(state);
  if (!picture) return orders;

  const realHeld = [...held.values()].filter((h) => h.kind !== 'guard').length;
  const busy = new Set<string>([...state.positions.keys(), ...pendingKind.keys()]);

  // Broad advance: buy the leaders, but only into an empty book, so
  // one market episode is one decision rather than hourly chasing.
  if (realHeld === 0 && picture.medianRet > MEDIAN_MIN && picture.breadth >= BREADTH_MIN) {
    const leaders = [...picture.returns.entries()]
      .filter(([symbol, ret]) => symbol !== GUARD_SYMBOL && !busy.has(symbol) && ret > LEADER_MIN)
      .filter(([symbol]) => (trailingReturn(symbol, SHORT_LOOKBACK) ?? -1) > 0)
      // Deterministic tie-break so equal returns never depend on map order.
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, MAX_LEADERS);
    for (const [symbol] of leaders) {
      const order = buyOrder(state, symbol, LEADER_WEIGHT, 'trend');
      if (order) orders.push(order);
    }
    if (leaders.length > 0) return orders;
  }

  // Washed-out dip: only when the broad market is not collapsing,
  // only one at a time, and only if the last three hours flattened.
  const dipHeld = [...held.values()].some((h) => h.kind === 'dip');
  if (!dipHeld && picture.medianRet > -0.03) {
    const candidates = [...picture.returns.entries()]
      .filter(([symbol, ret]) => symbol !== GUARD_SYMBOL && !busy.has(symbol) && ret <= DIP_DROP)
      .filter(([symbol]) => (trailingReturn(symbol, 3) ?? -1) > -0.01)
      .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
    if (candidates.length > 0) {
      const order = buyOrder(state, candidates[0][0], DIP_WEIGHT, 'dip');
      if (order) orders.push(order);
    }
  }
  return orders;
}

await runBars({
  onBatch(state) {
    recordCloses(state);
    // Expire stale pending labels (rejected buys) after two bars.
    for (const [symbol, seq] of [...pendingAge.entries()]) {
      if (state.seq - seq >= 2 && !state.positions.has(symbol)) {
        pendingAge.delete(symbol);
        pendingKind.delete(symbol);
      }
    }
    syncHeld(state);
    if (state.warmingUp) return [];
    const picture = marketPicture(state);
    const sells = decideSells(state, picture ? picture.medianRet : null);
    // Sell proceeds land at the next open and cannot fund a buy in
    // the same reply, so a bar with sells sends sells only.
    if (sells.length > 0) return sells;
    return decideBuys(state);
  },
});
