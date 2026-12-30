/**
 * Two small kernels for the distributed runtime's tests: a picture (quadtree
 * of pixel tiles) and a number (binary tree of interval sums). Two different
 * computations on the same runtime, neither of which the runtime understands.
 */
import type { GrainKernel, Path } from './tree.js';

// ---------------------------------------------------------------------------
// Disc: a quadtree of TILE x TILE tiles of an anti-aliased disc.

export interface DiscSpec {
  tile: number;
  levels: number;
}

/** Square of a grain in pixels of its own level. */
export function tileRect(path: Path, tile: number): { resolution: number; x: number; y: number } {
  let x = 0;
  let y = 0;
  for (const ch of path) {
    const d = ch.charCodeAt(0) - 48;
    x = x * 2 + (d & 1);
    y = y * 2 + (d >> 1);
  }
  return { resolution: tile * 2 ** path.length, x: x * tile, y: y * tile };
}

/** One pixel of the disc picture at `resolution`: coverage of 4x4 subsamples, 0..16. */
export function discPixel(resolution: number, col: number, row: number): number {
  let hits = 0;
  for (let sy = 0; sy < 4; sy++) {
    for (let sx = 0; sx < 4; sx++) {
      const u = (col + (sx + 0.5) / 4) / resolution - 0.5;
      const v = (row + (sy + 0.5) / 4) / resolution - 0.5;
      if (u * u + v * v <= 0.16) hits++;
    }
  }
  return hits;
}

export function discTile(spec: DiscSpec, path: Path): Uint8Array {
  const r = tileRect(path, spec.tile);
  const out = new Uint8Array(spec.tile * spec.tile);
  for (let j = 0; j < spec.tile; j++) {
    for (let i = 0; i < spec.tile; i++) out[j * spec.tile + i] = discPixel(r.resolution, r.x + i, r.y + j);
  }
  return out;
}

export const discKernel: GrainKernel<DiscSpec, Uint8Array> = {
  load: (spec) => (path) => discTile(spec, path),
  corrupt(result, share, random) {
    const out = result.slice();
    for (let i = 0; i < out.length; i++) if (random() < share) out[i] = (out[i] + 7) & 0xff;
    return out;
  },
  transfer: (result) => [result.buffer as ArrayBuffer],
};

/** The disc's health clause: redraw `samples` random pixels and compare exactly. */
export function discCheck(spec: DiscSpec, samples: number) {
  return (path: Path, result: Uint8Array, random: () => number): boolean => {
    if (result.length !== spec.tile * spec.tile) return false;
    const r = tileRect(path, spec.tile);
    for (let k = 0; k < samples; k++) {
      const i = Math.floor(random() * spec.tile);
      const j = Math.floor(random() * spec.tile);
      if (result[j * spec.tile + i] !== discPixel(r.resolution, r.x + i, r.y + j)) return false;
    }
    return true;
  };
}

// ---------------------------------------------------------------------------
// Area: a binary tree over [0, 1]; a grain sums f at 8 midpoints of its interval.

export interface AreaSpec {
  levels: number;
}

const f = (x: number) => 4 / (1 + x * x); // its integral over [0, 1] is pi

export function areaGrain(path: Path): number {
  let lo = 0;
  let width = 1;
  for (const ch of path) {
    width /= 2;
    if (ch === '1') lo += width;
  }
  let sum = 0;
  for (let k = 0; k < 8; k++) sum += f(lo + ((k + 0.5) / 8) * width);
  return (sum * width) / 8;
}

export const areaKernel: GrainKernel<AreaSpec, number> = {
  load: () => areaGrain,
  corrupt: (result, share, random) => (random() < share ? result + 1 : result),
};

/** The area's health clause: one grain is 8 evaluations, so recompute it and compare exactly. */
export const areaCheck = (path: Path, result: number): boolean => result === areaGrain(path);

/** A small seeded random source for tests (linear congruential). */
export function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
