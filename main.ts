// Dip-ladder mean-reversion scalper for the BTC 4h scalp race.
//
// The bot trades one symbol, CBBTC (cbBTC/USDC), on 1-minute bars. Every batch
// carries one closed bar; every order decided on a batch fills at the next
// bar's open, so the bot only ever reacts to closes it has already seen.
// It is long only, starts with $1,000 of paper USDC, and never reads the
// wall clock, the environment, or any randomness: every decision is a pure
// function of the bars and fills the harness has sent so far.
//
// Strategy: buy sharp short dips and scale in as the price keeps falling,
// then peel legs off one at a time on a rising ladder of targets.
//
//   - Entry: the close has fallen at least 13 bps over the last 8 bars.
//     Looser dips (10 bps and under) lose money on the dev window: the edge
//     only exists at sharp dips, so frequency comes from legs, not entries.
//   - Scale-in: one more $100 leg for each further 4 bps the close falls
//     below the last leg's fill price, up to 10 legs ($1,000, the whole
//     account). Every buy spends exactly $100, the minimum notional.
//   - Exits: legs leave one per reply on a rising ladder, +24, +28, +32 ...
//     bps over their own fill price, capped at +48 bps; any leg still held
//     at +100 bps over its fill goes too. A leg held 180 bars goes as well.
//     A leg 100 bps under its fill price is stopped out.
//   - Re-entry: after a winning cycle, a 3 bps pullback from the last exit
//     price within 60 bars is enough to start again; after a losing cycle
//     the bot sits out one bar.
//   - A sell is only sent when the harness would accept it: a leg's value
//     at the latest close must be at least $100, unless the sale empties
//     the whole position. An underwater leg therefore stays held (its exit
//     waits) instead of being sold at a realised loss; it leaves when the
//     price recovers to its target, or when it becomes the last leg and the
//     stop flattens the position. Holding through the dip instead of
//     realising a 100 bps stop is what makes the dev window profitable:
//     dips on this market recover inside the window far more often than
//     they keep falling.
//
// All comparisons are integer basis-point maths on bigints, so the two
// graded executions produce byte-identical action logs.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// $100 in micro-USDC (quote units): the minimum notional per buy, and the
// size of every leg. A round trip on a leg costs about 15 bps in fees,
// slippage and price impact at this size, so targets start above that.
const LEG_NOTIONAL = 100_000_000n;
const MAX_LEGS = 10;

// Entry: 13 bps down over the last 8 closes.
const DIP_BPS = 13n;
const DIP_LOOKBACK = 8;

// Scale-in: one more leg per 4 bps further fall below the last leg.
const LEG_STEP_BPS = 4n;

// Exit ladder: first leg out at +24 bps over its fill, each next leg 4 bps
// higher, capped at +48 bps; anything left at +100 bps goes as well.
const EXIT_START_BPS = 24n;
const EXIT_STEP_BPS = 4n;
const EXIT_END_BPS = 48n;
const TAKE_ALL_BPS = 100n;

// Risk: a leg 100 bps under its fill is stopped; a leg held 180 bars exits.
const STOP_BPS = 100n;
const MAX_HOLD_BARS = 180;

// Re-entry after a win: 3 bps pullback from the last exit price, inside
// 60 bars. After a loss, sit out 1 bar.
const REENTRY_BPS = 3n;
const REENTRY_WINDOW = 60;
const COOL_AFTER_LOSS = 1;

// Orders may fill up to 200 bps away from the latest close; a 1-minute bar
// on this market never moves that far, so fills are never refused for this.
const MAX_SLIPPAGE_BPS = 200;

const BPS = 10_000n;

interface Leg {
  id: string;
  qty: bigint;
  buyPx: bigint;
  buyBar: number;
  targetBps: bigint | null;
  cost: bigint;
}

// ---------------------------------------------------------------- state

// Closes seen so far, oldest first, as raw price units (price_scale 5).
const closes: bigint[] = [];
// Open legs, oldest first. A leg is added when its buy fill arrives and
// removed when its sell fill arrives.
const legs: Leg[] = [];
// client_id of each open sell order -> the leg it sells, so the fill can
// find its leg even though fills arrive a bar later.
const openSells = new Map<string, Leg>();
// Legs exited in the current cycle (resets when a new cycle starts flat);
// the exit ladder climbs one rung per leg that has already left.
let exitsDone = 0;
// Net quote units made or lost by the legs of the current cycle.
let cyclePnl = 0n;
// Last sell fill: its bar and its price, for the re-entry rule.
let lastExitBar = -1_000_000;
let lastExitPx = 0n;
// Whether the last finished cycle made money.
let lastCycleWin = false;
// No new entry before this batch seq (1-bar sit-out after a losing cycle).
let cooldownUntil = -1;

// A price ratio test in basis points, all integer maths:
//   close is at least `bps` above `ref`  <=>  close * 10000 >= ref * (10000 + bps)
function upBy(close: bigint, ref: bigint, bps: bigint): boolean {
  return close * BPS >= ref * (BPS + bps);
}

//   close is at least `bps` below `ref`  <=>  close * 10000 <= ref * (10000 - bps)
function downBy(close: bigint, ref: bigint, bps: bigint): boolean {
  return close * BPS <= ref * (BPS - bps);
}

// ---------------------------------------------------------------- fills

// Fold this batch's fills into the legs. A buy fill opens a leg; a sell
// fill closes the leg its order named and settles the cycle's PnL. A fill
// the harness rejected changes nothing: the leg stays open and the exit
// that asked for it is tried again on a later bar.
function applyFills(state: BarsState, batch: Batch): boolean {
  let soldThisBatch = false;
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL) continue;
    if (fill.status !== 'filled') {
      // A rejected sell frees its client_id; the leg stays open and the
      // exit that asked for it is tried again on a later bar.
      if (fill.side === 'sell') openSells.delete(fill.client_id);
      continue;
    }
    if (fill.side === 'buy') {
      legs.push({
        id: fill.client_id,
        qty: BigInt(fill.qty),
        buyPx: BigInt(fill.price),
        buyBar: fill.fill_bar,
        targetBps: null,
        cost: BigInt(fill.notional_quote_units) + BigInt(fill.fee_quote_units),
      });
    } else {
      const leg = openSells.get(fill.client_id);
      openSells.delete(fill.client_id);
      if (leg === undefined) continue;
      const at = legs.indexOf(leg);
      if (at >= 0) legs.splice(at, 1);
      cyclePnl +=
        BigInt(fill.notional_quote_units) - BigInt(fill.fee_quote_units) - leg.cost;
      lastExitBar = fill.fill_bar;
      lastExitPx = BigInt(fill.price);
      soldThisBatch = true;
    }
  }
  void state;
  return soldThisBatch;
}

// When the last leg of a cycle leaves, the cycle is over: remember whether
// it won, and sit out a bar when it lost.
function settleCycle(state: BarsState, soldThisBatch: boolean): void {
  if (!soldThisBatch || legs.length > 0) return;
  if (cyclePnl < 0n) {
    cooldownUntil = state.seq + COOL_AFTER_LOSS;
    lastCycleWin = false;
  } else if (cyclePnl > 0n) {
    lastCycleWin = true;
  }
}

// ---------------------------------------------------------------- exits

// Find the one leg to sell this bar, if any. Priority: a stopped leg, then
// a leg held too long, then a leg whose ladder target (or the take-all
// level) has been reached. At most one leg leaves per reply, so the ladder
// advances one rung per bar at most.
function pickExit(state: BarsState, close: bigint): Leg | null {
  for (const leg of legs) {
    if (downBy(close, leg.buyPx, STOP_BPS)) return leg;
  }
  for (const leg of legs) {
    if (state.seq - leg.buyBar >= MAX_HOLD_BARS) return leg;
  }
  for (const leg of legs) {
    if (leg.targetBps === null) {
      const rung = EXIT_START_BPS + EXIT_STEP_BPS * BigInt(exitsDone);
      leg.targetBps = rung > EXIT_END_BPS ? EXIT_END_BPS : rung;
    }
    if (upBy(close, leg.buyPx, leg.targetBps)) return leg;
    if (upBy(close, leg.buyPx, TAKE_ALL_BPS)) return leg;
  }
  return null;
}

// A sell only goes out when the harness would accept it: the leg must be
// worth at least $100 at the latest close, unless selling it empties the
// whole position (then the minimum does not apply). An underwater leg
// therefore waits instead of being refused bar after bar.
function sellable(state: BarsState, leg: Leg): boolean {
  if (legs.length === 1) return true;
  return state.value(SYMBOL, leg.qty) >= LEG_NOTIONAL;
}

// ---------------------------------------------------------------- entries

// Decide this batch's orders: at most one. An exit, when one is due, takes
// the reply; otherwise a dip entry when flat, or a scale-in leg when a
// position is open and the price has fallen further.
function decide(state: BarsState, close: bigint): OrderInput[] {
  if (state.warmingUp) return [];

  const exit = pickExit(state, close);
  if (exit !== null) {
    // A triggered exit that cannot be sold yet still takes the reply: the
    // bot waits on it rather than opening new exposure underneath it.
    if (!sellable(state, exit)) return [];
    const clientId = state.clientId();
    openSells.set(clientId, exit);
    exitsDone += 1;
    return [
      { side: 'sell', symbol: SYMBOL, qty: exit.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId },
    ];
  }

  if (state.seq < cooldownUntil) return [];
  if (state.cash < LEG_NOTIONAL) return [];

  if (legs.length === 0) {
    // Flat: a sharp dip over the lookback, or a small pullback after a win.
    let enter = false;
    if (closes.length > DIP_LOOKBACK) {
      const ref = closes[closes.length - 1 - DIP_LOOKBACK];
      if (downBy(close, ref, DIP_BPS)) enter = true;
    }
    if (
      !enter &&
      lastCycleWin &&
      lastExitPx > 0n &&
      state.seq - lastExitBar <= REENTRY_WINDOW &&
      downBy(close, lastExitPx, REENTRY_BPS)
    ) {
      enter = true;
    }
    if (!enter) return [];
    cyclePnl = 0n;
    exitsDone = 0;
    return [
      { side: 'buy', symbol: SYMBOL, notional_quote_units: LEG_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS },
    ];
  }

  // Position open: scale in one more leg per further fall.
  const last = legs[legs.length - 1];
  if (legs.length >= MAX_LEGS) return [];
  if (!downBy(close, last.buyPx, LEG_STEP_BPS)) return [];
  return [
    { side: 'buy', symbol: SYMBOL, notional_quote_units: LEG_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS },
  ];
}

// ---------------------------------------------------------------- wire

await runBars({
  onBatch(state, batch) {
    // Only trade on a bar this batch actually carries; a minute the
    // symbol is absent from leaves the last close standing, and deciding
    // on a stale close would be deciding on old information.
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    closes.push(close);
    const sold = applyFills(state, batch);
    settleCycle(state, sold);
    return decide(state, close);
  },
});
