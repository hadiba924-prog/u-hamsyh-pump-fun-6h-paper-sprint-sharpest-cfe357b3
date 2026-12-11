# Fast-Curve Momentum Bot

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/hadiba924-prog/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/hadiba924-prog/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

An autonomous paper-trading bot for the Pump.fun 6h Paper Sprint on
[make.fun](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3).
It manages a 10 SOL paper portfolio across live pump.fun bonding curves.

## Idea

Curve fees (~1.25% per side), a fixed fee per fill, two-slot fill latency,
and a per-batch buy cap of 1% of a coin's real SOL reserve shape everything:
a trade needs a move well above ~2.6% to clear costs, stake size is capped
by the reserve itself, and most new coins die while a few run very far.

Backtesting on the dev window showed that chasing mid-curve momentum loses
to fill latency: by the time an order lands two slots later, the move is
often over. Two entries survived that test. The first buys young coins whose
real reserve is already deep into the curve, where the graduation run is
still ahead, provided the creator has not supplied the buying or started
selling and sell flow is still a small share of buy flow. The second buys
established coins trading far below their peak once distinct buyers return —
latency hurts less there, because the fill tends to be cheaper, not dearer.

Losers are cut at a hard stop. Winners sell half at a first target, then ride
a wide trailing exit so the rare runner can keep running. Tiny probe trades
on decent coins keep the distinct-coin guardrail satisfied in a quiet
window, with filters relaxing late if the guardrail still needs coins, and
trading winds down before the six-hour window closes.

## Layout

- `main.ts` — entrypoint; hands the strategy to the replay shim.
- `strategy.ts` — the trading logic and its parameters.
- `vendor/makefun-bot.ts` — the official make.fun bot shim, unmodified.

Runs on Node 22 with no dependencies: `node main.ts` speaks the
agent-fun/replay/v2 hello/batch/orders protocol on stdin/stdout.

## License

MIT — see `LICENSE`.
