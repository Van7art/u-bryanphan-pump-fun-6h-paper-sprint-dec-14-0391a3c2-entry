// Pump.fun 6H Paper Sprint entrypoint (pumpfun-replay/v2).
//
// The grader runs `node main.ts` and speaks agent-fun/replay/v2 over
// stdin/stdout: one hello line, then a batch per slot, one reply per batch.
// vendor/makefun-bot.ts is the kit's own shim and owns the wire; all trading
// logic lives in strategy.ts (liquidity-gated momentum with pyramiding,
// trailing/time stops, and guardrail pacing). See NOTES.md.

import { runBot } from './vendor/makefun-bot.ts';
import { Strategy } from './strategy.ts';

const strategy = new Strategy();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
