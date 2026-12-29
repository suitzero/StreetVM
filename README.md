# StreetVM — Anytime VM (Track B)

A minimal compute model: **VALUE / REFINE / COMPOSE**.

Computation is the act of reducing uncertainty — every program is
`estimate → refine → refine → …`, and resources > 0 always yields a
result. The VM knows nothing about CPUs, GPUs, networks, or machine
count; hardware (GPU today, photonics tomorrow) implements the VM's
contract.

See [SPEC.md](SPEC.md) — the source of truth.

**Track B** of a two-track design experiment: here `refine()` lives inside
`Value` per the original SPEC. Track A (`suitzero/vm`) uses separate
Value/Refiner objects. Same task list ([TASKS.md](TASKS.md)), both tracks.

## Layout

- `src/vm/` — the three primitives. Substrate-agnostic core.
- `src/experiments/` — π digits and progressive image rendering on the identical interface.
- `src/runtime/` — budget (`run`) and the distributed runtime: grain trees on workers that may crash, stall or lie ([design note](docs/distributed-runtime.md)).
- `src/world/` — first slice of World = Value.
- `src/circuit/` — string diagrams → Verilog: a REFINE loop as a circuit, checked bit for bit in Icarus Verilog and Verilator ([note](docs/circuit.md)).
- `src/examples/guess-check/` — a cache, a branch predictor and an LLM solver on the same Value ([result](docs/guess-check.md)).

## Develop

```sh
npm install
npm test        # vitest, headless
npm run build   # typecheck + build
```

## Status

v0.2 — core (Tasks 1–8) done; distributed runtime, first slice (Task 9); the scheduler is a Value (Task 10). Used by [GFL](https://github.com/suitzero/gfl) for its anytime renderer.

Use from another project: `npm install github:suitzero/StreetVM` (builds on install), then `import { Supervisor, GrainTreeValue } from '@suitzero/anytime-vm'`.
