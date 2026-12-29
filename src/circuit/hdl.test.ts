import { describe, expect, it } from 'vitest';
import { ImageValue } from '../vm/image.js';
import { Value } from '../vm/value.js';
import { CircuitImageValue, samplerModule } from './sampler.js';
import { flatten, initialState, step } from './netlist.js';
import { Dump, hasTool, lint, parseDump, simulate } from './hdl.js';

// Real Verilog simulators. Skipped where they are not installed, unless
// REQUIRE_HDL=1 (CI's circuit job sets it, so a missing tool fails there).
const require = process.env.REQUIRE_HDL === '1';
const haveIverilog = require || hasTool('iverilog');
const haveVerilator = require || hasTool('verilator');
const STEPS = 4;

function expectMatchesSoftware(dump: Dump): void {
  // Cycle level: the hit output on each clock of the first REFINE.
  const nl = flatten(samplerModule().diagram);
  let s = initialState(nl);
  const irHits: number[] = [];
  for (let c = 0; c < 1024; c++) {
    const r = step(nl, s, [1n, 0n]);
    irHits.push(Number(r.outputs[0]));
    s = r.next;
  }
  expect(dump.firstStepHits).toEqual(irHits);

  // REFINE level: frame sums and seed after every step, against the
  // diagram's own simulation and against ImageValue itself.
  expect(dump.steps).toHaveLength(STEPS);
  let hw: Value<Float32Array> = CircuitImageValue.start();
  let sw: Value<Float32Array> = new ImageValue();
  for (const d of dump.steps) {
    hw = hw.refine().value;
    sw = sw.refine().value;
    const soft = sw as unknown as { currentBuffer: Float32Array; seed: number };
    expect(d.sums).toEqual(Array.from((hw as CircuitImageValue).sums()));
    expect(d.sums).toEqual(Array.from(soft.currentBuffer));
    expect(d.seed).toBe(soft.seed);
    expect(d.pix).toBe(0); // one REFINE = exactly one pass over the frame
  }
}

describe('generated Verilog in a simulator', () => {
  it.skipIf(!haveIverilog)('Icarus Verilog matches ImageValue for every cycle and step', () => {
    expectMatchesSoftware(parseDump(simulate(samplerModule(), STEPS, 'iverilog')));
  }, 120_000);

  it.skipIf(!haveVerilator)('Verilator lints clean with -Wall', () => {
    expect(lint(samplerModule())).toBe('');
  }, 120_000);

  it.skipIf(!haveVerilator)('Verilator matches ImageValue for every cycle and step', () => {
    expectMatchesSoftware(parseDump(simulate(samplerModule(), STEPS, 'verilator')));
  }, 300_000);
});
