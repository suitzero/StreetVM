# From a string diagram to Verilog: ImageValue's REFINE as a circuit

December 2026. Code: `src/circuit/`. Generated Verilog: [`docs/circuit/sdf_sampler.v`](circuit/sdf_sampler.v).

Steps 1–3 of putting StreetVM on silicon: write one REFINE loop as a
string diagram, generate Verilog from the diagram, and check the Verilog in
real simulators against StreetVM's own software run. No board yet.

## Result

The generated circuit matches the software **bit for bit**, with no error
bound to report:

- **Every clock** of the first REFINE (1024 cycles): the circuit's `hit`
  output equals the diagram's own simulation.
- **Every REFINE step**: the frame's 1024 running sums and the PRNG seed
  equal `ImageValue`'s after each of 4 steps in Icarus Verilog 12 and
  Verilator 5.020, and after each of 8 steps (16 in a one-off run) in
  the TypeScript simulation of the same netlist.
- `quality()` and `current()` of the circuit, read back through its peek
  port, are equal (`===`) to `ImageValue`'s, and `run(value, budget)`
  drives the circuit as a Value with no change to the runtime.
- `verilator --lint-only -Wall` reports nothing.

Tests: `src/circuit/*.test.ts`. The simulator tests run in CI's
`circuit-sim` job (it installs both simulators); elsewhere they skip if
the tools are missing.

## Why this computation

`ImageValue` (src/vm/image.ts) is StreetVM's progressive renderer of a
signed-distance scene, a circle, which is the shape of computation GFL
compiles to. Each REFINE takes one jittered sample per pixel and adds the
hit to that pixel's running sum, so it has everything the chip question is
about: an SDF evaluation, a real REFINE loop with state, and monotone
quality. It needed no change to be ported.

It is also exactly representable in fixed point. The jitter `u` is
`seed / 2^32`, so a sample coordinate `x + u` is the integer
`(x − cx)·2^32 + seed` (38 bits, Q5.32), and the inside test
`|p − c|² ≤ r²` is done on exact 76-bit squares. The square root that an
SDF would take is dropped, as usual for a hit test. Exact integer math
here is at least as precise as the float64 the software uses, which is
why the match is bit for bit and not "within ε".

## The IR

`diagram.ts` is a traced symmetric monoidal category, nothing more:

| generator | meaning | hardware |
|---|---|---|
| box | a combinational primitive (add, sub, mul, le, eq, mux, slice, ext, concat, const, memread, memwrite) | one `assign` |
| id, swap, copy, drop | route wires | **nothing**: wires only |
| seq (`;`), par (`⊗`) | composition | nothing: connectivity only |
| trace | feed state outputs back to inputs, **through a register** | registers + clock |

Circuits are written as ordinary code over named wires (`builder.ts`)
and compiled into those generators: before each box, the live wires are
copied, dropped and permuted (by adjacent swaps) so the box's inputs are
on top. The sampler compiles to 34 boxes, 1 trace, 17 copies and 100
swaps. All the swaps and copies cost zero gates; they disappear when
`netlist.ts` flattens the diagram. That is the point of the categorical
form: structure is free, only boxes and traces cost silicon.

The one design rule that matters: **a trace is always guarded by a
register.** A trace without one would be a combinational loop; with
one, it is a Mealy machine, and combinational loops cannot even be
written. A memory is not a special block either: it is a trace whose
state wire has a memory type, read by `memread` boxes and written by one
`memwrite` per clock.

## What mapped cleanly, and what needed the trace

Mapped with no thought: the LCG (`seed·1664525 + 1013904223` mod 2^32 is
one multiply and one add), the pixel split, the coordinate concat, the
squares, the sum and the comparison. Every box is a line of Verilog.

Needed the trace: everything REFINE carries from one step to the next.
The state is (frame sums, seed, pixel counter). One clock is one sample,
so **one REFINE is 1024 clocks**, and the anytime budget becomes a clock
count. The `en` input freezes the loop; while it is low the host reads the
frame through a second read port (`peek_addr`). This is SPEC's rule
"REFINE is synchronous and never waits" in hardware form: the circuit
never waits for anything, and the outside clock (the host holding `en`
high) decides how much refinement happens.

## Size

Yosys 0.33 generic synthesis (`synth -flatten`), cells:

| fraction bits of u | matches ImageValue? | datapath gates | state flip-flops | frame |
|---|---|---|---|---|
| 32 (shipped) | bit for bit | ~28,250 | 51 | 16,384 bits |
| 16 | bit for bit through 64 steps | ~13,900 | 51 | 16,384 bits |
| 12 | 1 sample in 65,536 differs (64 steps) | | | |
| 8 | 5 samples in 65,536 differ | ~9,060 | 51 | 16,384 bits |

"Datapath gates" is the total minus the frame storage. The frame
dominates: because both reads are asynchronous, synthesis builds it from
16,384 flip-flops and 32,736 multiplexers, about 63% of all cells at 32
bits. The two 76-bit squarers are most of the rest. `samplerModule(frac)`
builds the narrower variants; with fewer bits the circuit is still a
monotone Value, just no longer identical to the float run.

## Where the chip ends and the host begins

The line to keep as this grows:

- **On the chip: pure diagram.** A Value's state and its REFINE step:
  boxes and register-guarded traces, a pure function of (state, inputs)
  per clock. Here: the sampler, the LCG, the frame sums.
- **On the host: anything that waits, retries or decides policy.** The
  supervisor, worker restarts, lie detection, the scheduler (when to raise
  `en` and for how long, which value to refine next), and for now
  `quality()` and `current()` (they divide; the chip only exposes the
  integer sums).
- **The interface between them** is two verbs: "refine for n clocks" and
  "read state". The scheduler being a Value fits: its `refine()` is host
  code that calls the chip's.

Toward "the parts of StreetVM that run GFL, as a chip": GFL nodes
(sphere, box, union = min, translate, repeat) are boxes, so the next
step is a compiler from a GFL AST to a diagram and the same sampler loop
around it. A true distance needs a square root; an iterative square root
is itself a small REFINE loop, i.e. one more trace.

## What step 4 (a real board) would need

Not started; buying a board is a separate decision.

1. **Synchronous RAM reads.** FPGA block RAM reads on a clock edge. The
   frame's reads must be registered (read the next pixel's sum one cycle
   ahead, a two-stage pipeline). Then the 16 Kbit frame fits in a few
   small block RAMs instead of 49,000 cells.
2. **Narrower or pipelined multipliers.** The two 76-bit squarers are a
   long combinational path. 16 fraction bits halve the datapath and still
   matched for 64 steps; DSP blocks and a pipeline stage would fix timing.
3. **A link to the host** (UART or SPI) carrying `en`, `peek_addr` and
   `peek_data`, or a small soft CPU on the FPGA that runs the host side.
4. **A board choice.** Yosys reads this Verilog today, and the open
   toolchain (Yosys + nextpnr) targets Lattice iCE40 and ECP5 parts;
   Xilinx and Intel parts need their vendor tools.
