import { describe, it, expect } from 'vitest';
import { run } from '../../runtime/run.js';
import { trace } from '../../vm/trace.js';
import { Speculation, type Trace } from './branch.js';

/** A loop of `n` iterations, run `times` times: taken n - 1 times, then falls through. */
const loop = (n: number, times: number): Trace =>
  Array.from({ length: n * times }, (_, i) => ({ pc: 0x40, taken: i % n !== n - 1 }));

/** Coin flips at one address: nothing to learn. */
const coins = (length: number, seed = 7): Trace => {
  let s = seed;
  return Array.from({ length }, () => ((s = (s * 1103515245 + 12345) & 0x7fffffff), { pc: 0x80, taken: (s >> 16) % 2 === 0 }));
};

const cycles = (t: Trace) => trace(Speculation.start(t), t.length).reduce((sum, s) => sum + s.cost, 0);

describe('Speculation: predicted path as VALUE, resolution as REFINE', () => {
  it('commits exactly the real outcomes, and quality rises by one per step', () => {
    const t = loop(8, 10);
    let v = Speculation.start(t);
    for (let i = 0; i < t.length; i++) {
      const q = v.quality();
      v = v.refine().value as Speculation;
      expect(v.quality()).toBe(q + 1);
    }
    expect(v.current().committed).toEqual(t.map((b) => b.taken));
    expect(v.refine().cost).toBe(0);
  });

  it('a learnable trace costs far fewer cycles than coin flips', () => {
    const predictable = cycles(loop(8, 10));
    const random = cycles(coins(80));
    // 80 branches: the loop misses about once per exit, coins about half the time.
    expect(predictable).toBeLessThan(80 + 15 * 10);
    expect(random).toBeGreaterThan(predictable * 2);
  });

  it('the same cycle budget commits more of a predictable program', () => {
    const budget = 200;
    expect(run(Speculation.start(loop(8, 20)), budget).quality()).toBeGreaterThan(
      run(Speculation.start(coins(160)), budget).quality() * 2,
    );
  });

  it('the guessed path is always as long as the window, until the trace ends', () => {
    const t = loop(4, 5);
    let v = Speculation.start(t, 3);
    while (v.quality() < t.length) {
      expect(v.current().guessed.length).toBe(Math.min(3, t.length - v.quality()));
      v = v.refine().value as Speculation;
    }
  });
});
