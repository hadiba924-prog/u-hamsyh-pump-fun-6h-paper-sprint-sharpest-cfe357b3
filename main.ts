// Entrypoint: hand the strategy to the vendored replay shim. The shim speaks
// the hello / batch / orders protocol on stdin and stdout and keeps account,
// positions and curve state current; the strategy only decides which orders
// each batch carries. No clock, no randomness, no environment: the same
// batch stream always produces the same orders.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
