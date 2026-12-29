import { describe, it, expect } from 'vitest';
import { run } from '../../runtime/run.js';
import { trace } from '../../vm/trace.js';
import { CachedRead, type Origin } from './cache.js';

/** A tiny origin with a hand-moved clock and a read counter. */
function origin(body: string) {
  const o = { t: 0, v: 1, body, reads: 0 };
  const port: Origin<string> = {
    now: () => o.t,
    version: () => o.v,
    read: () => (o.reads++, { body: o.body, version: o.v }),
  };
  return { o, port };
}

describe('CachedRead: stale answer now, check as REFINE', () => {
  it('gives the stale body for free, and the fresh one for the price of a fetch', () => {
    const { o, port } = origin('v1');
    const entry = new CachedRead(port, 'v1', 1, 0);
    o.t = 5;
    o.v = 2;
    o.body = 'v2';
    expect(run(entry, 0).current()).toBe('v1');
    expect(run(entry, 11).current()).toBe('v2');
    expect(run(entry, 11).quality()).toBe(5);
  });

  it('confirms an unchanged body with the cheap check only', () => {
    const { o, port } = origin('v1');
    const entry = new CachedRead(port, 'v1', 1, 0);
    o.t = 3;
    const end = run(entry, 1);
    expect(end.current()).toBe('v1');
    expect(end.quality()).toBe(3);
    expect(o.reads).toBe(0);
  });

  it('never loses quality while the origin keeps moving', () => {
    const { o, port } = origin('a');
    let v: CachedRead<string> = new CachedRead(port, 'a', 1, 0);
    for (let step = 1; step <= 20; step++) {
      o.t = step;
      if (step % 3 === 0) (o.v++, (o.body = `b${o.v}`));
      const q = v.quality();
      v = v.refine().value as CachedRead<string>;
      expect(v.quality()).toBeGreaterThanOrEqual(q);
      expect(v.current()).toBe(o.body);
    }
    expect(trace(v, 1)[0].cost).toBe(0);
  });

  it('pays for a fetch that run() then throws away (the price is known only after paying)', () => {
    const { o, port } = origin('v1');
    o.t = 1;
    o.v = 2;
    const end = run(new CachedRead(port, 'v1', 1, 0), 5);
    expect(end.current()).toBe('v1');
    expect(o.reads).toBe(1);
  });
});
