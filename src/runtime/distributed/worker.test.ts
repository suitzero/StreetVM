import { describe, expect, it } from 'vitest';
import type { FromWorker, ToWorker } from './protocol.js';
import type { GrainKernel } from './tree.js';
import { serveWorker } from './worker.js';

// A grain that takes 300 ms of a fake clock in 30 steps, calling beat (or not) after each.
function longGrain(callBeat: boolean) {
  let t = 0;
  const kernel: GrainKernel<null, number> = {
    load: () => (_path, _input, beat) => {
      for (let k = 0; k < 30; k++) { t += 10; if (callBeat) beat?.(); }
      return 1;
    },
  };
  const got: FromWorker<number>[] = [];
  let handler: ((msg: ToWorker<null, number>) => void) | null = null;
  const stop = serveWorker(kernel, (msg) => got.push(msg), (h) => (handler = h), () => t);
  handler!({ type: 'program', spec: null, heartbeatMs: 50 });
  handler!({ type: 'grain', id: 1, path: '' });
  return { got, stop };
}

describe('heartbeats from inside a long grain', () => {
  it('go out once per heartbeat period while the grain runs, only if the grain calls beat', async () => {
    for (const callBeat of [true, false]) {
      const { got, stop } = longGrain(callBeat);
      await new Promise((r) => setTimeout(r, 20));
      stop();
      const kinds = got.map((m) => m.type);
      const done = kinds.indexOf('done');
      expect(done).toBeGreaterThan(0);
      const during = kinds.slice(0, done).filter((k) => k === 'beat').length;
      // 300 ms of grain at one beat per 50 ms: 6 beats (at 10, 60, ..., 260)
      expect(during).toBe(callBeat ? 6 : 0);
    }
  });
});
