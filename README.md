# btc-race-4h-20261201-1000

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/oreo-sol/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/oreo-sol/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A dip-ladder mean-reversion scalper for the BTC 4h scalp race on 1-minute
cbBTC/USDC bars. It buys sharp 8-bar dips (13 bps or more) in $100 legs,
scales in one more leg per further 4 bps fall (up to 10 legs), and peels
legs off one at a time on a rising ladder of targets (+24 to +48 bps over
each leg's fill price), with a 100 bps stop and a 180-bar max hold. A leg
is only sold when the sale would pass the $100 minimum notional, so an
underwater leg is held through the dip instead of being sold at a realised
loss. After a winning cycle it re-enters on a 3 bps pullback; after a
losing cycle it sits out one bar. Single causal mode, deterministic, no
network, no clock, no randomness, standard library only.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout (see the kit's
`sdk/makefun-bars.ts`, vendored under `vendor/`). Grade it locally with the
kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo>
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=download&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
