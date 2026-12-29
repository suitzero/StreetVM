import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { Builder, Wire, diagramOf, rewire } from './builder.js';
import { box, census, copy, id, par, seq, swap, trace } from './diagram.js';
import { flatten, initialState, step } from './netlist.js';
import { toVerilog } from './verilog.js';

const run1 = (d: ReturnType<typeof diagramOf>, ins: bigint[]) => {
  const nl = flatten(d);
  return step(nl, initialState(nl), ins).outputs;
};

describe('string-diagram IR', () => {
  it('refuses to compose mismatched wires', () => {
    expect(() => seq(id([8]), id([4]))).toThrow(TypeError);
    expect(() => trace(id([8, 4]), [4], [0n])).toThrow(TypeError);
  });

  it('swap and copy only move wires: no cells in the netlist', () => {
    const d = seq(par(copy(8), id([4])), seq(par(id([8]), swap(8, 4)), id([8, 4, 8])));
    const nl = flatten(d);
    expect(nl.cells).toHaveLength(0);
    expect(step(nl, [], [5n, 3n]).outputs).toEqual([5n, 3n, 5n]);
  });

  it('interchange law: (f ⊗ g) ; (h ⊗ k) = (f ; h) ⊗ (g ; k)', () => {
    const inc = box({ op: 'add', w: 8 });
    const f = seq(par(id([8]), box({ op: 'const', w: 8, value: 1n })), inc);
    const g = seq(par(id([8]), box({ op: 'const', w: 8, value: 7n })), box({ op: 'sub', w: 8 }));
    const lhs = seq(par(f, g), par(g, f));
    const rhs = par(seq(f, g), seq(g, f));
    fc.assert(fc.property(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }), (a, b) => {
      const ins = [BigInt(a), BigInt(b)];
      expect(run1(lhs, ins)).toEqual(run1(rhs, ins));
    }));
  });

  it('rewire builds any copy/drop/permutation out of copy, drop and swap', () => {
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 6 }).chain((n) => fc.tuple(fc.constant(n), fc.array(fc.integer({ min: 0, max: n - 1 }), { maxLength: 8 }))),
      ([n, picks]) => {
        const b = new Builder();
        const from: Wire[] = Array.from({ length: n }, (_, i) => b.wire(i + 1));
        const to = picks.map((i) => from[i]);
        const d = rewire(from, to);
        const kinds = Object.keys(census(d));
        expect(kinds.every((k) => ['copy', 'drop', 'swap'].includes(k))).toBe(true);
        const ins = from.map((w) => BigInt(w.id) & ((1n << BigInt(w.w)) - 1n));
        expect(run1(d, ins)).toEqual(picks.map((i) => ins[i]));
      },
    ));
  });

  it('a trace is a register: an 8-bit counter with enable', () => {
    const counter = diagramOf([1], (b, [en]) =>
      b.loop([8], [250], [en], (b, [n], [en]) => ({
        next: [b.mux(en, n, b.add(n, b.const(8, 1)))],
        outs: [n],
      })),
    );
    const nl = flatten(counter);
    let s = initialState(nl);
    const seen: bigint[] = [];
    for (const en of [1n, 1n, 0n, 1n, 1n, 1n, 1n, 1n, 1n]) {
      const r = step(nl, s, [en]);
      seen.push(r.outputs[0]);
      s = r.next;
    }
    expect(seen).toEqual([250n, 251n, 252n, 252n, 253n, 254n, 255n, 0n, 1n]);
    expect(toVerilog({ name: 'counter', diagram: counter, inputs: ['en'], outputs: ['n'] })).toContain('r0 <= 8\'d250;');
  });

  it('a memory register takes exactly one write port of itself', () => {
    const M = { depth: 4, w: 8 };
    const twoWrites = () => diagramOf([2, 8], (b, [a, v]) =>
      b.loop([M], [0], [a, v], (b, [m], [a, v]) => {
        const one = b.const(1, 1);
        const m1 = b.memwrite(m, a, v, one);
        return { next: [b.memwrite(m1, a, v, one)], outs: [] };
      }));
    expect(() => flatten(twoWrites())).toThrow(/memwrite|memory/);
  });

  it('signed multiply: low bits are right for negative operands', () => {
    const d = diagramOf([6], (b, [x]) => [b.mul(x, x, 12, true)]);
    for (let v = -32; v < 32; v++) {
      const bits = BigInt(v & 63);
      expect(run1(d, [bits])).toEqual([BigInt(v * v)]);
    }
  });
});

