# src/runtime — the ANYTIME RUNTIME layer

Budget, scheduling, distribution, parallelism. Not VM instructions: this
layer only calls the VM's primitives and never reaches into a value's
representation.

- `run.ts` — `run(value, budget)`: refine until the budget is spent.
- `distributed/` — refine a tree of grains (`GrainTreeValue`) on workers
  that may crash, stall or lie, with a bit-identical final result. The
  scheduler doing it is itself a Value (`SchedulerValue`): one `refine()` is
  one scheduling step. See
  [docs/distributed-runtime.md](../../docs/distributed-runtime.md).
