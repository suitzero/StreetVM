/**
 * The distributed anytime runtime with an event-driven face: start it, listen
 * to its events, await the end. Underneath it is a `SchedulerValue` (see
 * `scheduler.ts`) refined by `drive()`: every decision is one synchronous
 * `refine()` of the scheduler, and the event loop only says when.
 *
 * - Order: a grain becomes ready when its parent is done (a tree) or every
 *   grain it reads is done (a dataflow graph), and the coarsest ready level
 *   (lowest rank) goes first, with no global barrier.
 * - Placement: a grain's owner is the rendezvous hash of its first digits
 *   over the live workers. Owners take their own grains first, idle workers
 *   steal the rest: placement is a preference, never a wait.
 * - Failure detection: workers send heartbeats. A worker silent for
 *   `deadAfterMs` is declared dead, fenced (terminated, later messages
 *   ignored) and its grains go back to the front of the queue. Like an OTP
 *   one_for_one supervisor, a replacement is started, up to `maxRestarts`.
 * - Health clause: every result goes through the program's `check`. A worker
 *   whose result fails is treated as crashed ("let it crash"), and every
 *   grain it delivered before is redone, since it may have lied then too.
 * - Stragglers: a grain running for `hedgeFactor` times the usual turnaround
 *   is also sent to an idle worker; the first answer wins.
 */
import type { FaultMode } from './protocol.js';
import {
  SchedulerValue, drive, type SchedulerEvent, type SchedulerOptions, type SchedulerStats,
} from './scheduler.js';
import type { GrainFn, GrainTreeValue, Path } from './tree.js';
import type { GrainGraphValue } from './graph.js';

export interface SupervisorOptions<S, R> extends SchedulerOptions<S, R> {
  /** Scheduling steps between messages, in milliseconds. */
  tickMs?: number;
}

export type SupervisorStats = SchedulerStats;
export type SupervisorEvent<R> = SchedulerEvent<R>;
export type { DeathReason } from './scheduler.js';

export class Supervisor<S, R> {
  readonly levels: number;
  readonly arity: number;
  readonly stats: SupervisorStats;
  private readonly start: SchedulerValue<S, R>;
  private readonly tickMs: number;
  private driver: ReturnType<typeof drive<S, R>> | null = null;

  constructor(options: SupervisorOptions<S, R>) {
    const { tickMs = 20, ...rest } = options;
    this.start = SchedulerValue.start(rest);
    this.tickMs = tickMs;
    this.levels = this.start.core.levels;
    this.arity = this.start.core.arity;
    this.stats = this.start.core.stats;
  }

  private get core() {
    return this.start.core;
  }

  on(listener: (event: SupervisorEvent<R>) => void): void {
    this.core.on(listener);
  }

  /** Milliseconds since `run` started. */
  elapsed(): number {
    return this.core.elapsed();
  }

  run(): Promise<SupervisorStats> {
    this.driver = drive(this.start, { tickMs: this.tickMs });
    return this.driver.done.then(() => this.stats);
  }

  /** Stops everything without finishing. */
  stop(): void {
    if (this.driver) this.driver.stop();
    else this.core.stop();
  }

  /** The run as it stands, as a Value (the scheduler itself). */
  scheduler(): SchedulerValue<S, R> {
    return this.driver?.latest() ?? this.start;
  }

  /** Trusted results so far: a caught liar's grains are left out until redone. */
  accepted(): ReadonlyMap<Path, R> {
    return this.core.trusted();
  }

  /**
   * The trusted results so far as a plain single-machine value: stop the
   * cluster at any moment and keep refining the same program on one machine.
   */
  snapshot(grain: GrainFn<R>): GrainTreeValue<R> | GrainGraphValue<R> {
    return new SchedulerValue(this.core).program(grain);
  }

  liveWorkers(): number[] {
    return this.core.liveWorkers();
  }

  workerStates(): { id: number; state: 'starting' | 'ready' | 'suspect' | 'dead'; inflight: number; done: number }[] {
    return this.core.workerStates();
  }

  inflight(worker: number): number {
    return this.core.inflight(worker);
  }

  /** Crash a worker the way a machine crashes: nobody tells the supervisor. */
  crash(worker: number): void {
    this.core.crash(worker);
  }

  /** Fault injection for experiments and demos. */
  setFault(worker: number, mode: FaultMode, amount: number): void {
    this.core.setFault(worker, mode, amount);
  }
}
