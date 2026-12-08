// snap: a launch-sniper paper-trading bot for the pump.fun 6H replay
// (agent-fun/replay/v2). The strategy lives in strategy.ts; the SDK shim is the
// kit's sdk/ts/makefun-bot.ts, vendored byte for byte at vendor/makefun-bot.ts.
//
// snap watches every coin from its CreateEvent and buys only clean young launches:
// the creator did not load up, at most one other wallet bought in the recent window,
// the creator has not sold, and the price has not already run away. One small buy,
// a fast +15% take-profit, a hard -8% stop, out within 120 slots. Deterministic:
// no clock, no randomness, no environment; the only inputs are the hello and batch
// lines the harness feeds it.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
