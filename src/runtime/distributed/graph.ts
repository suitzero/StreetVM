/**
 * Dataflow grains: COMPOSE over a graph of small computations with inputs.
 *
 * In a grain tree (`tree.ts`) a grain is a pure function of its path, and the
 * tree only orders the work (coarse first). Many programs are not like that:
 * a layer of a network reads the layer before it, a sum reads the sums of its
 * halves. A grain graph says which grains each grain reads. The rules:
 *
 * - a grain starts only after every grain it reads is done, and it gets
 *   their results as its inputs;
 * - a grain is a pure function of its path and its inputs, so it can run
 *   anywhere, twice, or again after a crash, and give the same bits;
 * - when a result is taken back (its worker was caught lying), every grain
 *   computed from it, directly or not, is taken back too and redone.
 *
 * `GrainGraphValue` is the single-machine meaning: refine computes the next
 * grain whose inputs are ready, in a fixed topological order. The scheduler
 * (`scheduler.ts`, option `graph`) computes the same grains on many workers
 * and must reach the same `current()`, bit for bit.
 */
import type { Value } from '../../vm/value.js';
import type { GrainFn, Path } from './tree.js';

export interface GrainGraph {
  /** Every grain. */
  paths: readonly Path[];
  /** The grains whose results this grain reads, as its inputs. No cycles. */
  reads(path: Path): readonly Path[];
  /** Placement key: grains with the same key prefer the same worker. Default: the path itself. */
  place?(path: Path): string;
}

/**
 * The rank of every grain: 0 for a grain that reads nothing, otherwise one
 * more than the highest rank it reads (the length of its longest input
 * chain). Grains of one rank never read each other. Throws on a cycle or on
 * a read of a grain that does not exist.
 */
export function ranks(graph: GrainGraph): Map<Path, number> {
  const known = new Set(graph.paths);
  if (known.size !== graph.paths.length) throw new Error('A grain graph lists a path twice');
  const rank = new Map<Path, number>();
  const visiting = new Set<Path>();
  const visit = (path: Path): number => {
    const done = rank.get(path);
    if (done !== undefined) return done;
    if (visiting.has(path)) throw new Error(`The grain graph has a cycle through ${JSON.stringify(path)}`);
    visiting.add(path);
    let r = 0;
    for (const dep of graph.reads(path)) {
      if (!known.has(dep)) throw new Error(`Grain ${JSON.stringify(path)} reads ${JSON.stringify(dep)}, which is not a grain`);
      r = Math.max(r, visit(dep) + 1);
    }
    visiting.delete(path);
    rank.set(path, r);
    return r;
  };
  for (const path of graph.paths) visit(path);
  return rank;
}

/** Grains in a fixed order where every grain comes after the grains it reads: by rank, then as listed. */
export function topologicalOrder(graph: GrainGraph, rank = ranks(graph)): Path[] {
  return graph.paths.map((p, i) => ({ p, i, r: rank.get(p)! })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.p);
}

/** Level coverage by rank: for each rank, the share of its grains done, summed. A finished graph of K ranks has quality K. */
export function rankCoverage(done: Iterable<Path>, rank: ReadonlyMap<Path, number>, sizes: readonly number[]): number {
  const per = new Array<number>(sizes.length).fill(0);
  for (const path of done) per[rank.get(path)!]++;
  let q = 0;
  for (let r = 0; r < sizes.length; r++) if (sizes[r] > 0) q += per[r] / sizes[r];
  return q;
}

/** The inputs of `path`, as the grain function receives them: a lookup that throws on anything it does not read. */
export function inputsOf<R>(graph: GrainGraph, path: Path, results: ReadonlyMap<Path, R>): (dep: Path) => R {
  const allowed = new Set(graph.reads(path));
  return (dep) => {
    if (!allowed.has(dep)) throw new Error(`Grain ${JSON.stringify(path)} does not read ${JSON.stringify(dep)}`);
    const r = results.get(dep);
    if (r === undefined) throw new Error(`Input ${JSON.stringify(dep)} of ${JSON.stringify(path)} is not ready`);
    return r;
  };
}

/**
 * The whole grain graph as one refinable value.
 *
 * - `current()`: the grains computed so far.
 * - `quality()`: `rankCoverage` — never drops.
 * - `refine()`: computes the first missing grain in topological order, cost 1.
 */
export class GrainGraphValue<R> implements Value<ReadonlyMap<Path, R>> {
  readonly graph: GrainGraph;
  private readonly grain: GrainFn<R>;
  private readonly done: ReadonlyMap<Path, R>;
  private readonly order: readonly Path[];
  private readonly rank: ReadonlyMap<Path, number>;
  private readonly sizes: readonly number[];

  constructor(grain: GrainFn<R>, graph: GrainGraph, done: ReadonlyMap<Path, R> = new Map(), shared?: { order: readonly Path[]; rank: ReadonlyMap<Path, number>; sizes: readonly number[] }) {
    this.grain = grain;
    this.graph = graph;
    this.done = done;
    if (shared) {
      ({ order: this.order, rank: this.rank, sizes: this.sizes } = shared);
    } else {
      const rank = ranks(graph);
      const sizes: number[] = [];
      for (const r of rank.values()) sizes[r] = (sizes[r] ?? 0) + 1;
      this.rank = rank;
      this.sizes = Array.from(sizes, (n) => n ?? 0);
      this.order = topologicalOrder(graph, rank);
    }
  }

  current(): ReadonlyMap<Path, R> {
    return this.done;
  }

  quality(): number {
    return rankCoverage(this.done.keys(), this.rank, this.sizes);
  }

  remaining(): number {
    return this.order.length - this.done.size;
  }

  refine(): { value: Value<ReadonlyMap<Path, R>>; cost: number } {
    const next = this.order.find((p) => !this.done.has(p));
    if (next === undefined) return { value: this, cost: 0 };
    const done = new Map(this.done);
    done.set(next, this.grain(next, inputsOf(this.graph, next, this.done)));
    return { value: new GrainGraphValue(this.grain, this.graph, done, { order: this.order, rank: this.rank, sizes: this.sizes }), cost: 1 };
  }
}
