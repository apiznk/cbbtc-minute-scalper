// Minute Scalper: a cbBTC scalping bot for the 24h BTC race on 1-minute bars.
//
// The dev window is a slow bleed with two tradable legs: price opens near
// $59,828, drifts down to $57,832 over 18 hours, then recovers to $59,371
// in the last five hours. One-minute noise is small (7 bps standard
// deviation) and a full-size round trip costs about 26 bps in fees,
// slippage and price impact, so a scalper cannot trade the noise itself.
// This bot trades the legs instead, in small pieces:
//
//   - Three entries, one idea: buy a move that has already started.
//     (a) Momentum: the 30-bar return is at least +40 bps.
//     (b) Range turn: the close is in the bottom 40% of the 120-bar
//         range and the 15-bar return is at least +20 bps.
//     (c) Dip turn: the close is in the bottom 40% of the range, the
//         10-bar return is at most -20 bps, and the 3-bar return is at
//         least +5 bps, so the dip has stopped falling and turned up.
//     Every entry waits for a 120-bar range at least 100 bps wide, so
//     the bot sits in cash in dead chop instead of paying fees to go
//     nowhere.
//   - Small tranches, the cheap way in. Each buy is $200. A $200 buy
//     moves the pool about 2 bps; a $1,000 buy moves it about 12 bps.
//     While the price stays in the bottom 40% of the range the bot adds
//     one tranche per bar, up to 90% of equity, so a leg is ridden in
//     pieces rather than chased in one lump.
//   - Take profit fast, per lot. Each lot sells when it is up 70 bps
//     from its own fill. A leg that keeps running is re-entered after a
//     15-bar cooldown, so the profit is banked in many small wins
//     instead of one big hope.
//   - One trailing stop for the whole ride. The close falling 50 bps
//     below the highest close since entry sells everything: mid-ride
//     pullbacks on this window run 15-30 bps, so 50 bps holds through
//     them and only a real reversal gets out.
//   - Drawdown guard. If equity falls 6% below its peak, the bot
//     flattens everything and sits out for 60 bars. The race allows 25%.
//   - No stop-loss per lot: the trailing stop and the drawdown guard are
//     the risk controls. A lot that never reaches +55 bps is carried
//     until the ride turns, which is how the bot survives the long
//     drift down: it simply does not buy there, because no entry fires
//     without a turn already underway.
//
// Everything uses only the bars and fills the harness sends. Integer math
// throughout, no clock, no environment, no randomness, so two runs on the
// same data produce the same orders.

import { runBars, type BarsState, type Batch, type BuyInput, type Fill, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// One tranche in micro-USDC (quote_scale 6).
const TRANCHE_USDC = 200_000_000n;
// An order is rejected when its fill would move more than this from the
// latest close. One-minute moves on the dev window never exceeded 52 bps.
const MAX_SLIPPAGE_BPS = 200;
// The harness rejects a reply carrying more than 16 orders; never send
// more than that, whatever the decision logic wants.
const MAX_ORDERS_PER_REPLY = 16;

// --- tuned parameters (bps unless noted) ---------------------------------
const RANGE_WIN = 120; // bars of history behind the range high and low
const MIN_RANGE_BPS = 100; // range must be at least this wide to trade
const LOW_PCT = 40; // entries (b) and (c): close in the bottom 40% of range
const ADD_PCT = 40; // keep adding tranches while in the bottom 40%
const MAX_POS_PCT = 90; // add tranches until 90% of equity is invested
const MOM_WIN = 30; // bars behind the momentum return
const MOM_BPS = 40; // entry (a): 30-bar return at least this
const TURN_WIN = 15; // bars behind the range-turn return
const TURN_BPS = 20; // entry (b): 15-bar return at least this
const DIP_WIN = 10; // bars behind the dip return
const DIP_BPS = 20; // entry (c): 10-bar return at most minus this
const BOUNCE_WIN = 3; // bars behind the bounce return
const BOUNCE_BPS = 5; // entry (c): 3-bar return at least this
const TP_BPS = 70; // per-lot take profit from its own fill price
const TRAIL_BPS = 50; // close this far below the ride's peak: sell all
const DD_GUARD_BPS = 600; // equity this far below its peak: flatten
const COOLDOWN_BARS = 15; // bars to sit out after any sell
const DD_COOLDOWN_BARS = 60; // bars to sit out after the drawdown guard
const WARMUP_BARS = 120; // bars of history before the first decision

interface Lot {
  id: string;
  qty: bigint;
  price: bigint; // fill price, price_scale units
  bar: number; // fill bar (batch seq)
}

function retBps(now: bigint, then: bigint): bigint {
  if (then === 0n) return 0n;
  return ((now - then) * 10000n) / then;
}

const bot = {
  closes: [] as bigint[],
  lots: [] as Lot[],
  pendingBuys: new Map<string, true>(), // client id -> awaiting its fill
  pendingSells: new Map<string, string[]>(), // client id -> lot ids it sells
  exiting: new Set<string>(), // lot ids with a sell decided, awaiting fill
  nextId: 1,
  trades: 0, // filled orders (own client ids only)
  peakClose: 0n, // highest close since the ride began
  peakEquity: 0n, // highest equity seen, for the drawdown guard
  coolUntil: -1, // do not enter again before this bar
};

function freshId(prefix: string): string {
  return `${prefix}${bot.nextId++}`;
}

function applyFills(batch: Batch): void {
  for (const fill of batch.fills as Fill[]) {
    if (fill.client_id.startsWith('_')) continue; // the harness's own closes
    if (fill.status !== 'filled') {
      // Rejected: a buy never opened, so a sell's lots stay open.
      if (bot.pendingBuys.has(fill.client_id)) bot.pendingBuys.delete(fill.client_id);
      const sold = bot.pendingSells.get(fill.client_id);
      if (sold) {
        for (const id of sold) bot.exiting.delete(id);
        bot.pendingSells.delete(fill.client_id);
      }
      continue;
    }
    bot.trades += 1;
    if (fill.side === 'buy') {
      bot.pendingBuys.delete(fill.client_id);
      bot.lots.push({
        id: fill.client_id,
        qty: BigInt(fill.qty),
        price: BigInt(fill.price),
        bar: fill.fill_bar,
      });
    } else {
      const sold = bot.pendingSells.get(fill.client_id);
      bot.pendingSells.delete(fill.client_id);
      if (!sold) continue;
      const gone = new Set(sold);
      bot.lots = bot.lots.filter((l) => !gone.has(l.id));
      // Clear the ride peak only once the ride is fully out: if this
      // sell was rejected the lots stay open and the 50 bps trail must
      // stay anchored at its original peak, not re-anchor lower.
      if (bot.lots.length === 0) bot.peakClose = 0n;
      for (const id of sold) bot.exiting.delete(id);
    }
  }
}

function pushBuy(orders: OrderInput[], spent: { value: bigint }, st: BarsState): boolean {
  // Never spend cash the bot does not hold, and never exceed the reply cap.
  if (orders.length >= MAX_ORDERS_PER_REPLY) return false;
  if (st.cash - spent.value < TRANCHE_USDC) return false;
  const id = freshId('b');
  bot.pendingBuys.set(id, true);
  spent.value += TRANCHE_USDC;
  orders.push({ side: 'buy', client_id: id, symbol: SYMBOL, notional_quote_units: TRANCHE_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput);
  return true;
}

function pushSell(orders: OrderInput[], lots: Lot[]): void {
  if (lots.length === 0 || orders.length >= MAX_ORDERS_PER_REPLY) return;
  let qty = 0n;
  const ids: string[] = [];
  for (const lot of lots) {
    qty += lot.qty;
    ids.push(lot.id);
  }
  if (qty === 0n) return;
  const id = freshId('x');
  bot.pendingSells.set(id, ids);
  for (const lotId of ids) bot.exiting.add(lotId);
  orders.push({ side: 'sell', client_id: id, symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput);
}

await runBars({
  onBatch(st: BarsState, batch: Batch): OrderInput[] {
    applyFills(batch);
    const close = st.close(SYMBOL);
    if (close === null) return [];
    const seq = st.seq;
    bot.closes.push(close);
    // Equity peak, tracked every bar for the drawdown guard.
    if (st.equity > bot.peakEquity) bot.peakEquity = st.equity;
    if (seq < WARMUP_BARS || st.warmingUp) return [];

    // One pass over the range window: the high, the low and the returns
    // every decision below reads.
    const n = bot.closes.length;
    const start = Math.max(0, n - RANGE_WIN - 1);
    let hi = bot.closes[start];
    let lo = bot.closes[start];
    for (let i = start + 1; i < n; i++) {
      if (bot.closes[i] > hi) hi = bot.closes[i];
      if (bot.closes[i] < lo) lo = bot.closes[i];
    }
    const rangeBps = retBps(hi, lo);
    const posPct = hi > lo ? Number(((close - lo) * 100n) / (hi - lo)) : 50;
    const ret30 = n > MOM_WIN ? retBps(close, bot.closes[n - MOM_WIN - 1]) : 0n;
    const ret15 = n > TURN_WIN ? retBps(close, bot.closes[n - TURN_WIN - 1]) : 0n;
    const ret10 = n > DIP_WIN ? retBps(close, bot.closes[n - DIP_WIN - 1]) : 0n;
    const ret3 = n > BOUNCE_WIN ? retBps(close, bot.closes[n - BOUNCE_WIN - 1]) : 0n;

    const orders: OrderInput[] = [];
    const spent = { value: 0n }; // buys already decided this reply

    if (bot.lots.length > 0) {
      if (close > bot.peakClose) bot.peakClose = close;
      const trailHit = bot.peakClose > 0n && close < (bot.peakClose * BigInt(10000 - TRAIL_BPS)) / 10000n;
      const ddHit = bot.peakEquity > 0n && st.equity < (bot.peakEquity * BigInt(10000 - DD_GUARD_BPS)) / 10000n;
      if (trailHit || ddHit) {
        // The ride turned, or equity fell too far: sell everything, then
        // sit out the cooldown.
        pushSell(orders, bot.lots.filter((l) => !bot.exiting.has(l.id)));
        bot.coolUntil = seq + (ddHit ? DD_COOLDOWN_BARS : COOLDOWN_BARS);
        return orders;
      }
      // Per-lot take profit: each lot sells when it is up 55 bps from
      // its own fill. Lots still open keep riding.
      const ripe = bot.lots.filter((l) => !bot.exiting.has(l.id) && retBps(close, l.price) >= BigInt(TP_BPS));
      if (ripe.length > 0) {
        pushSell(orders, ripe);
        bot.coolUntil = seq + COOLDOWN_BARS;
        return orders;
      }
      // Still riding and still cheap: top the position up toward 90% of
      // equity, one tranche per bar, spending only cash still free after
      // this reply's buys.
      let totalQty = 0n;
      for (const l of bot.lots) totalQty += l.qty;
      const totalValue = st.value(SYMBOL, totalQty, close);
      if (posPct <= ADD_PCT && totalValue < (st.equity * BigInt(MAX_POS_PCT)) / 100n) {
        pushBuy(orders, spent, st);
      }
      return orders;
    }

    // Flat: enter only when the range is wide enough, the cooldown has
    // passed, and one of the three starts has fired.
    const momentum = ret30 >= BigInt(MOM_BPS);
    const rangeTurn = posPct <= LOW_PCT && ret15 >= BigInt(TURN_BPS);
    const dipTurn = posPct <= LOW_PCT && ret10 <= BigInt(-DIP_BPS) && ret3 >= BigInt(BOUNCE_BPS);
    if (seq > bot.coolUntil && rangeBps >= BigInt(MIN_RANGE_BPS) && (momentum || rangeTurn || dipTurn)) {
      bot.peakClose = close;
      pushBuy(orders, spent, st);
    }
    return orders;
  },
});
