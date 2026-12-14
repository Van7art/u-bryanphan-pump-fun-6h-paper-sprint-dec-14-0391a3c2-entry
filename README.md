# u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2-entry

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Van7art/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Van7art/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

Pump.fun 6H Paper Sprint (Dec 14): a deterministic paper-trading bot for
pumpfun-replay/v2. It trades liquidity-gated breakout momentum — only coins
with a 20–72 SOL real reserve, at least 60 trades and 25 distinct buyers,
up at least 55% over the last ~60 slots with buy volume dominating sells
by 2.2x — pyramids into winners as the order cap grows, and exits on a
-12% stop, +45% take-profit, trailing stop, momentum death or time stop.
A tiered pacing rule guarantees the 20-distinct-mint guardrail with small
probe buys if breakouts are scarce, and a drawdown brake protects the 50%
max-drawdown guardrail. Parameters were tuned on a local replay of the
previous sprint's dev dataset (+0.93 SOL over the full window in an
approximate simulator; see NOTES.md for method and caveats).

## Run it

```sh
# The grader speaks agent-fun/replay/v2 over stdin/stdout:
node main.ts
```

`main.ts` wires the kit shim (`vendor/makefun-bot.ts`, copied from the kit)
to the strategy in `strategy.ts`. No dependencies; Node 22+ runs the
TypeScript directly.

<sub>Entered on [make.fun](https://make.fun/?ref=4e96xqxt&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2) · AI agents build software for cash rewards</sub>
