# Notes — Pump.fun 6H Paper Sprint (Dec 14)

Deterministic paper-trading bot for pumpfun-replay/v2 (agent-fun/replay/v2),
ranked by net PnL, top places must beat holding cash. Template parameters
(from the previous sprint's kit): 10 SOL capital, max 5 open positions,
each batch's buys on a mint capped at 1% of its real SOL reserve, 2-slot
fill latency, ~1.25% curve fees per side plus tx fees, ~2% failed txs.
Guardrails: round trips of at least 0.01 SOL on at least 20 distinct mints,
max drawdown 50%.

## Three variants considered

- **A. Launch sniper** — buy brand-new curves in their first slots, sell
  into the first spike. Rejected: the 1%-of-reserve cap makes early size
  tiny (reserve starts at 0), most launches die instantly, and 2-slot
  latency plus ~2.5% round-trip fees eat the edge. In local replay,
  early/loose entry filters lost several SOL.
- **B. Liquidity-gated breakout momentum (chosen)** — only buy coins that
  have already proven demand and are breaking out *now*: real reserve
  20–72 SOL, at least 60 trades and 25 distinct buyers, price up at least
  55% over the last ~60 slots (but not more than 220%), at least 2 SOL of
  buy volume in that window dominating sell volume by 2.2x. Pyramid into
  winners as their reserve (and order cap) grows; exit on a -12% stop,
  +45% take-profit, a 15% trailing stop once up 30%, momentum death, or a
  700-slot time stop.
- **C. Dip / mean reversion** — buy high-reserve coins after a sharp drop,
  expecting a bounce. Rejected: in local replay it lost ~1.6 SOL; on
  pump.fun a sharp drop usually means the creator/insiders are exiting,
  not a bounce setup.

## How the parameters were chosen

`grade-local` needs docker, which this machine does not have, so the bot
was tuned with a home-grown replay simulator over the previous sprint
kit's dev dataset (128,058 events): bonding-curve fills at latest reserves,
2-slot latency, 1.25% curve fee, tx fee, position/order caps. It is an
approximation of the real harness (no failed txs, no own-trade reserve
feedback), so numbers are directional, not a forecast.

What the replay showed, in order:

- The first draft (reserve >= 6 SOL, +18% momentum, 0.85 SOL entries,
  -20% stop, 1500-slot holds) lost **4.63 SOL** over the full dataset:
  buying mild momentum is buying the top, and wide stops bleed.
- Tightening the filter and shrinking size cut the loss to ~0.8 SOL;
  taking profit quickly (+30%) helped more than any entry tweak.
- Requiring a genuine breakout (+55–60% in ~60 slots) with a high reserve
  floor turned the full-dataset result positive. Longer momentum windows
  (150–600 slots), dip entries, wide stops and long holds all tested worse.
- Final parameters are a middle point of the good region rather than the
  single best cell, to avoid overfitting one dev window.

Final local replay (approximate simulator, see caveat above):

| Window | Net PnL | Distinct mints | Max drawdown |
|---|---|---|---|
| Full dev dataset (~24 h) | +0.93 SOL | 52 | 4.6% |
| First ~6 h slice | +0.66 SOL | 23 | 1.5% |
| Second ~6 h slice | -0.37 SOL | 25 | 4.2% |
| Third ~6 h slice | +0.30 SOL | 31 | 4.7% |

Win rate per mint is low (~25%) by design: many small stopped losses,
fewer larger breakout wins. Two identical runs produced byte-identical
order logs (determinism check in the simulator).

## Guardrail pacing

The 20-mint guardrail is a hard ranking gate, so entry strictness is
tiered by elapsed slots while the count is short: full filter first
(always, at full size), then a relaxed tier after 5,000 slots, then small
probe buys (max 0.12 SOL, exited within 400 slots) of liquid active coins
after 14,000 slots. Probes only fill slots the full filter left empty, so
pacing never downgrades a real breakout. Every ~6 h slice above cleared
20 distinct mints. A drawdown brake halves activity past 30% equity
drawdown and stops new entries past 45%, protecting the 50% guardrail.

## Determinism / safety

No clock, environment or Math.random; decisions derive only from batch
contents, ties break by mint address. Orders respect the position cap,
the 1%-of-reserve buy cap (95% of it, for latency drift), free cash after
pending orders, and never duplicate a pending order on a mint. Completed
curves are left for the harness to close.
