# Distributed anytime runtime (first slice)

December 2026. Code: `src/runtime/distributed/`. Moved here from the GFL
shader compiler (suitzero/gfl, `src/vm/`, PRs #45 and #46), where it was
built first as a prototype for one workload. GFL now runs on this code.

## What it is

The ANYTIME RUNTIME layer of SPEC.md, for one shape of program: a tree of
small pure computations ("grains"), named by tree paths.

- **The program is a Value.** `GrainTreeValue` is COMPOSE over a tree:
  `current()` is the grains computed so far, `quality()` is the share of
  each level computed, summed (a finished tree of L levels has quality L),
  and `refine()` computes the next grain, coarsest level first, cost 1.
  `run(value, budget)` drives it unchanged.
- **The runtime only decides where and when.** `Supervisor` refines the same
  value on many workers. It never looks inside a result; what a grain means,
  and how to check one, belongs to the program's kernel.
- **One name for what, how precise and where.** A path's digits pick the
  part of the problem, its length is the level of detail, and its first
  digits pick the worker by rendezvous hashing (no central table; when a
  worker leaves, only its keys move).

The guarantee, tested: whatever the workers do (crash, lie, stall), the
supervisor's final results equal `run(new GrainTreeValue(grain, …),
Infinity).current()`, bit for bit.

## Mapping from SPEC

| SPEC | here |
|---|---|
| VALUE | `GrainTreeValue`; each grain is a one-step value (unknown → exact) |
| REFINE | computing one more grain; deeper level = finer estimate |
| COMPOSE | the tree itself; parallelism comes from its shape, not from a split/join instruction |
| budget | `run(value, budget)` locally; wall time and worker count in the supervisor |
| scheduling | coarsest ready level first; a child waits for its parent |
| distribution | rendezvous placement with stealing, heartbeats, OTP-style restart, health clause, hedging |

No fourth primitive was needed.

## Guarantees carried over from GFL, now tests here

`src/runtime/distributed/distributed.test.ts`, with two kernels that share
nothing (a quadtree picture of a disc, and a binary tree of interval sums
that converges to pi):

| guarantee | test |
|---|---|
| distributed result = single-machine result, bit for bit | "computes the same results as one machine" (picture and numbers) |
| a crashed worker is noticed by missing heartbeats and its grains move | "survives a worker that crashes without a word" |
| a dead worker is replaced (one_for_one) | "restarts a crashed worker" |
| a liar is caught by the program's health clause, and everything it delivered is redone | "catches a worker that lies on every result", "… lies a little" |
| without the clause a liar's results go through | "without a health clause a liar goes through" |
| no live workers and no restarts: the run ends, it does not hang | "stalls, without hanging" |
| a straggler's grain is also sent to an idle worker | "hedges a straggler" |
| stop at any moment and keep going on one machine | "can stop at any moment and hand over a Value" |
| `quality(refine(v)) >= quality(v)` for any tree shape | property test (fast-check) |

## Where GFL's version and the SPEC disagreed, and what was done

1. **The runtime read pixels.** GFL's supervisor did its spot checks by
   rendering pixels itself. SPEC says the runtime "may never reach into a
   value's representation", so the check is now the program's: an optional
   `check(path, result, random)` the caller passes in. GFL's check redraws
   k random pixels, exactly as before.
2. **The grain tree was not a Value.** In GFL the anytime picture existed
   only as a stream of events. Here the program is a `GrainTreeValue`, and
   the distributed run is just a faster way to refine it. This gives the
   bit-identical guarantee a precise meaning (equal to `run(value,
   Infinity)`), and `snapshot()` turns a run, at any moment, back into a
   Value that one machine can finish.
3. **Quality after a caught liar.** GFL keeps a liar's pixels on screen until
   they are redone (never blank). That is a display choice and stays in GFL.
   Here `accepted()` and `snapshot()` drop a caught liar's results at once,
   so a snapshot's quality can be lower than an earlier snapshot's. That does
   not break the core invariant, which is about `refine()`: a snapshot is a
   new value built from what is trusted, not a refinement of the old one.
4. **Pixel-specific pieces stayed in GFL**: tile rectangles, picture sizes,
   the scene cache, painting. StreetVM's tree knows paths and arity only, so
   octrees (arity 8) and binary trees (arity 2) work too.

## Open questions (not decided here)

- **Async refinement.** `Value.refine()` is synchronous; a cluster is not.
  The supervisor therefore has its own `run(): Promise`, events and
  `snapshot()`. Whether REFINE should allow an asynchronous form, or whether
  this is exactly the roadmap's `Scheduler = Value`, is an architecture
  decision for the human.
- **Dependencies beyond the tree.** A grain waits only for its parent. Model
  inference (layer L+1 needs layer L) needs a dataflow order; GFL has a
  second supervisor for tensors (`src/tensor/vm.ts`) that does this and has
  not moved yet.

## What it is not yet

Same limits as the GFL prototype: workers are threads (or functions in
tests), not machines; the supervisor is a single point of failure; the
failure detector cannot tell slow from dead; placement buys no caching yet.
