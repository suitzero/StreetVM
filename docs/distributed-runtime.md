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
- **The scheduler is a Value too.** `SchedulerValue` is one moment of a
  distributed run; its `refine()` is one synchronous scheduling step (see
  "Scheduler = Value" below). `Supervisor` is a thin event-driven face over
  it.
- **The runtime only decides where and when.** The scheduler refines the
  same program value on many workers. It never looks inside a result; what a grain means,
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
| the scheduler is a Value: a whole run via `run(scheduler, budget)` | scheduler.test.ts |
| scheduler quality never drops, through random crashes and liars | scheduler.test.ts (property) |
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

## Scheduler = Value (decided 2026-12-28)

`Value.refine()` is synchronous; a cluster is not. The two ways out were an
asynchronous form of REFINE (a new primitive in all but name) or making the
scheduler itself a Value (SPEC roadmap step 3). The human chose the second.

- `SchedulerValue.current()` is what the run knows now: the best result per
  grain, which of them are suspect, and whether the run is over.
- `quality()` is the level coverage of those results. A grain enters once
  and is only replaced, never removed, so quality never drops — including
  the moment a liar is caught: its results stay visible, marked suspect,
  until the redo replaces them (anytime: never blank). Tested as a property
  over random crashes and liars.
- `refine()` is one scheduling step: take in the messages that arrived,
  notice dead workers, restart, hedge, hand out grains. It never waits.
  Cost 1 per step, so a budget is a number of scheduling steps; cost 0 once
  the run is over.
- **Asynchrony is the substrate's clock, not the VM's.** Messages wait in a
  mailbox until the next refine. `run(value, budget)` drives a scheduler
  whose workers answer synchronously (`syncPort`): a whole distributed run,
  crashes and liars included, with no event loop. `drive()` drives it on a
  timer and on every arriving message; it only decides *when* to refine.
- **Linear values.** Each `SchedulerValue` is an immutable snapshot, but the
  workers behind it are real, so a run has one timeline: refining an older
  moment throws.
- `program(grain)` turns any moment into the plain `GrainTreeValue` of its
  trusted results, which one machine can finish.

So the VM still has three primitives, and the runtime is written in them:
the program is COMPOSE over grains, the scheduler is a VALUE, and both move
only by REFINE.

### The honest limit of a sampled health clause

The property test found it: a liar that changes a small share of a result
can pass every spot check until the run ends, and then its wrong grains stay
in the final result. The guarantee is therefore: **exact if there was no liar,
or once the liar is caught** (then everything it delivered is redone). More
checks per grain shorten the window; only checking every value closes it.

## A bad network (checked 2026-12-30)

The candidate from 2026-12-29 was to merge REFINE results as a join
(commutative, associative, idempotent, as in CRDTs), so late, reordered or
repeated worker results always end in the same answer. The rule for adding
anything is that a workload must need it, so first the runtime was put behind
a bad network (`network.test.ts`): replies held back at random (up to 80% per
step, so some arrive dozens of steps late), delivered in shuffled order,
delivered twice (up to half of them), and still delivered after the worker
that sent them was stopped. Two kernels (the disc, pixels on a quadtree; the
area, numbers on a binary tree), with liars and crashes mixed in, 80 random
runs each.

- **Nothing needed building.** Every run finished, quality never dropped, and
  whenever the run was ok and any liar was caught, every grain was bit for bit
  the one-machine result. The runtime already is the join the candidate asked
  for, for this kind of grain: a grain's result is a pure function of its
  path, so all copies are equal; the first accepted copy wins and later ones
  are dropped (idempotent); grains are independent, so order and grouping
  cannot matter; and a fenced worker's late replies are dropped at the door.
- **What a slow network costs is time, not answers.** With three workers and
  a 100 ms silence limit, holding each reply back with probability 0.3, 0.6,
  0.8 and 0.9 per step took the disc from 18 steps to 25, 44, 89 and 173 (the
  area from 25 to 36, 62, 123, 247), with the same 85 (127) grain sends and no
  worker wrongly declared dead in 20 runs per row: heartbeats held back pile
  up and some always get through.
- **When the join would be needed:** grains whose copies can differ and still
  both be right — a kernel seeded per worker instead of per path, or a grain
  that sends progressively better partial results. Then "first copy wins"
  stops being a merge, and summing partial results double counts a repeated
  message. Kept as the candidate, with that as the trigger.

## Dataflow grains (2026-12-30)

A tree grain is a pure function of its path; the tree only orders the work.
Two workloads needed more: a bottom-up sum (a node adds its two children's
sums) and a layer chain (every block of a layer reads every block of the layer
before, as in model inference; GFL's tensor supervisor is the third). Option
`graph` (`graph.ts`) makes a run a dataflow graph: each grain lists the grains
it reads.

- **Order.** A grain is sent only after every grain it reads is done. Ranks
  (longest input chain) replace levels: the ready queues, `levelAt`, and
  quality (share of each rank done, summed) all use them, so a tree is just
  the graph where a grain reads its parent, and every tree test passes
  unchanged.
- **Inputs.** Before sending a grain, the scheduler sends the worker each
  input it does not already hold (`{type:'input'}`, tracked per worker and per
  result version). The grain function gets `input(dep)`, which throws for
  anything it did not declare. Sent once per worker per result: in a 4-layer
  chain of 16 grains with 3 workers, 36 input messages, against 48 if inputs
  rode with every grain and 48 if every result went to every worker (128 with
  8 workers). A sum tree reads each result once, so it sends exactly 62 for
  63 grains.
- **Taking back.** A caught liar's results are taken back as before, and now
  also everything computed from them, transitively: done grains become
  suspect and wait again, running ones lose their attempts (answers computed
  from old inputs are dropped), ready ones leave the queue. Workers holding an
  old copy get the new one before their next grain that reads it. The check
  receives the trusted inputs, so it can verify a grain against what it read.
- **Tests** (`dataflow.test.ts`, both workloads): same bits as the
  single-machine `GrainGraphValue`; 60 random runs each with liars and crashes
  where quality never drops, no worker is ever asked for a grain before its
  inputs, and the answer is exact once the liar is caught. With the
  taking-back of downstream grains switched off, both properties fail.
- **Steps.** With enough workers a run takes about one step per rank (layer
  chain: 5 steps for 4 ranks), so ranks run back to back with no barrier
  beyond the inputs themselves.

- **First real use (GFL's tensor programs) found two slow spots.** Inputs
  waited in the worker's queue for a timer turn each (about 1 ms), so a grain
  reading 30 grains waited 30 ms: 3 workers took 947 ms on GFL's tiny language
  model against 330 ms for GFL's own supervisor. Inputs now take effect on
  arrival (an input that replaces a redone result may overtake a queued grain
  that read the old one; that attempt was already taken back). And an option
  passed as `undefined` replaced its default, so GFL forwarding its own
  optional settings gave an unlimited window, a 1 ms heartbeat and no silence
  limit; undefined now keeps the default. After both: 772, 448, 337 and 297 ms
  on 1 to 4 workers, same as GFL's own (772, 438, 330, 286); a killed worker
  costs 497 ms instead of 762, because hedging redoes its grains before the
  400 ms silence limit.

## Suspect before dead (2026-12-30)

GFL's depth batch lost one to six workers per run on its largest game (148,000 positions, 768 moves): a garbage collection or a heavy step kept a worker quiet past `deadAfterMs`, and the supervisor killed it, though it was busy, not dead. Killing a slow worker is expensive there, because the worker holds the explored game for that game's other grains, and its replacement explores it again.

A worker silent for `deadAfterMs` is now first **suspected**: it gets no new grains, and its running grains are sent to other workers (first answer wins, as with hedging), but it keeps running. If it speaks again it is back (`recovered`), with whatever it holds. Only when it stays silent for `fenceAfterMs` is it declared dead, fenced and replaced. The default `fenceAfterMs` equals `deadAfterMs`, the old behaviour; a caller whose workers keep state worth keeping sets it higher. Stats count `suspected` and `recovered`, and events say `suspect` and `recovered`. Tests: a worker whose messages are held back for a while is suspected and comes back with no death and the same pictures bit for bit; a crashed worker is still suspected, fenced after `fenceAfterMs` and replaced. A bug came with it, found by GFL's 27-game remeasure ending with one result missing: a grain put back while the suspected worker still ran it could be finished by that worker and then sent again, which marked it running, counted it done twice and ended the run one grain early. The queue now drops grains that are no longer ready, and a test with one worker reproduces it (84 of 85 grains before the fix). In GFL's depth batch, with `fenceAfterMs` at a minute, 24 games went from 445 s with one lost worker to 384 s with none (one worker was quiet for a while and came back), every score identical.

## No timer between grains (2026-12-31)

A worker runs its queued grains one at a time and yields between them, so heartbeats and faults get a turn. It yielded with `setTimeout(f, 0)`, which waits at least a millisecond. GFL's tensor VM found the cost: a loss over a million rows, split into 245 grains of 16 elements, took 360 ms on one worker against 40 ms on one thread, and the time fell to 74 ms when the same work came in 4 grains. The worker now yields with `setImmediate` where it exists (Node, Bun), which lets timers and messages run but does not wait. Same run: 360 ms to 68 ms on one worker; a 4,194,304-term sum on one worker 119 ms to 42 ms. Grains that take seconds, like GFL's depth batch, do not notice.

## Linear in the grains (2026-12-31)

A GFL tensor program with a tensor of 24,000 one-element grains and four sums that each read 6,000 of them took 145 seconds on four workers, against 1.1 seconds on one thread. Three things grew with the square of the grains. Every scheduling step built the new `SchedulerValue` with a copy of every result so far, so a moment of the run could be inspected later; the core now keeps a journal of accepted and suspect results, and a moment remembers only how long the journal was and rebuilds its view the first time someone asks. Every finished grain rescanned all the inputs of each grain that reads it; each grain now counts its inputs that are not done, kept up to date when a grain finishes or is taken back. And a check's input lookup searched the list of reads for every input it read; it uses a set. The rendezvous owner of a grain is also cached until the live workers change. The same program: 145 s to 1.8 s on four workers, 1.1 s on one. A test runs one grain that reads 12,000 others.

Then the queues. A level's ready grains were an array, and a worker that took the first grain it owned spliced it out of the middle; a queue is now an array with a moving front, a taken grain's slot is cleared, and each entry carries the ticket it was queued with, so an entry whose grain was queued again or taken back is simply dead (no search to remove it). Two more costs showed in the profile: the owner cache rebuilt its key for every one of the up to 256 grains a worker looks at, and a worker that owned none of them looked again on every round of the same dispatch. The same tensor program: 1.6 s to 1.0 s on four workers (0.9 s on one); four times larger, 96,100 grains, 9.4 s to 6.3 s.

## Open questions (not decided here)

- **Scheduler policy as refinement.** Today a step's policy (coarsest first,
  owners first, then steal) is fixed. With the scheduler a Value, a better
  policy can be a better refinement of it, chosen by gain/cost like
  `CompositeValue` chooses which child to refine.

## Who uses it

GFL runs three kinds of grains on this runtime, all through the same
`Supervisor`: picture tiles in levels (the anytime VM), tensor slices as a
dataflow graph (GFL's tensor VM, moved here on 2026-12-30 with the same
speed as its own supervisor), and since 2026-12-30 whole game-depth
measurements as a graph with no edges (`gfl rules depth a.gfl b.gfl ...
--workers N`). The first and last both met the same limit: a grain blocks
its thread, and with it the heartbeat timer, so a grain had to finish
within `deadAfterMs`. Grains now get a third argument, `beat`, which a long
grain calls as often as it likes; it sends a heartbeat when one is due and
otherwise costs a clock read. The depth batch's grains run ten seconds and
more under a two-second `deadAfterMs`.

## What it is not yet

Same limits as the GFL prototype: workers are threads (or functions in
tests), not machines; the supervisor is a single point of failure; the
failure detector cannot tell slow from dead (a grain that calls `beat`
helps it, and `fenceAfterMs` keeps a slow worker alive while its grains run elsewhere). Placement buys caching only where a kernel keeps something
between grains: GFL's depth batch keys a game's grains to one worker, which
explores the game once for all of them (190 s to 144 s for fifteen designs).
