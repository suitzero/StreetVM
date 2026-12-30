import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { run } from '../run.js';
import { GrainTreeValue } from './tree.js';
import { SchedulerValue, type SchedulerOptions } from './scheduler.js';
import { syncPort } from './worker.js';
import { discCheck, discKernel, discTile, seeded, type DiscSpec } from './fixtures.js';

const DISC: DiscSpec = { tile: 8, levels: 4 };
const discGrain = (path: string) => discTile(DISC, path);
const reference = run(new GrainTreeValue(discGrain, { levels: DISC.levels }), Infinity).current();

/** A deterministic world: synchronous workers, a clock that moves 10 ms per step, heartbeats each step. */
function world(extra: Partial<SchedulerOptions<DiscSpec, Uint8Array>> = {}) {
  let t = 0;
  const ports: ReturnType<typeof syncPort<DiscSpec, Uint8Array>>[] = [];
  const start = SchedulerValue.start<DiscSpec, Uint8Array>({
    spec: DISC, levels: DISC.levels, workers: 3, check: discCheck(DISC, 4),
    spawn: (id) => (ports[id] = syncPort(discKernel)), now: () => t, random: seeded(1),
    deadAfterMs: 100, restartDelayMs: 0, hedge: false, ...extra,
  });
  /** One tick of the world: time passes, live workers' heartbeat timers fire. */
  const tick = () => {
    t += 10;
    for (const p of ports) p?.beat();
  };
  return { start, ports, tick };
}

function trusted(v: SchedulerValue<DiscSpec, Uint8Array>) {
  return v.program(discGrain).current();
}

function same(a: ReadonlyMap<string, Uint8Array>, b: ReadonlyMap<string, Uint8Array>) {
  expect([...a.keys()].sort()).toEqual([...b.keys()].sort());
  for (const [p, r] of a) expect(b.get(p)).toEqual(r);
}

describe('Scheduler = Value', () => {
  it('a whole distributed run is just run(scheduler, budget): no event loop needed', () => {
    const { start } = world();
    const end = run(start, 1000) as SchedulerValue<DiscSpec, Uint8Array>;
    expect(end.current().done).toBe(true);
    expect(end.current().ok).toBe(true);
    expect(end.quality()).toBe(DISC.levels);
    same(trusted(end), reference);
    expect(end.refine()).toEqual({ value: end, cost: 0 });
  });

  it('budget is scheduler steps: a budget ladder gives more detail', () => {
    const qualities = [1, 2, 4, 8].map((b) => {
      const { start } = world({ window: 1 });
      return run(start, b).quality();
    });
    for (let i = 1; i < qualities.length; i++) expect(qualities[i]).toBeGreaterThanOrEqual(qualities[i - 1]);
    expect(qualities[0]).toBeLessThan(qualities[3]);
  });

  it('quality never drops on refine, through crashes and lies (property)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 4 }), // workers
        fc.integer({ min: 0, max: 3 }), // worker that lies (if < workers)
        fc.integer({ min: 0, max: 3 }), // worker that crashes (if < workers)
        fc.integer({ min: 1, max: 30 }), // step of the crash
        fc.double({ min: 0.05, max: 1, noNaN: true }), // share of lies
        (workers, liar, crasher, crashAt, share) => {
          const { start, ports, tick } = world({ workers, maxRestarts: 20 });
          let v = start;
          for (let step = 0; step < 600 && !v.current().done; step++) {
            if (step === 1 && liar < workers) ports[liar]?.post({ type: 'fault', mode: 'lie', amount: share });
            if (step === crashAt && crasher < workers) ports[crasher]?.terminate();
            tick();
            const next = v.refine();
            expect(next.value.quality()).toBeGreaterThanOrEqual(v.quality());
            v = next.value as SchedulerValue<DiscSpec, Uint8Array>;
          }
          expect(v.current().done).toBe(true);
          // Exact whenever there was no liar or the liar was caught. Spot
          // checks are samples: a small liar can finish uncaught, and then
          // its lies stay. That is the honest limit of a sampled check.
          const caught = v.core.stats.deaths.some((d) => d.worker === liar && d.reason === 'failed-check');
          if (v.current().ok && (liar >= workers || caught)) same(trusted(v), reference);
        },
      ),
      { numRuns: 60 },
    );
  });

  it('keeps a caught liar’s results visible but suspect until redone, and ends exact', () => {
    const { start, ports, tick } = world({ workers: 2, check: discCheck(DISC, 1) });
    let v = start;
    let sawSuspect = false;
    for (let step = 0; step < 600 && !v.current().done; step++) {
      if (step === 1) ports[0].post({ type: 'fault', mode: 'lie', amount: 0.2 });
      tick();
      v = v.refine().value as SchedulerValue<DiscSpec, Uint8Array>;
      const view = v.current();
      for (const p of view.suspect) {
        sawSuspect = true;
        expect(view.results.has(p)).toBe(true); // never blank
        expect(trusted(v).has(p)).toBe(false); // but not trusted
      }
    }
    expect(v.current().ok).toBe(true);
    expect(sawSuspect).toBe(true);
    expect(v.current().suspect.size).toBe(0);
    same(trusted(v), reference);
  });

  it('is linear: an older moment of the run cannot be refined again', () => {
    const { start } = world();
    const next = start.refine().value;
    expect(next).not.toBe(start);
    expect(() => start.refine()).toThrow(/stale/);
    expect(() => next.refine()).not.toThrow();
  });

  it('hands the trusted part to one machine at any moment', () => {
    const { start, tick } = world();
    let v = start;
    for (let i = 0; i < 3; i++) {
      tick();
      v = v.refine().value as SchedulerValue<DiscSpec, Uint8Array>;
    }
    expect(v.current().done).toBe(false);
    v.core.stop();
    same(run(v.program(discGrain), Infinity).current(), reference);
  });
});


describe('scheduler options', () => {
  it('an option passed as undefined keeps its default', () => {
    const v = SchedulerValue.start<DiscSpec, Uint8Array>({
      spec: DISC, levels: DISC.levels, workers: 1, spawn: () => syncPort(discKernel),
      window: undefined, deadAfterMs: undefined, heartbeatMs: undefined, restart: undefined,
    });
    expect(v.core.o.window).toBe(2);
    expect(v.core.o.deadAfterMs).toBe(400);
    expect(v.core.o.heartbeatMs).toBe(50);
    expect(v.core.o.restart).toBe(true);
  });
});
