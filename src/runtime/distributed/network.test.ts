/**
 * A bad network between the supervisor and its workers: replies arrive late,
 * out of order, twice, and after the worker that sent them was declared dead.
 * The candidate from 2026-12-29 was a join-like merge of REFINE results so
 * order, grouping and repeats cannot change the answer. These tests ask the
 * runtime as it is, on two different kernels, before anything is built.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { run } from '../run.js';
import { GrainTreeValue, type GrainKernel } from './tree.js';
import { SchedulerValue } from './scheduler.js';
import { syncPort } from './worker.js';
import type { FromWorker, ToWorker, WorkerPort } from './protocol.js';
import { areaCheck, areaGrain, areaKernel, discCheck, discKernel, discTile, seeded, type AreaSpec, type DiscSpec } from './fixtures.js';

interface Net { dup: number; hold: number; rand: () => number }

/** A synchronous worker behind a network that holds, reorders and repeats its replies, and keeps delivering them after the worker is stopped. */
function netPort<S, R>(kernel: GrainKernel<S, R>, net: Net): WorkerPort<S, R> & { beat(): void; deliver(): void } {
  const inner = syncPort(kernel);
  let wire: FromWorker<R>[] = [];
  let handler: ((m: FromWorker<R>) => void) | null = null;
  inner.onMessage((m) => wire.push(m));
  return {
    post: (m: ToWorker<S, R>) => inner.post(m),
    onMessage: (h) => (handler = h),
    terminate: () => inner.terminate(), // what is already on the wire still arrives
    beat: () => inner.beat(),
    deliver: () => {
      const now = wire;
      wire = [];
      for (let i = now.length - 1; i > 0; i--) { const j = Math.floor(net.rand() * (i + 1)); [now[i], now[j]] = [now[j], now[i]]; }
      for (const m of now) {
        if (net.rand() < net.hold) { wire.push(m); continue; }
        handler?.(m);
        if (net.rand() < net.dup) handler?.(m);
      }
    },
  };
}

interface Case<S, R> { name: string; spec: S & { levels: number }; kernel: GrainKernel<S, R>; grain: (p: string) => R; check: (p: string, r: R, rnd: () => number) => boolean }
const DISC: DiscSpec = { tile: 8, levels: 4 };
const AREA: AreaSpec = { levels: 7 };
const cases: Case<unknown, unknown>[] = [
  { name: 'disc (pixels, quadtree)', spec: DISC, kernel: discKernel, grain: (p) => discTile(DISC, p), check: discCheck(DISC, 4) } as Case<unknown, unknown>,
  { name: 'area (numbers, binary tree)', spec: AREA, kernel: areaKernel, grain: areaGrain, check: areaCheck } as Case<unknown, unknown>,
];

describe.each(cases)('a bad network: $name', (c) => {
  const arity = c.name.startsWith('disc') ? 4 : 2;
  const reference = run(new GrainTreeValue(c.grain, { levels: c.spec.levels, arity }), Infinity).current();
  it('late, reordered, repeated replies and replies from fenced workers change nothing (property)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 4 }), fc.double({ min: 0, max: 0.5, noNaN: true }), fc.double({ min: 0, max: 0.8, noNaN: true }),
        fc.integer({ min: 0, max: 4 }), fc.integer({ min: 0, max: 4 }), fc.integer({ min: 1, max: 30 }), fc.integer({ min: 1, max: 1e6 }),
        (workers, dup, hold, liar, crasher, crashAt, seed) => {
          let t = 0;
          const net: Net = { dup, hold, rand: seeded(seed) };
          const ports: ReturnType<typeof netPort>[] = [];
          let v = SchedulerValue.start<unknown, unknown>({
            spec: c.spec, levels: c.spec.levels, arity, workers, check: c.check,
            spawn: (id) => (ports[id] = netPort(c.kernel, net)), now: () => t, random: seeded(seed + 1),
            deadAfterMs: 100, restartDelayMs: 0, hedge: false, maxRestarts: 30,
          });
          for (let step = 0; step < 3000 && !v.current().done; step++) {
            if (step === 1 && liar < workers) ports[liar]?.post({ type: 'fault', mode: 'lie', amount: 1 });
            if (step === crashAt && crasher < workers) ports[crasher]?.terminate();
            t += 10;
            for (const p of ports) { p?.beat(); p?.deliver(); }
            const next = v.refine();
            expect(next.value.quality()).toBeGreaterThanOrEqual(v.quality());
            v = next.value as SchedulerValue<unknown, unknown>;
          }
          expect(v.current().done).toBe(true);
          const caught = v.core.stats.deaths.some((d) => d.worker === liar && d.reason === 'failed-check');
          if (v.current().ok && (liar >= workers || caught)) {
            const got = v.program(c.grain).current();
            expect([...got.keys()].sort()).toEqual([...reference.keys()].sort());
            for (const [p, r] of got) expect(r).toEqual(reference.get(p));
          }
        },
      ),
      { numRuns: 80 },
    );
  });
});
