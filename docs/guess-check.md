# Guess, check, refine: three systems on one Value

December 2026. Code: `src/examples/guess-check/`.

## The question

Caches, branch predictors and LLM agents all do the same thing: give an
answer before it is known to be right, check it against something outside,
and keep or fix it. If that is really one machine, the unit of computing
could be (guesser, checker, refine budget) instead of a function. The test:
write all three on StreetVM's `Value` (VALUE / REFINE, nothing added) and see
whether they come out short and in the same shape, or only fit by forcing.

## Verdict

All three fit `Value<T>` unchanged, with no fourth primitive, in 35 to 45
lines each, and their `refine()` bodies have the same four beats. That passes
the test, but the test is weak: π and progressive images fit the same
interface too, so fitting `Value` alone says little. Two sharper things came
out of writing them, and they are the real result:

1. **The guess is a bet on cost, never on the answer.** In all three, how
   good the guess was changes how much budget the right answer takes, not
   what the answer is. Cache: an unchanged body costs a version check (1),
   a changed one a fetch (11). Branch: a right guess costs 1 cycle, a wrong
   one 11. Solver: a close model answer passes in fewer judge calls.
2. **Checkers come in two kinds.** A cache's origin and a CPU's branch unit
   hand back the truth, so a miss is fixed in one step at a fixed price;
   speculation there buys latency. A judge hands back only a score, so a miss
   starts a search whose length depends on how close the guess was;
   speculation there buys a starting point. The unit is (guesser, checker,
   budget), but the checker needs a type: **oracle** (returns the truth,
   late) or **judge** (returns a score, now).

## Line counts

Non-blank, non-comment lines.

| Example | Value code | `refine()` | Test |
|---|---|---|---|
| Cache (`cache.ts`) | 35 | 10 | 56 |
| Branch predictor (`branch.ts`) | 45 | 13 | 47 |
| LLM solver (`solver.ts`) | 42 (+11 for a seeded stand-in model) | 12 | 50 |

## Side by side

| | Cache | Branch predictor | LLM solver |
|---|---|---|---|
| VALUE (guess) | body we hold | committed outcomes + predicted path | model's answer |
| REFINE (check) | ask origin's version | next branch executes | one judge call |
| checker returns | the truth (version, body) | the truth (outcome) | a score |
| on a miss | fetch the body | squash, re-predict | keep the old answer, move the search |
| `quality()` | last time known true | branches committed | best judge score (2 = pass) |
| `cost` | 1 check, 10 more to fetch | 1 cycle, 10 more to flush | 1 per judge call |
| done | confirmed at the current clock | trace ends | pass, or step too small |

## The shared skeleton

Every `refine()` is the same four lines:

```ts
refine() {
  if (nothing left to check) return { value: this, cost: 0 };
  const verdict = askTheOutsideOnce();          // origin / branch unit / judge
  const next = verdict.ok ? keep() : fix();      // keep the guess, or replace it
  return { value: new This(next), cost: priceOfTheAsk(verdict) };
}
```

I did not extract this into a helper class. The solver has to remember where
its search is even when a trial fails, so "keep the best" cannot be enforced
by a generic wrapper without the wrapper also carrying each example's search
state; a helper would add lines, not remove them.

## Measured (from the tests)

- **Branch, 80 branches:** an 8-iteration loop run 10 times costs 190
  cycles (11 misses, about one per loop exit); 80 coin flips cost 500 (42
  misses). With 200 cycles, the loop commits 87 branches, the coin flips 35.
- **Solver, 20 seeded tasks, 6 numbers, pass = all within 0.05:** passes at
  0 / 20 / 100 / 400 judge calls are 0 / 0 / 10 / 20, never more than 141
  calls needed.
- **Cache:** budget 0 returns the stale body, budget 11 the fresh one; an
  unchanged body is confirmed with no fetch.

## Where the primitive fell short

Nothing needed a fourth primitive. Three things are worth a decision:

1. **The price is known only after paying.** `refine()` does the work, then
   reports its cost, and `run()` throws the step away if the cost is over the
   budget. A cache step that turns into a fetch is performed, then discarded:
   the test `pays for a fetch that run() then throws away` shows it. Harmless
   for π (cheap steps), wasteful when one step is a network fetch or an LLM
   call. Options: a cost estimate before `refine()`, or `run()` keeping a step
   it has already paid for. Not a new primitive either way.
2. **Quality against a moving truth.** A cache's truth changes while you hold
   it. Monotone quality can only be "the last moment it was known true", not
   "how wrong it is now", and the value has to read the outside clock
   (`origin.now()`) inside `refine()`. That fits SPEC (REFINE reads what has
   arrived and never waits), but it means quality is relative to a clock the
   VM does not own. This belongs to the World layer.
3. **Budgets in different units.** The three spend check units, cycles and
   judge calls. Each runs fine alone; putting a cache read and a solver under
   one `COMPOSE` needs a common price for a step (time, or money). This is the
   same open question as COMPOSE's quality rule.

## Run

```sh
npx vitest run src/examples
```
