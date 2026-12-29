// Flatten a diagram into a netlist, and simulate the netlist cycle by cycle.
//
// Flattening gives every wire a net number. Boxes become cells, traces
// become registers (their state nets), and the structural generators (id,
// swap, copy, drop, seq, par) disappear: they only say which net goes
// where. Cells come out in creation order, which is already a valid
// evaluation order, because a box's inputs always exist before it does
// and the only back edges are trace states, which are registers.

import { Diagram, Mem, Prim, Ty, isMem } from './diagram.js';

export interface Cell {
  readonly prim: Prim;
  readonly ins: number[];
  readonly out: number;
}

export interface Reg {
  /** Net carrying the current state (register output). */
  readonly q: number;
  /** Net carrying the next state (register input). */
  readonly d: number;
  readonly init: bigint;
}

export interface Netlist {
  readonly types: Ty[];
  readonly inputs: number[];
  readonly outputs: number[];
  readonly cells: Cell[];
  readonly regs: Reg[];
}

export function flatten(d: Diagram): Netlist {
  const types: Ty[] = [];
  const cells: Cell[] = [];
  const regs: Reg[] = [];
  const net = (t: Ty) => (types.push(t), types.length - 1);

  const go = (x: Diagram, ins: number[]): number[] => {
    switch (x.kind) {
      case 'box': {
        const out = net(x.cod[0]);
        cells.push({ prim: x.prim, ins, out });
        return [out];
      }
      case 'id': return ins;
      case 'swap': return [ins[1], ins[0]];
      case 'copy': return [ins[0], ins[0]];
      case 'drop': return [];
      case 'seq': return go(x.g, go(x.f, ins));
      case 'par': {
        const k = x.f.dom.length;
        return [...go(x.f, ins.slice(0, k)), ...go(x.g, ins.slice(k))];
      }
      case 'trace': {
        const n = x.state.length;
        const qs = x.state.map(net);
        const outs = go(x.f, [...qs, ...ins]);
        qs.forEach((q, i) => regs.push({ q, d: outs[i], init: x.init[i] }));
        return outs.slice(n);
      }
    }
  };

  const inputs = d.dom.map(net);
  const outputs = go(d, inputs);
  const nl = { types, inputs, outputs, cells, regs };
  checkMemories(nl);
  return nl;
}

/**
 * A memory is a register whose state is an array. To stay a plain RAM it
 * may be read many times but written through exactly one write port per
 * clock, straight from its own state back into its own register.
 */
function checkMemories(nl: Netlist): void {
  const memRegs = nl.regs.filter((r) => isMem(nl.types[r.q]));
  const regQs = new Set(nl.regs.map((r) => r.q));
  for (const c of nl.cells) {
    if (c.prim.op === 'memread' && !regQs.has(c.ins[0])) {
      throw new Error('memread must read a memory register directly');
    }
  }
  for (const r of memRegs) {
    const w = nl.cells.find((c) => c.out === r.d);
    if (r.d !== r.q && (!w || w.prim.op !== 'memwrite' || w.ins[0] !== r.q)) {
      throw new Error('a memory register must be fed by one memwrite of itself');
    }
  }
  for (const c of nl.cells) {
    if (c.prim.op === 'memwrite' && !memRegs.some((r) => r.d === c.out)) {
      throw new Error('memwrite output must go straight back into its register');
    }
  }
  if (nl.outputs.some((o) => isMem(nl.types[o])) || nl.inputs.some((i) => isMem(nl.types[i]))) {
    throw new Error('memories cannot cross the module boundary');
  }
}

// ---------------------------------------------------------------------------
// Bit-exact semantics of the primitives (shared by the simulator and tests).

const mask = (w: number) => (1n << BigInt(w)) - 1n;
const toSigned = (v: bigint, w: number) => (v >> BigInt(w - 1) ? v - (1n << BigInt(w)) : v);
const ext = (v: bigint, from: number, to: number, signed: boolean) =>
  (signed ? toSigned(v, from) : v) & mask(to);

type V = bigint | bigint[];

export function evalPrim(p: Prim, a: V[]): V {
  const n = a as bigint[];
  switch (p.op) {
    case 'const': return p.value;
    case 'add': return (n[0] + n[1]) & mask(p.w);
    case 'sub': return (n[0] - n[1]) & mask(p.w);
    case 'mul': return (ext(n[0], p.wa, p.w, p.signed) * ext(n[1], p.wb, p.w, p.signed)) & mask(p.w);
    case 'le': return (p.signed ? toSigned(n[0], p.w) <= toSigned(n[1], p.w) : n[0] <= n[1]) ? 1n : 0n;
    case 'eq': return n[0] === n[1] ? 1n : 0n;
    case 'mux': return n[0] ? n[2] : n[1];
    case 'slice': return (n[0] >> BigInt(p.lo)) & mask(p.w);
    case 'ext': return ext(n[0], p.from, p.to, p.signed);
    case 'concat': return (n[0] << BigInt(p.lo)) | n[1];
    case 'memread': {
      const m = a[0] as bigint[];
      const i = Number(n[1]);
      return i < m.length ? m[i] : 0n;
    }
    case 'memwrite': {
      const m = a[0] as bigint[];
      const i = Number(n[1]);
      if (!n[3] || i >= m.length) return m;
      const out = m.slice();
      out[i] = n[2] & mask(p.mem.w);
      return out;
    }
  }
}

/** Register contents: a bigint per bit register, an array per memory. */
export type State = V[];

export function initialState(nl: Netlist): State {
  return nl.regs.map((r) => {
    const t = nl.types[r.q];
    return isMem(t) ? new Array<bigint>((t as Mem).depth).fill(r.init) : r.init;
  });
}

/**
 * Evaluate one clock cycle: outputs seen before the edge, and the state
 * after it. Pure: the given state is not changed.
 */
export function step(nl: Netlist, state: State, inputs: bigint[]): { outputs: bigint[]; next: State } {
  const vals: V[] = new Array(nl.types.length);
  nl.inputs.forEach((n, i) => { vals[n] = inputs[i] & mask(nl.types[n] as number); });
  nl.regs.forEach((r, i) => { vals[r.q] = state[i]; });
  for (const c of nl.cells) vals[c.out] = evalPrim(c.prim, c.ins.map((i) => vals[i]));
  return {
    outputs: nl.outputs.map((o) => vals[o] as bigint),
    next: nl.regs.map((r) => vals[r.d]),
  };
}

/** Resource count of a netlist (structural, before any synthesis). */
export function netlistStats(nl: Netlist): { cells: Record<string, number>; regBits: number; memBits: number } {
  const cells: Record<string, number> = {};
  for (const c of nl.cells) cells[c.prim.op] = (cells[c.prim.op] ?? 0) + 1;
  let regBits = 0;
  let memBits = 0;
  for (const r of nl.regs) {
    const t = nl.types[r.q];
    if (isMem(t)) memBits += t.depth * t.w;
    else regBits += t;
  }
  return { cells, regBits, memBits };
}
