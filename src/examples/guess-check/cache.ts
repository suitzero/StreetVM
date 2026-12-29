/**
 * A cache read as a Value: the stale answer now, a check against the origin
 * as one REFINE.
 *
 * - VALUE (the guess): the body we already hold, maybe out of date.
 * - REFINE (the check): ask the origin for its version. Same version: the
 *   guess was right, and only its confirmation time moves. Different: fetch
 *   the new body (the fix). Either way one step.
 * - quality(): the last moment the body was known true. It never falls, so
 *   quality(refine(V)) >= quality(V) holds. It does not measure how wrong the
 *   body is now: nobody can know that without asking the origin.
 * - cost: a version check is cheap, a fetch is expensive, so the budget
 *   decides whether you get the stale body or the fresh one.
 */
import type { Value } from '../../vm/value.js';

/** The truth, which moves while we hold our copy. */
export interface Origin<T> {
  now(): number;
  version(): number;
  read(): { body: T; version: number };
}

export interface CacheCosts {
  validate: number;
  fetch: number;
}

export class CachedRead<T> implements Value<T> {
  constructor(
    private readonly origin: Origin<T>,
    private readonly body: T,
    private readonly version: number,
    private readonly confirmedAt: number,
    private readonly costs: CacheCosts = { validate: 1, fetch: 10 },
  ) {}

  current(): T {
    return this.body;
  }

  quality(): number {
    return this.confirmedAt;
  }

  refine(): { value: Value<T>; cost: number } {
    const now = this.origin.now();
    if (now <= this.confirmedAt) return { value: this, cost: 0 };
    const { origin, costs } = this;
    if (origin.version() === this.version) {
      return { value: new CachedRead(origin, this.body, this.version, now, costs), cost: costs.validate };
    }
    const fresh = origin.read();
    return { value: new CachedRead(origin, fresh.body, fresh.version, now, costs), cost: costs.validate + costs.fetch };
  }
}
