import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { ImageValue } from '../vm/image.js';
import { run } from '../runtime/run.js';
import { Value } from '../vm/value.js';
import { CircuitImageValue, samplerModule } from './sampler.js';
import { census } from './diagram.js';
import { flatten, initialState, step } from './netlist.js';
import { toVerilog } from './verilog.js';

const softSums = (v: Value<unknown>) => Array.from((v as unknown as { currentBuffer: Float32Array }).currentBuffer);
const softSeed = (v: Value<unknown>) => (v as unknown as { seed: number }).seed;

describe('ImageValue REFINE as a circuit', () => {
  it('the diagram is one trace over (frame memory, seed, pixel counter)', () => {
    const c = census(samplerModule().diagram);
    expect(c.trace).toBe(1);
    expect(c.memwrite).toBe(1);
  });

  it('matches ImageValue bit for bit, REFINE step by REFINE step', () => {
    let hw: Value<Float32Array> = CircuitImageValue.start();
    let sw: Value<Float32Array> = new ImageValue();
    for (let k = 1; k <= 8; k++) {
      hw = hw.refine().value;
      sw = sw.refine().value;
      const h = hw as CircuitImageValue;
      expect(Array.from(h.sums())).toEqual(softSums(sw));
      expect(h.seed()).toBe(softSeed(sw));
      expect(hw.quality()).toBe(sw.quality());
      expect(Array.from(hw.current())).toEqual(Array.from(sw.current()));
    }
  });

  it('run(value, budget) drives the circuit unchanged, quality never drops', () => {
    let last = -Infinity;
    for (const budget of [1, 2, 4, 8]) {
      const q = run(CircuitImageValue.start(), budget).quality();
      const s = run(new ImageValue(), budget).quality();
      expect(q).toBe(s);
      expect(q).toBeGreaterThanOrEqual(last);
      last = q;
    }
  });

  it('every clock of the first REFINE is one sample: hit sequence covers all pixels in order', () => {
    const nl = flatten(samplerModule().diagram);
    let s = initialState(nl);
    let hits = 0;
    for (let c = 0; c < 1024; c++) {
      const r = step(nl, s, [1n, 0n]);
      expect(r.outputs[2]).toBe(BigInt(c)); // pix
      hits += Number(r.outputs[0]);
      s = r.next;
    }
    const sw = new ImageValue().refine().value;
    expect(hits).toBe(softSums(sw).reduce((a, b) => a + b, 0));
  });

  it('fewer fraction bits: still a monotone Value, a few samples off ImageValue', () => {
    let hw: Value<Float32Array> = CircuitImageValue.start(4);
    let sw: Value<Float32Array> = new ImageValue();
    let q = -Infinity;
    for (let k = 1; k <= 16; k++) {
      hw = hw.refine().value;
      sw = sw.refine().value;
      expect(hw.quality()).toBeGreaterThanOrEqual(q);
      q = hw.quality();
    }
    const off = (hw as CircuitImageValue).sums().reduce((n, v, i) => n + Math.abs(v - softSums(sw)[i]), 0);
    expect(off).toBeGreaterThan(0);
  });

  it('docs/circuit/sdf_sampler.v is what the generator prints', () => {
    const committed = readFileSync(new URL('../../docs/circuit/sdf_sampler.v', import.meta.url), 'utf8');
    expect(committed).toBe(toVerilog(samplerModule()));
  });
});
