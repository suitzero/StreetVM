// A string-diagram IR for circuits: a traced symmetric monoidal category.
//
// Objects are lists of wire types. Morphisms (diagrams) are built from
// boxes, identities, swaps, copies and drops with two compositions:
//
//   seq(f, g)  — f then g        (sequential composition, ;)
//   par(f, g)  — f beside g      (parallel composition, ⊗)
//   trace(f)   — feed some of f's outputs back to its inputs
//
// The trace is always guarded by a register: the fed-back wire is the
// state, latched on every clock edge. That one rule is what turns a
// REFINE loop into hardware (state = register, one REFINE step = some
// clock cycles), and it makes combinational loops unrepresentable.
//
// Nothing here knows about Verilog. `netlist.ts` flattens a diagram into
// cells and registers; `verilog.ts` prints that netlist; the same netlist
// is also simulated in TypeScript.

/** A bit vector of the given width. */
export type Bits = number;

/** A memory: `depth` words of `w` bits. Only ever a trace's state. */
export interface Mem {
  readonly depth: number;
  readonly w: number;
}

/** A wire type. */
export type Ty = Bits | Mem;

export function isMem(t: Ty): t is Mem {
  return typeof t === 'object';
}

export function tyEq(a: Ty, b: Ty): boolean {
  if (isMem(a) || isMem(b)) {
    return isMem(a) && isMem(b) && a.depth === b.depth && a.w === b.w;
  }
  return a === b;
}

export function tyStr(t: Ty): string {
  return isMem(t) ? `mem[${t.depth}x${t.w}]` : `${t}`;
}

function tysEq(a: readonly Ty[], b: readonly Ty[]): boolean {
  return a.length === b.length && a.every((t, i) => tyEq(t, b[i]));
}

function tysStr(ts: readonly Ty[]): string {
  return `[${ts.map(tyStr).join(', ')}]`;
}

/** Combinational boxes. Each one has exactly one output wire. */
export type Prim =
  | { readonly op: 'const'; readonly w: number; readonly value: bigint }
  | { readonly op: 'add'; readonly w: number }
  | { readonly op: 'sub'; readonly w: number }
  /** Extend both inputs to `w` bits (sign- or zero-), multiply mod 2^w. */
  | { readonly op: 'mul'; readonly wa: number; readonly wb: number; readonly w: number; readonly signed: boolean }
  | { readonly op: 'le'; readonly w: number; readonly signed: boolean }
  | { readonly op: 'eq'; readonly w: number }
  /** (sel, ifFalse, ifTrue) */
  | { readonly op: 'mux'; readonly w: number }
  | { readonly op: 'slice'; readonly from: number; readonly lo: number; readonly w: number }
  | { readonly op: 'ext'; readonly from: number; readonly to: number; readonly signed: boolean }
  /** {hi, lo} */
  | { readonly op: 'concat'; readonly hi: number; readonly lo: number }
  /** (mem, addr) -> word, asynchronous read */
  | { readonly op: 'memread'; readonly mem: Mem; readonly aw: number }
  /** (mem, addr, data, we) -> mem */
  | { readonly op: 'memwrite'; readonly mem: Mem; readonly aw: number };

export function primSig(p: Prim): { dom: Ty[]; cod: Ty[] } {
  switch (p.op) {
    case 'const': return { dom: [], cod: [p.w] };
    case 'add':
    case 'sub': return { dom: [p.w, p.w], cod: [p.w] };
    case 'mul': return { dom: [p.wa, p.wb], cod: [p.w] };
    case 'le': return { dom: [p.w, p.w], cod: [1] };
    case 'eq': return { dom: [p.w, p.w], cod: [1] };
    case 'mux': return { dom: [1, p.w, p.w], cod: [p.w] };
    case 'slice': return { dom: [p.from], cod: [p.w] };
    case 'ext': return { dom: [p.from], cod: [p.to] };
    case 'concat': return { dom: [p.hi, p.lo], cod: [p.hi + p.lo] };
    case 'memread': return { dom: [p.mem, p.aw], cod: [p.mem.w] };
    case 'memwrite': return { dom: [p.mem, p.aw, p.mem.w, 1], cod: [p.mem] };
  }
}

export type Diagram =
  | { readonly kind: 'box'; readonly prim: Prim; readonly dom: Ty[]; readonly cod: Ty[] }
  | { readonly kind: 'id'; readonly dom: Ty[]; readonly cod: Ty[] }
  | { readonly kind: 'swap'; readonly dom: Ty[]; readonly cod: Ty[] }
  | { readonly kind: 'copy'; readonly dom: Ty[]; readonly cod: Ty[] }
  | { readonly kind: 'drop'; readonly dom: Ty[]; readonly cod: Ty[] }
  | { readonly kind: 'seq'; readonly f: Diagram; readonly g: Diagram; readonly dom: Ty[]; readonly cod: Ty[] }
  | { readonly kind: 'par'; readonly f: Diagram; readonly g: Diagram; readonly dom: Ty[]; readonly cod: Ty[] }
  | {
      readonly kind: 'trace';
      /** f : state ⊗ dom → state ⊗ cod */
      readonly f: Diagram;
      readonly state: Ty[];
      /** Register reset values (0n for a memory: all words zero). */
      readonly init: bigint[];
      readonly dom: Ty[];
      readonly cod: Ty[];
    };

export function box(prim: Prim): Diagram {
  const { dom, cod } = primSig(prim);
  return { kind: 'box', prim, dom, cod };
}

export function id(tys: Ty[]): Diagram {
  return { kind: 'id', dom: tys, cod: tys };
}

export function swap(a: Ty, b: Ty): Diagram {
  return { kind: 'swap', dom: [a, b], cod: [b, a] };
}

export function copy(t: Ty): Diagram {
  return { kind: 'copy', dom: [t], cod: [t, t] };
}

export function drop(t: Ty): Diagram {
  return { kind: 'drop', dom: [t], cod: [] };
}

/** f ; g. Identities are absorbed so built diagrams stay small. */
export function seq(f: Diagram, g: Diagram): Diagram {
  if (!tysEq(f.cod, g.dom)) {
    throw new TypeError(`seq: ${tysStr(f.cod)} does not match ${tysStr(g.dom)}`);
  }
  if (f.kind === 'id') return g;
  if (g.kind === 'id') return f;
  return { kind: 'seq', f, g, dom: f.dom, cod: g.cod };
}

/** f ⊗ g. Empty identities are absorbed. */
export function par(f: Diagram, g: Diagram): Diagram {
  if (f.kind === 'id' && f.dom.length === 0) return g;
  if (g.kind === 'id' && g.dom.length === 0) return f;
  if (f.kind === 'id' && g.kind === 'id') return id([...f.dom, ...g.dom]);
  return { kind: 'par', f, g, dom: [...f.dom, ...g.dom], cod: [...f.cod, ...g.cod] };
}

export function parAll(ds: Diagram[]): Diagram {
  return ds.reduce((acc, d) => par(acc, d), id([]));
}

/**
 * Register-guarded trace. `f` takes the current state first and returns
 * the next state first; the state wires become registers.
 */
export function trace(f: Diagram, state: Ty[], init: bigint[]): Diagram {
  const n = state.length;
  if (init.length !== n) throw new TypeError('trace: one init value per state wire');
  if (!tysEq(f.dom.slice(0, n), state) || !tysEq(f.cod.slice(0, n), state)) {
    throw new TypeError(`trace: f must map ${tysStr(state)} ⊗ A to ${tysStr(state)} ⊗ B`);
  }
  return { kind: 'trace', f, state, init, dom: f.dom.slice(n), cod: f.cod.slice(n) };
}

/** Count the generators a diagram uses (for reports). */
export function census(d: Diagram): Record<string, number> {
  const out: Record<string, number> = {};
  const bump = (k: string) => { out[k] = (out[k] ?? 0) + 1; };
  const walk = (x: Diagram): void => {
    switch (x.kind) {
      case 'box': bump(x.prim.op); return;
      case 'seq':
      case 'par': walk(x.f); walk(x.g); return;
      case 'trace': bump('trace'); walk(x.f); return;
      case 'id': return;
      default: bump(x.kind);
    }
  };
  walk(d);
  return out;
}
