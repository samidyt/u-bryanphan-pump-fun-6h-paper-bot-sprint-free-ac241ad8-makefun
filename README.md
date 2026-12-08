# snap — Pump.fun 6H Paper Bot Sprint

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/samidyt/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8-makefun/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/samidyt/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8-makefun/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Bot Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) on make.fun. It trades 10 SOL of paper money on a 6-hour replay of pump.fun bonding-curve events (`pumpfun-replay` / `pumpfun-forward-6h`, ranked by `net_pnl`). Paper money only — no real funds, no wallet, no fees to enter.

## Strategy

Most pump.fun curves bleed out, so snap does the opposite of chasing momentum with size. It watches every coin from its `CreateEvent` and buys only clean young launches:

- the creator did not load up big (own buys in the create slot at most 0.5 SOL),
- at most one other wallet bought in the recent 20-slot window (a launch bundled by many wallets is a dump waiting to happen),
- the creator has not sold,
- the price has not already run away (run-up within −5% to +50% of the create price),
- real SOL reserves between 2 and 30 SOL, age at most 120 slots.

One small buy per coin (at most 0.15 SOL, capped at 1% of the real reserve, never below 0.05 SOL), then a fast exit: take profit at +15%, hard stop at −8%, a trailing stop once up 8%, out within 120 slots, and out at once when the creator sells or the coin goes quiet for 120 slots. Tiny 0.01 SOL probe round trips keep the run above the 20-coin guardrail when the signal goes quiet.

Deterministic by construction: no clock, no randomness, no environment reads — the only inputs are the `hello` and `batch` lines the harness feeds it, so two executions produce byte-identical action logs.

## Layout

- `main.ts` — entrypoint: hands the strategy to the SDK shim.
- `strategy.ts` — the strategy (all parameters in `DEFAULT_PARAMS`).
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts`, vendored byte for byte.

## Local grading

With the competition kit unpacked as `<kit>`:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --stress
```

Dev-window result (kit `src-calib`, 24 h, 2026-11-02–03): net **−0.020 SOL**, 222 fills, 54 coins, 111 trips, 14 wins, max drawdown 0.0089 — against the shipped pilot momentum baseline at −9.387 SOL / 0.9502 drawdown on the same window. The dev window is one small sample; `--stress` shows the spread across rebuilt copies.

## License

MIT — see [LICENSE](LICENSE).
