// Write diagrams with named wires, compile them to the point-free IR.
//
// Writing seq/par/swap by hand gets unreadable fast, so circuits are
// written as ordinary code over `Wire`s. `diagramOf` then compiles that
// code into nothing but boxes, id, swap, copy, drop, seq, par and trace:
// before each box the live wires are routed (copied, dropped, permuted)
// so the box's inputs sit on top, and the box runs beside the identity on
// the rest. This is the classic translation from lambda terms into a
// symmetric monoidal category; the output is a genuine string diagram.

import {
  Diagram, Mem, Prim, Ty, box, copy, drop, id, isMem, par, parAll, seq, swap, trace, tyEq, tyStr,
} from './diagram.js';

export class Wire {
  constructor(readonly id: number, readonly ty: Ty, readonly owner: Builder) {}
  get w(): number {
    if (isMem(this.ty)) throw new TypeError('memory wire has no bit width');
    return this.ty;
  }
}

interface Node {
  diagram: Diagram;
  ins: Wire[];
  outs: Wire[];
}

export class Builder {
  private next = 0;
  readonly nodes: Node[] = [];

  wire(ty: Ty): Wire {
    return new Wire(this.next++, ty, this);
  }

  /** Place any diagram as a box on the given wires. */
  apply(d: Diagram, ins: Wire[]): Wire[] {
    if (ins.length !== d.dom.length) throw new TypeError(`apply: expected ${d.dom.length} inputs`);
    ins.forEach((w, i) => {
      if (w.owner !== this) throw new Error('wire from another circuit');
      if (!tyEq(w.ty, d.dom[i])) throw new TypeError(`apply: input ${i} is ${tyStr(w.ty)}, box wants ${tyStr(d.dom[i])}`);
    });
    const outs = d.cod.map((t) => this.wire(t));
    this.nodes.push({ diagram: d, ins, outs });
    return outs;
  }

  prim(p: Prim, ...ins: Wire[]): Wire {
    return this.apply(box(p), ins)[0];
  }

  // ---- combinational vocabulary ----
  const(w: number, value: bigint | number): Wire {
    const v = BigInt(value);
    if (v < 0n || v >= 1n << BigInt(w)) throw new RangeError(`const ${v} does not fit ${w} bits`);
    return this.prim({ op: 'const', w, value: v });
  }
  add(a: Wire, b: Wire): Wire { return this.prim({ op: 'add', w: a.w }, a, b); }
  sub(a: Wire, b: Wire): Wire { return this.prim({ op: 'sub', w: a.w }, a, b); }
  mul(a: Wire, b: Wire, w: number, signed: boolean): Wire {
    return this.prim({ op: 'mul', wa: a.w, wb: b.w, w, signed }, a, b);
  }
  le(a: Wire, b: Wire, signed = false): Wire { return this.prim({ op: 'le', w: a.w, signed }, a, b); }
  eq(a: Wire, b: Wire): Wire { return this.prim({ op: 'eq', w: a.w }, a, b); }
  mux(sel: Wire, ifFalse: Wire, ifTrue: Wire): Wire { return this.prim({ op: 'mux', w: ifFalse.w }, sel, ifFalse, ifTrue); }
  slice(a: Wire, lo: number, w: number): Wire { return this.prim({ op: 'slice', from: a.w, lo, w }, a); }
  zext(a: Wire, to: number): Wire { return to === a.w ? a : this.prim({ op: 'ext', from: a.w, to, signed: false }, a); }
  sext(a: Wire, to: number): Wire { return to === a.w ? a : this.prim({ op: 'ext', from: a.w, to, signed: true }, a); }
  concat(hi: Wire, lo: Wire): Wire { return this.prim({ op: 'concat', hi: hi.w, lo: lo.w }, hi, lo); }
  memread(m: Wire, addr: Wire): Wire {
    return this.prim({ op: 'memread', mem: m.ty as Mem, aw: addr.w }, m, addr);
  }
  memwrite(m: Wire, addr: Wire, data: Wire, we: Wire): Wire {
    return this.prim({ op: 'memwrite', mem: m.ty as Mem, aw: addr.w }, m, addr, data, we);
  }

  /**
   * A register-guarded feedback loop. `body` receives the current state
   * and the inputs and returns [next state, outputs]. The state wires
   * become registers; the loop is placed here as a single box.
   */
  loop(
    state: Ty[],
    init: (bigint | number)[],
    ins: Wire[],
    body: (b: Builder, state: Wire[], ins: Wire[]) => { next: Wire[]; outs: Wire[] },
  ): Wire[] {
    const f = diagramOf([...state, ...ins.map((w) => w.ty)], (b, all) => {
      const { next, outs } = body(b, all.slice(0, state.length), all.slice(state.length));
      return [...next, ...outs];
    });
    return this.apply(trace(f, state, init.map(BigInt)), ins);
  }
}

/** Compile wire-style code into a point-free diagram. */
export function diagramOf(dom: Ty[], body: (b: Builder, ins: Wire[]) => Wire[]): Diagram {
  const b = new Builder();
  const ins = dom.map((t) => b.wire(t));
  const outs = body(b, ins);
  for (const w of outs) if (w.owner !== b) throw new Error('output wire from another circuit');

  // How many times each wire is still needed after node i (outputs count last).
  const uses = new Map<number, number>();
  const bumpUse = (w: Wire) => uses.set(w.id, (uses.get(w.id) ?? 0) + 1);
  for (const n of b.nodes) n.ins.forEach(bumpUse);
  outs.forEach(bumpUse);

  let bundle = ins;
  let d: Diagram = id(dom);
  for (const n of b.nodes) {
    for (const w of n.ins) uses.set(w.id, uses.get(w.id)! - 1);
    const keep = uniq(bundle).filter((w) => (uses.get(w.id) ?? 0) > 0);
    d = seq(d, rewire(bundle, [...n.ins, ...keep]));
    d = seq(d, par(n.diagram, id(keep.map((w) => w.ty))));
    bundle = [...n.outs, ...keep];
  }
  return seq(d, rewire(bundle, outs));
}

function uniq(ws: Wire[]): Wire[] {
  const seen = new Set<number>();
  return ws.filter((w) => (seen.has(w.id) ? false : (seen.add(w.id), true)));
}

/**
 * A diagram from the wires `from` to the wires `to` using only copy, drop
 * and swap. Every wire in `to` must appear in `from`; wires of `from` not
 * in `to` are dropped, wires used twice are copied.
 */
export function rewire(from: Wire[], to: Wire[]): Diagram {
  const fromU = uniq(from);
  if (fromU.length !== from.length) throw new Error('rewire: duplicate wire in source bundle');
  // 1. copy or drop each source wire into as many copies as `to` needs.
  const count = (w: Wire) => to.filter((x) => x.id === w.id).length;
  for (const w of to) if (!from.some((x) => x.id === w.id)) throw new Error(`rewire: wire ${w.id} is not live`);
  const layer = parAll(from.map((w) => copies(w.ty, count(w))));
  const mid: Wire[] = from.flatMap((w) => Array(count(w)).fill(w));
  // 2. permute `mid` into `to` with adjacent swaps (bubble sort).
  const used = new Array(mid.length).fill(false);
  const target = to.map((w) => {
    const i = mid.findIndex((x, j) => !used[j] && x.id === w.id);
    used[i] = true;
    return i;
  });
  // perm[k] = position in `to` that mid[k] must reach.
  const perm = new Array(mid.length);
  target.forEach((src, dst) => { perm[src] = dst; });
  const tys = mid.map((w) => w.ty);
  let d: Diagram = seq(id(from.map((w) => w.ty)), layer);
  for (let pass = 0; pass < perm.length; pass++) {
    for (let i = 0; i + 1 < perm.length; i++) {
      if (perm[i] > perm[i + 1]) {
        d = seq(d, parAll([id(tys.slice(0, i)), swap(tys[i], tys[i + 1]), id(tys.slice(i + 2))]));
        [perm[i], perm[i + 1]] = [perm[i + 1], perm[i]];
        [tys[i], tys[i + 1]] = [tys[i + 1], tys[i]];
      }
    }
  }
  return d;
}

function copies(t: Ty, k: number): Diagram {
  if (k === 0) return drop(t);
  if (k === 1) return id([t]);
  return seq(copy(t), par(id([t]), copies(t, k - 1)));
}

