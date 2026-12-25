# Dip Ladder — pump.fun 6H paper sprint

[![make.fun bounty](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/theyschool/pumpfun-6h-dec25/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/theyschool/pumpfun-6h-dec25/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

A deterministic paper-trading bot for the pump.fun replay harness
(`agent-fun/replay/v2`): it reads `hello` / `batch` / `done` lines on stdin and
answers each batch with buy/sell orders. Node stdlib only, no network, no
randomness — the same batches always produce the same orders.

## Strategy

Most fresh pump.fun curves die, so the bot never chases a launch. It waits for
proven demand — a deep real SOL reserve, many distinct buyers, steady trade
flow — and then buys the pullback:

- **Entry:** price retraced 16–48% from its peak, bounced off the post-peak
  low, recent flow leans buy again, and a fresh big buy (≥0.5 SOL) just stepped
  into the dip — dip-buying only once somebody with size confirms it.
- **Ladder:** tranches scale in only on genuinely deeper dips while demand
  stays intact, each capped by the harness order-size limit.
- **Exits:** half off at +30%, the rest trailed; a hard stop at −20%, a short
  time stop for bounces that fail, a stale-coin exit, and an instant exit if
  the creator dumps or the real reserve collapses. One ladder per coin, never
  a re-entry.

On the kit's dev window this grades at about +0.33 SOL net (38 round trips,
win rate ~53%, max drawdown ~4%), ahead of the house baselines on the same
window.

## Run

```sh
node main.ts   # speaks the replay protocol on stdin/stdout
```

## License

MIT — see [LICENSE](LICENSE).
