/**
 * Dataflow ordering on two different programs: a bottom-up sum (each node
 * reads its two children) and a small layer chain (every block of a layer
 * reads every block of the layer before). Neither is a pure function of its
 * path, so a wrong or early input would show up as a wrong answer.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { run } from '../run.js';
import { GrainGraphValue, ranks, type GrainGraph } from './graph.js';
import { SchedulerValue } from './scheduler.js';
import { Supervisor } from './supervisor.js';
import { localPort, syncPort } from './worker.js';
import type { GrainFn, GrainKernel, Path } from './tree.js';
import { seeded } from './fixtures.js';

// ---------------------------------------------------------------------------
// Sum: leaves are paths of `depth` binary digits and add up a chunk of
// integers; an inner node reads its two children and adds them.

interface SumSpec { depth: number; chunk: number }
const SUM: SumSpec = { depth: 5, chunk: 16 };

function sumGraph(spec: SumSpec): GrainGraph {
  const paths: Path[] = [''];
  for (let i = 0; i < paths.length; i++) if (paths[i].length < spec.depth) paths.push(paths[i] + '0', paths[i] + '1');
  return { paths, reads: (p) => (p.length < spec.depth ? [p + '0', p + '1'] : []) };
}
const leafSum = (spec: SumSpec, p: Path): number => {
  const start = parseInt(p, 2) * spec.chunk;
  let s = 0;
  for (let k = 0; k < spec.chunk; k++) s += ((start + k) * 2654435761) % 1000;
  return s;
};
const sumFn = (spec: SumSpec): GrainFn<number> => (p, input) =>
  p.length === spec.depth ? leafSum(spec, p) : input!(p + '0') + input!(p + '1');
const sumKernel: GrainKernel<SumSpec, number> = {
  load: sumFn,
  corrupt: (r, share, random) => (random() < share ? r + 1 : r),
};
/** Exact and cheap: a leaf is recomputed, a node must be the sum of its trusted inputs. */
const sumCheck = (spec: SumSpec) => (p: Path, r: number, _random: () => number, input: (d: Path) => number): boolean =>
  r === (p.length === spec.depth ? leafSum(spec, p) : input(p + '0') + input(p + '1'));

// ---------------------------------------------------------------------------
// Layers: x (size N) -> h1 = relu(W1 x) -> h2 = relu(W2 h1) -> y = W3 h2.
// Each layer is split into blocks of B rows; a block reads every block of
// the layer before. Integer weights keep every result exact.

interface LayerSpec { n: number; block: number; layers: number }
const LAYERS: LayerSpec = { n: 24, block: 6, layers: 3 };

const blocks = (s: LayerSpec) => s.n / s.block;
const weight = (layer: number, i: number, j: number) => ((layer * 7919 + i * 104729 + j * 1299709) % 7) - 3;
function layerGraph(s: LayerSpec): GrainGraph {
  const paths: Path[] = [];
  for (let l = 0; l <= s.layers; l++) for (let b = 0; b < blocks(s); b++) paths.push(`${l}:${b}`);
  const reads = (p: Path) => {
    const l = Number(p.split(':')[0]);
    return l === 0 ? [] : Array.from({ length: blocks(s) }, (_, b) => `${l - 1}:${b}`);
  };
  return { paths, reads, place: (p) => p.split(':')[1] };
}
function layerRow(s: LayerSpec, l: number, i: number, input: (d: Path) => number[]): number {
  if (l === 0) return (i * 31) % 11 - 5;
  let v = 0;
  for (let j = 0; j < s.n; j++) v += weight(l, i, j) * input(`${l - 1}:${Math.floor(j / s.block)}`)[j % s.block];
  return l === s.layers ? v : Math.max(0, v);
}
const layerFn = (s: LayerSpec): GrainFn<number[]> => (p, input) => {
  const [l, b] = p.split(':').map(Number);
  return Array.from({ length: s.block }, (_, k) => layerRow(s, l, b * s.block + k, input as (d: Path) => number[]));
};
const layerKernel: GrainKernel<LayerSpec, number[]> = {
  load: layerFn,
  corrupt: (r, share, random) => r.map((x) => (random() < share ? x + 1 : x)),
};
/** Spot check: recompute two rows from the trusted inputs. */
const layerCheck = (s: LayerSpec) => (p: Path, r: number[], random: () => number, input: (d: Path) => number[]): boolean => {
  if (r.length !== s.block) return false;
  const [l, b] = p.split(':').map(Number);
  for (let k = 0; k < 2; k++) {
    const row = Math.floor(random() * s.block);
    if (r[row] !== layerRow(s, l, b * s.block + row, input)) return false;
  }
  return true;
};

// ---------------------------------------------------------------------------

interface Case<S, R> { name: string; spec: S; graph: GrainGraph; kernel: GrainKernel<S, R>; fn: GrainFn<R>; check: (p: Path, r: R, random: () => number, input: (d: Path) => R) => boolean }
const cases = [
  { name: 'bottom-up sum', spec: SUM, graph: sumGraph(SUM), kernel: sumKernel, fn: sumFn(SUM), check: sumCheck(SUM) },
  { name: 'layer chain', spec: LAYERS, graph: layerGraph(LAYERS), kernel: layerKernel, fn: layerFn(LAYERS), check: layerCheck(LAYERS) },
] as Case<unknown, unknown>[];

function world<S, R>(c: Case<S, R>, workers: number, seed: number) {
  let t = 0;
  const ports: ReturnType<typeof syncPort<S, R>>[] = [];
  const start = SchedulerValue.start<S, R>({
    spec: c.spec, graph: c.graph, workers, check: c.check,
    spawn: (id) => (ports[id] = syncPort(c.kernel)), now: () => t, random: seeded(seed),
    deadAfterMs: 100, restartDelayMs: 0, hedge: false, maxRestarts: 30,
  });
  const tick = () => {
    t += 10;
    for (const p of ports) p?.beat();
  };
  return { start, ports, tick };
}

describe.each(cases)('dataflow: $name', (c) => {
  const reference = run(new GrainGraphValue(c.fn, c.graph), Infinity).current();

  it('the single-machine value computes every grain after its inputs', () => {
    expect(reference.size).toBe(c.graph.paths.length);
    const r = ranks(c.graph);
    for (const p of c.graph.paths) for (const d of c.graph.reads(p)) expect(r.get(d)!).toBeLessThan(r.get(p)!);
  });

  it('a distributed run gives the same bits, sends each input to a worker once, and quality ends at the rank count', () => {
    const { start } = world(c, 3, 1);
    const end = run(start, 1000) as SchedulerValue<unknown, unknown>;
    expect(end.current().ok).toBe(true);
    expect(end.program(c.fn).current()).toEqual(reference);
    expect(end.quality()).toBe(end.core.levels);
    // At most one copy of each result per worker; a naive design sends inputs with every grain.
    const naive = c.graph.paths.reduce((n, p) => n + c.graph.reads(p).length, 0);
    expect(end.core.stats.inputsSent).toBeLessThanOrEqual(Math.min(naive, 3 * c.graph.paths.length));
  });

  it('crashes and liars: never an early grain, quality never drops, same bits once the liar is caught (property)', () => {
    let downstream = 0;
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 4 }), fc.integer({ min: 0, max: 4 }), fc.double({ min: 0.2, max: 1, noNaN: true }),
        fc.integer({ min: 0, max: 4 }), fc.integer({ min: 1, max: 20 }), fc.integer({ min: 1, max: 1e6 }),
        (workers, liar, share, crasher, crashAt, seed) => {
          const { start, ports, tick } = world(c, workers, seed);
          let v = start as SchedulerValue<unknown, unknown>;
          for (let step = 0; step < 3000 && !v.current().done; step++) {
            if (step === 1 && liar < workers) ports[liar]?.post({ type: 'fault', mode: 'lie', amount: share });
            if (step === crashAt && crasher < workers) ports[crasher]?.terminate();
            tick();
            const next = v.refine();
            expect(next.value.quality()).toBeGreaterThanOrEqual(v.quality());
            v = next.value as SchedulerValue<unknown, unknown>;
          }
          const stats = v.core.stats;
          expect(v.current().done).toBe(true);
          // A worker asked to run a grain before its inputs would throw and be declared dead for an error.
          expect(stats.deaths.filter((d) => d.reason === 'error')).toEqual([]);
          downstream += stats.downstream;
          const caught = stats.deaths.some((d) => d.worker === liar && d.reason === 'failed-check');
          if (v.current().ok && (liar >= workers || caught)) expect(v.program(c.fn).current()).toEqual(reference);
        },
      ),
      { numRuns: 60 },
    );
    // The liar's results were read by other grains, which were taken back too.
    expect(downstream).toBeGreaterThan(0);
  });

  it('runs on real asynchronous workers through the Supervisor, with a crash', async () => {
    const sup = new Supervisor<unknown, unknown>({
      spec: c.spec, graph: c.graph, workers: 3, check: c.check, spawn: () => localPort(c.kernel),
      heartbeatMs: 10, deadAfterMs: 80, tickMs: 5,
    });
    let crashed = false;
    sup.on((e) => {
      if (e.kind === 'grain' && !crashed) {
        crashed = true;
        sup.crash(e.worker);
      }
    });
    const stats = await sup.run();
    expect(stats.ok).toBe(true);
    expect(sup.accepted()).toEqual(reference);
    expect(stats.levelAt.length).toBe(sup.levels);
  });
});

describe('grain graphs', () => {
  it('reject cycles and reads of unknown grains', () => {
    expect(() => ranks({ paths: ['a', 'b'], reads: (p) => (p === 'a' ? ['b'] : ['a']) })).toThrow(/cycle/);
    expect(() => ranks({ paths: ['a'], reads: () => ['zz'] })).toThrow(/not a grain/);
  });

  it('a grain function only sees the inputs it declared', () => {
    const g: GrainGraph = { paths: ['a', 'b', 'c'], reads: (p) => (p === 'c' ? ['a'] : []) };
    const fn: GrainFn<number> = (p, input) => (p === 'c' ? input!('b') : 1);
    expect(() => run(new GrainGraphValue(fn, g), Infinity)).toThrow(/does not read/);
  });
});

// ---------------------------------------------------------------------------
// 2026-12-31: a wide fan-in. One grain reads 12,000 leaves. Each step used to copy every result
// and each finished leaf rescanned all 12,000 inputs of the sum, so this took minutes; now it is
// linear in the grains.

describe('wide fan-in', () => {
  const N = 12000;
  const graph: GrainGraph = { paths: ['s', ...Array.from({ length: N }, (_, i) => `l${i}`)], reads: (p) => (p === 's' ? Array.from({ length: N }, (_, i) => `l${i}`) : []), place: (p) => p };
  const fn: GrainFn<number> = (p, input) => (p === 's' ? Array.from({ length: N }, (_, i) => input!(`l${i}`)).reduce((a, b) => a + b, 0) : Number(p.slice(1)) % 7);
  const kernel: GrainKernel<null, number> = { load: () => fn, corrupt: (r) => r };
  it('one grain reading 12,000 others finishes in seconds, with the right sum', async () => {
    const t0 = Date.now();
    const sup = new Supervisor<null, number>({ spec: null, graph, workers: 2, spawn: () => localPort(kernel), tickMs: 5 });
    // a moment of the run keeps the results it had, though its view is only built when asked for
    let early: ReturnType<typeof sup.scheduler> | null = null;
    let seen = 0;
    sup.on((e) => { if (e.kind === 'grain' && ++seen === 100) early = sup.scheduler(); });
    const stats = await sup.run();
    const earlyResults = early!.current().results;
    expect(earlyResults.size).toBeGreaterThan(0);
    expect(earlyResults.size).toBeLessThan(100);
    expect(sup.scheduler().current().results.size).toBe(N + 1);
    expect(stats.ok).toBe(true);
    let want = 0;
    for (let i = 0; i < N; i++) want += i % 7;
    expect(sup.accepted().get('s')).toBe(want);
    expect(Date.now() - t0).toBeLessThan(30_000); // minutes before; about 7 s now
  }, 60_000);
});
