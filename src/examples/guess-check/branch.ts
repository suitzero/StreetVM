/**
 * Branch prediction as a Value: the predicted path as the guess, resolving one
 * branch (commit, or squash and re-predict) as one REFINE.
 *
 * - VALUE (the guess): the branches already resolved, plus the path the
 *   predictor guesses for the next `width` branches.
 * - REFINE (the check): the next branch executes and its real outcome is
 *   known. The predictor learns from it. A right guess commits and the
 *   speculation runs on (cost 1). A wrong guess commits the real outcome,
 *   throws away everything guessed after it and re-predicts (cost 1 + penalty).
 * - quality(): branches committed. It rises by one every step, hit or miss.
 *   A better predictor does not raise quality faster per step; it makes each
 *   step cheaper, so a cycle budget commits more branches.
 */
import type { Value } from '../../vm/value.js';

/** What the program really does: each branch's address and outcome, in order. */
export type Trace = readonly { pc: number; taken: boolean }[];

export interface Speculative {
  committed: boolean[];
  guessed: boolean[];
}

/** Two-bit saturating counters per branch address: 0-1 predict not taken, 2-3 taken. */
type Counters = ReadonlyMap<number, number>;
const predict = (c: Counters, pc: number) => (c.get(pc) ?? 1) >= 2;
const train = (c: Counters, pc: number, taken: boolean): Counters =>
  new Map(c).set(pc, Math.max(0, Math.min(3, (c.get(pc) ?? 1) + (taken ? 1 : -1))));

export class Speculation implements Value<Speculative> {
  private constructor(
    private readonly trace: Trace,
    private readonly counters: Counters,
    private readonly committed: boolean[],
    private readonly guessed: boolean[],
    private readonly width: number,
    private readonly penalty: number,
  ) {}

  static start(trace: Trace, width = 4, penalty = 10): Speculation {
    return new Speculation(trace, new Map(), [], Speculation.guess(trace, new Map(), 0, width), width, penalty);
  }

  /** The predictor's path for branches i .. i + n - 1. */
  private static guess(trace: Trace, c: Counters, i: number, n: number): boolean[] {
    return trace.slice(i, i + n).map((b) => predict(c, b.pc));
  }

  current(): Speculative {
    return { committed: this.committed, guessed: this.guessed };
  }

  quality(): number {
    return this.committed.length;
  }

  refine(): { value: Value<Speculative>; cost: number } {
    const { trace, width, penalty } = this;
    const i = this.committed.length;
    if (i >= trace.length) return { value: this, cost: 0 };
    const { pc, taken } = trace[i];
    const counters = train(this.counters, pc, taken);
    const committed = [...this.committed, taken];
    const hit = this.guessed[0] === taken;
    const guessed = hit
      ? [...this.guessed.slice(1), ...Speculation.guess(trace, counters, i + width, 1)]
      : Speculation.guess(trace, counters, i + 1, width);
    return { value: new Speculation(trace, counters, committed, guessed, width, penalty), cost: hit ? 1 : 1 + penalty };
  }
}
