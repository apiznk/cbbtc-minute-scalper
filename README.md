[![make.fun · btc-race-24h-20261201-0200](https://make.fun/badge/btc-race-24h-20261201-0200.svg)](https://make.fun/bounty/btc-race-24h-20261201-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261201-0200/apiznk/cbbtc-minute-scalper/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261201-0200/apiznk/cbbtc-minute-scalper/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-0200)

# Minute Scalper

A cbBTC scalping bot for the make.fun 24h BTC race
(`btc-race-24h-20261201-0200`).

## Idea

The dev window is a slow bleed with two tradable legs: price opens near
$59,828, drifts down to $57,832 over 18 hours, then recovers to $59,371
in the last five hours. One-minute noise is small (7 bps standard
deviation) and a full-size round trip costs about 26 bps in fees,
slippage and price impact, so a scalper cannot trade the noise itself.
This bot trades the legs instead, in small pieces:

- **Three entries, one idea: buy a move that has already started.**
  Momentum (30-bar return at least +40 bps), range turn (close in the
  bottom 40% of the 120-bar range with a 15-bar return of at least
  +20 bps), and dip turn (10-bar return at most -20 bps with a 3-bar
  return of at least +5 bps). Every entry waits for a 120-bar range at
  least 100 bps wide, so the bot sits in cash in dead chop.
- **Small tranches.** Each buy is $150, which moves the pool about
  2 bps instead of the ~12 bps a $1,000 buy pays. While the price stays
  in the bottom 40% of the range the bot adds one tranche per bar, up to
  90% of equity.
- **Take profit fast, per lot.** Each lot sells when it is up 55 bps
  from its own fill. A leg that keeps running is re-entered after a
  15-bar cooldown, so the profit is banked in many small wins.
- **One trailing stop for the whole ride.** The close falling 40 bps
  below the highest close since entry sells everything.
- **Drawdown guard.** Equity 6% below its peak flattens everything
  and sits out for 60 bars. The race allows 25%.

Local dev-gate grade (kit grader, `--driver process`): net PnL +$5.67,
54 trades, max drawdown 1.11%, win rate 53.8%, fees $6.24 — the dev
gate passes (net PnL above $0). v1 graded +$4.79 on 73 trades; v2
widened the take profit to 70 bps and the trailing stop to 50 bps.

## Files

- `main.ts` — the bot (Node 22, TypeScript, standard library only)
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK shim, vendored
  byte for byte from the competition kit

## Local grade

From the competition kit directory:

```
node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process
```
