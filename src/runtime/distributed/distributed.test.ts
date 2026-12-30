import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { run } from '../run.js';
import { GrainTreeValue, allPaths, children, parent, rendezvous } from './tree.js';
import { Supervisor, type SupervisorEvent, type SupervisorOptions } from './supervisor.js';
import { localPort } from './worker.js';
import type { WorkerPort } from './protocol.js';
import { areaGrain, areaKernel, discCheck, discKernel, discTile, seeded, type AreaSpec, type DiscSpec } from './fixtures.js';

const DISC: DiscSpec = { tile: 8, levels: 4 }; // 64 px, 85 grains
const discGrain = (path: string) => discTile(DISC, path);

/** The single-machine meaning: the grain tree refined until nothing is left. */
function reference<R>(grain: (p: string) => R, levels: number, arity = 4): ReadonlyMap<string, R> {
  return run(new GrainTreeValue(grain, { levels, arity }), Infinity).current();
}

function sameResults<R>(a: ReadonlyMap<string, R>, b: ReadonlyMap<string, R>): void {
  expect([...a.keys()].sort()).toEqual([...b.keys()].sort());
  for (const [path, r] of a) expect(b.get(path)).toEqual(r);
}

function startDisc(
  extra: Partial<SupervisorOptions<DiscSpec, Uint8Array>> = {},
  onEvent?: (e: SupervisorEvent<Uint8Array>, s: Supervisor<DiscSpec, Uint8Array>) => void,
) {
  const s = new Supervisor<DiscSpec, Uint8Array>({
    spec: DISC, levels: DISC.levels, workers: 3, spawn: () => localPort(discKernel),
    check: discCheck(DISC, 2), deadAfterMs: 5000, hedge: false, ...extra,
  });
  const events: SupervisorEvent<Uint8Array>[] = [];
  s.on((e) => {
    events.push(e);
    onEvent?.(e, s);
  });
  return { s, events, done: s.run() };
}

describe('tree addresses', () => {
  it('name children, parents and every path coarse first', () => {
    expect(children('1')).toEqual(['10', '11', '12', '13']);
    expect(children('1', 2)).toEqual(['10', '11']);
    expect(parent('13')).toBe('1');
    expect(parent('')).toBe(null);
    expect(allPaths(2)).toHaveLength(1 + 4 + 16);
    expect(allPaths(3, 8)).toHaveLength(1 + 8 + 64 + 512);
    expect(allPaths(2).slice(0, 5)).toEqual(['', '0', '1', '2', '3']);
  });

  it('place keys by rendezvous hashing, so only a dead node’s keys move', () => {
    const keys = allPaths(2).filter((p) => p.length === 2);
    const before = keys.map((k) => rendezvous(k, [0, 1, 2, 3]));
    const after = keys.map((k) => rendezvous(k, [0, 1, 3]));
    keys.forEach((_, i) => {
      if (before[i] !== 2) expect(after[i]).toBe(before[i]);
      else expect(after[i]).not.toBe(2);
    });
    expect(new Set(before).size).toBe(4);
  });
});

describe('GrainTreeValue', () => {
  it('never loses quality when refined (core invariant), for any tree shape', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 2, max: 4 }), fc.integer({ min: 0, max: 120 }), (levels, arity, steps) => {
        let v = new GrainTreeValue((p: string) => p.length, { levels, arity });
        for (let i = 0; i < steps; i++) {
          const next = v.refine();
          expect(next.value.quality()).toBeGreaterThanOrEqual(v.quality());
          v = next.value as GrainTreeValue<number>;
        }
      }),
    );
  });

  it('reaches quality = levels exactly when every grain is computed, and stops', () => {
    const v = run(new GrainTreeValue(discGrain, { levels: 3 }), Infinity) as GrainTreeValue<Uint8Array>;
    expect(v.current().size).toBe(21);
    expect(v.quality()).toBe(3);
    expect(v.refine()).toEqual({ value: v, cost: 0 });
  });

  it('runs through run(value, budget) unchanged: a budget ladder adds detail', () => {
    const start = new GrainTreeValue(discGrain, { levels: DISC.levels });
    const ladder = [1, 5, 21, 85].map((b) => run(start, b).quality());
    expect(ladder).toEqual([1, 2, 3, 4]);
  });

  it('carries a different computation on the same interface: pi as a binary tree of areas', () => {
    const levels = 8;
    const done = reference(areaGrain, levels, 2);
    const at = (l: number) => [...done].filter(([p]) => p.length === l).reduce((sum, [, area]) => sum + area, 0);
    expect(Math.abs(at(levels - 1) - Math.PI)).toBeLessThan(1e-6);
    expect(Math.abs(at(levels - 1) - Math.PI)).toBeLessThan(Math.abs(at(0) - Math.PI));
  });
});

describe('the distributed supervisor', () => {
  it('computes the same results as one machine, coarse levels first', async () => {
    const { s, events, done } = startDisc();
    const stats = await done;
    expect(stats.ok).toBe(true);
    expect(stats.grains).toBe(85);
    expect(stats.checks).toBe(85);
    sameResults(s.accepted(), reference(discGrain, DISC.levels));
    const levels = events.filter((e) => e.kind === 'level').map((e) => (e as { level: number }).level);
    expect(levels).toEqual([0, 1, 2, 3]);
    // A grain is only computed after its parent.
    const order = events.filter((e) => e.kind === 'grain').map((e) => (e as { path: string }).path);
    order.forEach((p, i) => p && expect(order.slice(0, i)).toContain(parent(p)));
  });

  it('runs a non-picture kernel too (binary tree, numbers)', async () => {
    const spec: AreaSpec = { levels: 6 };
    const s = new Supervisor<AreaSpec, number>({ spec, levels: 6, arity: 2, workers: 2, spawn: () => localPort(areaKernel), hedge: false });
    const stats = await s.run();
    expect(stats.ok).toBe(true);
    sameResults(s.accepted(), reference(areaGrain, 6, 2));
  });

  it('survives a worker that crashes without a word, bit for bit', async () => {
    let crashed = -1;
    const { s, done } = startDisc({ deadAfterMs: 150, restart: false }, (e, sup) => {
      if (e.kind === 'level' && e.level === 1) {
        crashed = sup.liveWorkers()[0];
        sup.crash(crashed);
      }
    });
    const stats = await done;
    expect(stats.ok).toBe(true);
    expect(stats.deaths.map((d) => [d.worker, d.reason])).toEqual([[crashed, 'silent']]);
    expect(stats.restarts).toBe(0);
    sameResults(s.accepted(), reference(discGrain, DISC.levels));
  });

  it('restarts a crashed worker, one_for_one', async () => {
    const { s, events, done } = startDisc({ deadAfterMs: 150, restartDelayMs: 0 }, (e, sup) => {
      if (e.kind === 'level' && e.level === 0) sup.crash(sup.liveWorkers()[0]);
    });
    const stats = await done;
    expect(stats.ok).toBe(true);
    expect(stats.restarts).toBe(1);
    expect(events.some((e) => e.kind === 'spawn' && e.worker === 3)).toBe(true);
    sameResults(s.accepted(), reference(discGrain, DISC.levels));
  });

  it('catches a worker that lies on every result, and redoes its work', async () => {
    const { s, done } = startDisc({ check: discCheck(DISC, 4), restartDelayMs: 0 }, (e, sup) => {
      if (e.kind === 'ready' && e.worker === 1) sup.setFault(1, 'lie', 1);
    });
    const stats = await done;
    expect(stats.ok).toBe(true);
    expect(stats.rejected).toBeGreaterThan(0);
    expect(stats.deaths.some((d) => d.worker === 1 && d.reason === 'failed-check')).toBe(true);
    sameResults(s.accepted(), reference(discGrain, DISC.levels));
    // Redone grains are counted once: per-worker counts and local add up to the grains.
    expect(Object.values(stats.perWorker).reduce((a, b) => a + b, 0)).toBe(stats.grains);
    expect(stats.local).toBeLessThanOrEqual(stats.grains);
  });

  it('catches a worker that lies a little, and redoes everything it delivered', async () => {
    // A 10% liar can slip past a few checks; when it is caught, its earlier grains are redone.
    const { s, done } = startDisc({ check: discCheck(DISC, 2), restart: false, workers: 2, random: seeded(7) }, (e, sup) => {
      if (e.kind === 'ready' && e.worker === 0) sup.setFault(0, 'lie', 0.1);
    });
    const stats = await done;
    expect(stats.ok).toBe(true);
    const death = stats.deaths.find((d) => d.worker === 0);
    expect(death?.reason).toBe('failed-check');
    expect(death!.redone).toBeGreaterThan(0);
    sameResults(s.accepted(), reference(discGrain, DISC.levels));
    expect(Object.values(stats.perWorker).reduce((a, b) => a + b, 0)).toBe(stats.grains);
    expect(stats.local).toBeLessThanOrEqual(stats.grains);
  });

  it('without a health clause a liar goes through — which is what the clause is for', async () => {
    const { s, done } = startDisc({ check: undefined }, (e, sup) => {
      if (e.kind === 'ready' && e.worker === 1) sup.setFault(1, 'lie', 1);
    });
    const stats = await done;
    expect(stats.ok).toBe(true);
    const ref = reference(discGrain, DISC.levels);
    const wrong = [...s.accepted()].filter(([p, r]) => !equal(r, ref.get(p)!)).length;
    expect(wrong).toBeGreaterThan(0);
  });

  it('stalls, without hanging, when every worker is dead and restarts are off', async () => {
    const { done } = startDisc({ workers: 1, deadAfterMs: 100, restart: false }, (e, sup) => {
      if (e.kind === 'ready') sup.crash(e.worker);
    });
    const stats = await done;
    expect(stats.ok).toBe(false);
  });

  it('can stop at any moment and hand over a Value that finishes on one machine', async () => {
    let snap: GrainTreeValue<Uint8Array> | null = null;
    const { s, done } = startDisc({}, (e, sup) => {
      if (e.kind === 'level' && e.level === 1 && !snap) {
        snap = sup.snapshot(discGrain) as GrainTreeValue<Uint8Array>;
        sup.stop();
      }
    });
    await Promise.race([done, sleep(300)]);
    expect(s.stats.ok).toBe(false);
    const partial = snap! as GrainTreeValue<Uint8Array>;
    expect(partial.quality()).toBeGreaterThanOrEqual(2);
    expect(partial.remaining()).toBeGreaterThan(0);
    sameResults(run(partial, Infinity).current(), reference(discGrain, DISC.levels));
  });

  it('hedges a straggler: its grains also go to an idle worker, first answer wins', async () => {
    // Workers share this thread in tests, so a slow machine is simulated by a
    // port that delays its answers (and keeps its heartbeats on time).
    const { s, done } = startDisc({
      hedge: true, hedgeMinMs: 5, hedgeFactor: 2, workers: 3, window: 1, tickMs: 5,
      spawn: (id) => (id === 2 ? delayedPort(localPort(discKernel), 200) : localPort(discKernel)),
    });
    const stats = await done;
    expect(stats.ok).toBe(true);
    expect(stats.hedges).toBeGreaterThan(0);
    expect(stats.deaths).toEqual([]);
    sameResults(s.accepted(), reference(discGrain, DISC.levels));
  });
});

function equal(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}


const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A port whose results arrive `ms` late: a slow machine that still answers heartbeats. */
function delayedPort<S, R>(port: WorkerPort<S, R>, ms: number): WorkerPort<S, R> {
  return {
    post: (msg) => port.post(msg),
    onMessage: (handler) => port.onMessage((msg) => (msg.type === 'done' ? setTimeout(() => handler(msg), ms) : handler(msg))),
    terminate: () => port.terminate(),
  };
}

describe('suspect before dead (fenceAfterMs)', () => {
  /** A worker whose messages are held back for `ms` after its first grain: a long pause, not a crash. */
  function pausingPort(ms: number) {
    const inner = localPort(discKernel);
    let held: ((msg: never) => void) | null = null;
    let pausedUntil = -1;
    const queue: unknown[] = [];
    inner.onMessage((msg) => {
      if (pausedUntil < 0 && (msg as { type: string }).type === 'done') {
        pausedUntil = Date.now() + ms;
        setTimeout(() => { for (const m of queue.splice(0)) held?.(m as never); }, ms);
      }
      if (Date.now() < pausedUntil) queue.push(msg);
      else held?.(msg as never);
    });
    return { ...inner, onMessage: (h: (msg: never) => void) => { held = h; } } as typeof inner;
  }

  it('takes back a worker that was only slow, without killing it, bit for bit', async () => {
    let n = 0;
    const s = new Supervisor<DiscSpec, Uint8Array>({
      spec: DISC, levels: DISC.levels, workers: 3, spawn: () => (n++ === 0 ? pausingPort(60) : localPort(discKernel)),
      check: discCheck(DISC, 2), heartbeatMs: 5, deadAfterMs: 25, fenceAfterMs: 5000, hedge: false,
    });
    const events: string[] = [];
    // every grain done four times, so the run outlasts the pause
    s.on((e) => { events.push(e.kind); if (e.kind === 'ready') s.setFault(e.worker, 'slow', 4); });
    const stats = await s.run();
    expect(stats.ok).toBe(true);
    expect(stats.deaths).toEqual([]);
    expect(stats.suspected).toBeGreaterThanOrEqual(1);
    expect(stats.recovered).toBeGreaterThanOrEqual(1);
    expect(events).toContain('suspect');
    sameResults(s.accepted(), reference(discGrain, DISC.levels));
  });

  it('does not count a grain twice when the suspected worker finishes it after it was put back', async () => {
    // one worker: nobody can take its grains, so they go back to the queue, and it then finishes them itself
    const s = new Supervisor<DiscSpec, Uint8Array>({
      spec: DISC, levels: DISC.levels, workers: 1, spawn: () => pausingPort(60),
      check: discCheck(DISC, 2), heartbeatMs: 5, deadAfterMs: 25, fenceAfterMs: 5000, hedge: false,
    });
    const stats = await s.run();
    expect(stats.ok).toBe(true);
    expect(stats.suspected).toBeGreaterThanOrEqual(1);
    expect(s.accepted().size).toBe(stats.grains);
    sameResults(s.accepted(), reference(discGrain, DISC.levels));
  });

  it('still fences a worker that never speaks again, and replaces it', async () => {
    let crashed = -1;
    const { done } = startDisc({ workers: 1, deadAfterMs: 100, fenceAfterMs: 300 }, (e, sup) => {
      if (e.kind === 'level' && e.level === 1 && crashed < 0) { crashed = sup.liveWorkers()[0]; sup.crash(crashed); }
    });
    const stats = await done;
    expect(stats.ok).toBe(true);
    expect(stats.deaths.map((d) => [d.worker, d.reason])).toEqual([[crashed, 'silent']]);
    expect(stats.suspected).toBe(1);
    expect(stats.recovered).toBe(0);
    expect(stats.restarts).toBe(1);
  });
});
