// ImageValue's REFINE step as a circuit.
//
// `ImageValue` (src/vm/image.ts) renders a signed-distance scene, a circle,
// by stratified sampling: each REFINE takes one jittered sample per pixel
// and adds the hit to that pixel's running sum. This file writes the same
// step as a string diagram:
//
//   seed ──LCG──LCG──┐                  (two jitter values per pixel)
//   pix ──split x,y──┼── (x-cx+u)² + (y-cy+v)² <= r²  ── hit
//   sums[pix] ───────┴── + hit ──> sums[pix]
//
// The trace state is (sums, seed, pix): the frame buffer is a memory, the
// seed and the pixel counter are registers. One clock = one sample, so
// one REFINE = 1024 clocks. `en` low freezes everything, so the host can
// read the frame through the second read port (`peek_addr`).
//
// Arithmetic is fixed point and exact: a pixel coordinate x + u with
// u = seed / 2^32 is the 38-bit integer (x - cx)·2^32 + seed, and the
// inside test is done on the exact squares (76 bits). Dropping the
// square root (|p - c| <= r iff |p - c|² <= r²) is the usual SDF move
// for a hit test. `frac` < 32 keeps only the top `frac` bits of u, which
// is cheaper hardware but no longer bit-identical to ImageValue.

import { Value } from '../vm/value.js';
import { ImageBuffer, ImageValue } from '../vm/image.js';
import { Builder, Wire, diagramOf } from './builder.js';
import { Mem } from './diagram.js';
import { Netlist, State, flatten, initialState, step } from './netlist.js';
import { ModuleSpec } from './verilog.js';

/** The scene and sampler constants of ImageValue (src/vm/image.ts). */
export const SCENE = { width: 32, height: 32, cx: 16, cy: 16, r: 10, seed: 123456789 } as const;
export const LCG = { a: 1664525, c: 1013904223 } as const;
export const ACC_W = 16;
const PIX_W = 10; // log2(32 * 32)
const PIXELS = SCENE.width * SCENE.height;
const FRAME: Mem = { depth: PIXELS, w: ACC_W };

function lcg(b: Builder, s: Wire): Wire {
  return b.add(b.mul(s, b.const(32, LCG.a), 32, false), b.const(32, LCG.c));
}

/** (i - c) + u as a signed fixed-point number with `frac` fraction bits. */
function coord(b: Builder, i: Wire, c: number, seed: Wire, frac: number): Wire {
  const whole = b.sub(b.zext(i, 6), b.const(6, c)); // in [-16, 15], two's complement
  const u = frac === 32 ? seed : b.slice(seed, 32 - frac, frac);
  return b.concat(whole, u);
}

/** The inside test of the SDF circle: (dx² + dy² <= r²), exact. */
function insideCircle(b: Builder, dx: Wire, dy: Wire, frac: number): Wire {
  const sqW = 2 * dx.w;
  const sumW = sqW + 1;
  const sq = (d: Wire) => b.zext(b.mul(d, d, sqW, true), sumW);
  const r2 = BigInt(SCENE.r * SCENE.r) << BigInt(2 * frac);
  return b.le(b.add(sq(dx), sq(dy)), b.const(sumW, r2));
}

/** The whole sampler as a module: inputs en, peek_addr; outputs hit, seed, pix, peek_data. */
export function samplerModule(frac = 32): ModuleSpec {
  if (frac < 1 || frac > 32) throw new RangeError('frac must be 1..32');
  const diagram = diagramOf([1, PIX_W], (b, [en, peek]) =>
    b.loop([FRAME, 32, PIX_W], [0, SCENE.seed, 0], [en, peek], (b, [sums, seed, pix], [en, peek]) => {
      const s1 = lcg(b, seed);
      const s2 = lcg(b, s1);
      const x = b.slice(pix, 0, 5);
      const y = b.slice(pix, 5, 5);
      const hit = insideCircle(b, coord(b, x, SCENE.cx, s1, frac), coord(b, y, SCENE.cy, s2, frac), frac);
      const acc = b.memread(sums, pix);
      const nextSums = b.memwrite(sums, pix, b.add(acc, b.zext(hit, ACC_W)), en);
      const nextSeed = b.mux(en, seed, s2);
      const nextPix = b.mux(en, pix, b.add(pix, b.const(PIX_W, 1)));
      return { next: [nextSums, nextSeed, nextPix], outs: [hit, seed, pix, b.memread(sums, peek)] };
    }),
  );
  return {
    name: frac === 32 ? 'sdf_sampler' : `sdf_sampler_f${frac}`,
    diagram,
    inputs: ['en', 'peek_addr'],
    outputs: ['hit', 'seed', 'pix', 'peek_data'],
  };
}

export const CYCLES_PER_REFINE = PIXELS;

/**
 * The circuit as a StreetVM Value. `refine()` clocks the simulated
 * netlist through one REFINE (1024 cycles); `current()` and `quality()`
 * read the frame back through the peek port and mean exactly what they
 * mean for ImageValue.
 */
export class CircuitImageValue implements Value<ImageBuffer> {
  private sumsCache?: Float32Array;

  static start(frac = 32): CircuitImageValue {
    const nl = flatten(samplerModule(frac).diagram);
    return new CircuitImageValue(nl, initialState(nl), 0, -Infinity);
  }

  private constructor(
    readonly netlist: Netlist,
    private readonly state: State,
    readonly step: number,
    private readonly maxQualitySoFar: number,
  ) {}

  /** Running hit count per pixel, read through the peek port. */
  sums(): Float32Array {
    if (!this.sumsCache) {
      const out = new Float32Array(PIXELS);
      for (let i = 0; i < PIXELS; i++) out[i] = Number(step(this.netlist, this.state, [0n, BigInt(i)]).outputs[3]);
      this.sumsCache = out;
    }
    return this.sumsCache;
  }

  seed(): number {
    return Number(step(this.netlist, this.state, [0n, 0n]).outputs[1]);
  }

  /** The same state, viewed as the software value. */
  asImageValue(): ImageValue {
    return new ImageValue(this.sums(), this.step, this.seed(), this.maxQualitySoFar);
  }

  current(): ImageBuffer {
    return this.asImageValue().current();
  }

  quality(): number {
    return this.step === 0 ? -Infinity : this.asImageValue().quality();
  }

  refine(): { value: Value<ImageBuffer>; cost: number } {
    let s = this.state;
    for (let k = 0; k < CYCLES_PER_REFINE; k++) s = step(this.netlist, s, [1n, 0n]).next;
    const q = this.step === 0 ? -Infinity : this.quality();
    return { value: new CircuitImageValue(this.netlist, s, this.step + 1, q), cost: 1 };
  }
}
