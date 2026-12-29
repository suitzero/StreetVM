import { describe, it, expect } from 'vitest';
import { run } from '../../runtime/run.js';
import { SolverAnswer, modelGuess, type Judge } from './solver.js';

/** Sees the hidden target, says only how close an answer is. Pass: every number within `tol`. */
function judge(target: readonly number[], tol = 0.05) {
  const j = { calls: 0 };
  const port: Judge = {
    score(a) {
      j.calls++;
      const err = Math.max(...a.map((x, i) => Math.abs(x - target[i])));
      return { score: 1 / (1 + err), pass: err <= tol };
    },
  };
  return { j, port };
}

const target = [1.2, -0.7, 3.1, 0.4, 2.2, -1.5];

describe('SolverAnswer: model answer as VALUE, judge call as REFINE', () => {
  it('quality never falls, one judge call per step', () => {
    const { j, port } = judge(target);
    let v = SolverAnswer.start(port, modelGuess(target, 0.6, 1));
    for (let i = 0; i < 300; i++) {
      const q = v.quality();
      const calls = j.calls;
      const r = v.refine();
      v = r.value as SolverAnswer;
      expect(v.quality()).toBeGreaterThanOrEqual(q);
      expect(j.calls - calls).toBe(r.cost);
      if (r.cost === 0) break;
    }
  });

  it('more judge calls pass more tasks (a budget ladder)', () => {
    const passes = (budget: number) =>
      Array.from({ length: 20 }, (_, seed) => {
        const { port } = judge(target);
        return run(SolverAnswer.start(port, modelGuess(target, 0.6, seed)), budget).quality() >= 2;
      }).filter(Boolean).length;
    const ladder = [0, 20, 100, 400].map(passes);
    for (let k = 1; k < ladder.length; k++) expect(ladder[k]).toBeGreaterThanOrEqual(ladder[k - 1]);
    expect(ladder[3]).toBe(20);
    expect(ladder[0]).toBeLessThan(ladder[3]);
  });

  it('a good guess makes the search cheap', () => {
    const callsToPass = (noise: number) => {
      const { j, port } = judge(target);
      run(SolverAnswer.start(port, modelGuess(target, noise, 3)), 5000);
      return j.calls;
    };
    expect(callsToPass(0.1)).toBeLessThan(callsToPass(2));
  });
});
