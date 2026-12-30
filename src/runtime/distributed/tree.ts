/**
 * Tree-addressed grains: COMPOSE over a tree of small computations.
 *
 * A grain is one small, pure computation with a name. The name is a path in
 * a tree (a quadtree for pictures, an octree for 3D fields): each digit picks
 * one child of the current node, and the empty path is the root. The path
 * says three things at once:
 *
 * - what: the part of the problem the grain covers (a square, a cube, a
 *   block of a tensor — the kernel decides),
 * - how precise: one more digit is one level finer,
 * - where it runs: the runtime hashes the first digits over the live
 *   workers (rendezvous hashing), so a subtree stays on one machine until
 *   that machine goes away.
 *
 * The whole tree is one `Value`: `GrainTreeValue`. Its `current()` is the
 * set of grains computed so far, its `quality()` counts levels of detail,
 * and `refine()` computes the next grain, coarse levels first. That is the
 * single-machine meaning of the program. The distributed supervisor
 * (`supervisor.ts`) computes the same grains on many workers and must reach
 * the same final `current()`, bit for bit.
 *
 * Nothing here knows what a grain's result is. The kernel does.
 */
import type { Value } from '../../vm/value.js';

export type Path = string;

/**
 * A program's grains: a pure function from path to result. Grains of a
 * dataflow graph (`graph.ts`) also get `input`, which returns the result of a
 * grain they read; tree grains ignore it. A long grain may call `beat`
 * as often as it likes: on a worker it sends a heartbeat when one is due, so
 * a grain that runs longer than the supervisor's `deadAfterMs` does not make
 * its worker look dead (a grain blocks its thread, and with it the heartbeat
 * timer). Calls between heartbeats cost one clock read.
 */
export type GrainFn<R> = (path: Path, input?: (dep: Path) => R, beat?: () => void) => R;

/**
 * How workers compute grains. `load` runs on every worker (and wherever a
 * local reference is needed) with a serializable spec, so a grain is fully
 * named by (spec, path): code = data.
 */
export interface GrainKernel<S, R> {
  load(spec: S): GrainFn<R>;
  /** Experiments only: return a wrong result, changing about `share` of it. */
  corrupt?(result: R, share: number, random: () => number): R;
  /** Buffers to transfer instead of copy when posting a result. */
  transfer?(result: R): ArrayBuffer[];
}

export const level = (path: Path): number => path.length;

function digits(arity: number): string[] {
  if (!Number.isInteger(arity) || arity < 2 || arity > 10) throw new Error(`Arity must be 2..10, got ${arity}`);
  return Array.from({ length: arity }, (_, d) => String(d));
}

export const children = (path: Path, arity = 4): Path[] => digits(arity).map((d) => path + d);

export const parent = (path: Path): Path | null => (path === '' ? null : path.slice(0, -1));

/** Every path with at most `maxLevel` digits, coarse first (breadth first). */
export function allPaths(maxLevel: number, arity = 4): Path[] {
  const out: Path[] = [''];
  for (let i = 0; i < out.length; i++) {
    if (out[i].length < maxLevel) out.push(...children(out[i], arity));
  }
  return out;
}

/** 32-bit FNV-1a. */
export function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Rendezvous (highest random weight) hashing: the node with the highest
 * hash(key, node) owns the key. When a node leaves, only its keys move, and
 * they spread over the survivors. No central table.
 */
export function rendezvous(key: string, nodes: readonly number[]): number {
  let best = -1;
  let bestScore = -1;
  for (const node of nodes) {
    const score = hash(`${key}/${node}`);
    if (score > bestScore) {
      bestScore = score;
      best = node;
    }
  }
  return best;
}

/** The part of a path that decides placement: its first `digits` digits. */
export const placementKey = (path: Path, digitCount: number): string => path.slice(0, digitCount);

/**
 * The whole grain tree as one refinable value.
 *
 * - `current()`: the grains computed so far, by path.
 * - `quality()`: for each level, the share of its grains computed, summed.
 *   A finished tree of L levels has quality L. Higher = more detail.
 * - `refine()`: computes the first missing grain in breadth-first order
 *   (coarsest first), cost 1. Adding a grain never lowers quality.
 */
export class GrainTreeValue<R> implements Value<ReadonlyMap<Path, R>> {
  private readonly grain: GrainFn<R>;
  readonly levels: number;
  readonly arity: number;
  readonly firstLevel: number;
  private readonly done: ReadonlyMap<Path, R>;
  private readonly order: readonly Path[];

  constructor(
    grain: GrainFn<R>,
    options: { levels: number; arity?: number; firstLevel?: number },
    done: ReadonlyMap<Path, R> = new Map(),
    order?: readonly Path[],
  ) {
    this.grain = grain;
    this.levels = options.levels;
    this.arity = options.arity ?? 4;
    this.firstLevel = options.firstLevel ?? 0;
    this.done = done;
    this.order = order ?? allPaths(this.levels - 1, this.arity).filter((p) => p.length >= this.firstLevel);
  }

  current(): ReadonlyMap<Path, R> {
    return this.done;
  }

  quality(): number {
    const perLevel = new Array<number>(this.levels).fill(0);
    for (const path of this.done.keys()) perLevel[path.length]++;
    let q = 0;
    for (let l = this.firstLevel; l < this.levels; l++) q += perLevel[l] / this.arity ** l;
    return q;
  }

  /** Grains still missing. */
  remaining(): number {
    return this.order.length - this.done.size;
  }

  refine(): { value: Value<ReadonlyMap<Path, R>>; cost: number } {
    const next = this.order.find((p) => !this.done.has(p));
    if (next === undefined) return { value: this, cost: 0 };
    const done = new Map(this.done);
    done.set(next, this.grain(next));
    return {
      value: new GrainTreeValue(this.grain, { levels: this.levels, arity: this.arity, firstLevel: this.firstLevel }, done, this.order),
      cost: 1,
    };
  }
}
