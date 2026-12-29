/**
 * The GFL solver as a Value: a model's answer as the guess, one judge call as
 * one REFINE. A small stand-in for gfl src/relational/refine.ts: the scene is
 * a list of numbers, the model is the target plus noise, and the judge sees
 * the hidden target but only says how close an answer is.
 *
 * - VALUE (the guess): the model's answer.
 * - REFINE (the check): nudge one number one step up or down, ask the judge,
 *   keep the trial only if the score rose; after a sweep with no rise, halve
 *   the step. Cost 1 per judge call.
 * - quality(): the judge's score of the best answer so far, 2 once it passes.
 *   The guess only ever gets replaced by a better one, so it never falls.
 */
import type { Value } from '../../vm/value.js';

/** Says how close an answer is (1 = exact) and whether it passes. It never says what the answer is. */
export interface Judge {
  score(answer: readonly number[]): { score: number; pass: boolean };
}

interface Search {
  knob: number;
  sign: 1 | -1;
  step: number;
  improved: boolean;
}

export class SolverAnswer implements Value<readonly number[]> {
  private constructor(
    private readonly judge: Judge,
    private readonly answer: readonly number[],
    private readonly score: number,
    private readonly at: Search,
  ) {}

  /** The model's answer as the VALUE. Reading its score is one judge call. */
  static start(judge: Judge, answer: readonly number[], step = 0.5): SolverAnswer {
    return new SolverAnswer(judge, answer, SolverAnswer.grade(judge, answer), { knob: 0, sign: 1, step, improved: false });
  }

  private static grade(judge: Judge, answer: readonly number[]): number {
    const { score, pass } = judge.score(answer);
    return pass ? 2 : score;
  }

  current(): readonly number[] {
    return this.answer;
  }

  quality(): number {
    return this.score;
  }

  refine(): { value: Value<readonly number[]>; cost: number } {
    const { judge, answer, at } = this;
    if (this.score >= 2 || at.step <= 0.001 || !answer.length) return { value: this, cost: 0 };
    const trial = answer.map((x, i) => (i === at.knob ? x + at.sign * at.step : x));
    const s = SolverAnswer.grade(judge, trial);
    const better = s > this.score;
    let next: Search;
    if (!better && at.sign === 1) next = { ...at, sign: -1 };
    else if (at.knob + 1 < answer.length) next = { ...at, knob: at.knob + 1, sign: 1, improved: at.improved || better };
    else next = { knob: 0, sign: 1, step: at.improved || better ? at.step : at.step / 2, improved: false };
    return { value: new SolverAnswer(judge, better ? trial : answer, better ? s : this.score, next), cost: 1 };
  }
}

/** A seeded stand-in for the model: the target plus noise. */
export function modelGuess(target: readonly number[], noise: number, seed: number): number[] {
  let t = seed >>> 0;
  const random = () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
  return target.map((x) => x + (random() * 2 - 1) * noise);
}
