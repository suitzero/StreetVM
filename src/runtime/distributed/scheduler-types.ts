/** What a distributed run is given (options) and what it reports (stats, events, views). */
import type { WorkerPort } from './protocol.js';
import type { Path } from './tree.js';
import type { GrainGraph } from './graph.js';

export interface SchedulerOptions<S, R> {
  /** The program, sent to every worker. */
  spec: S;
  /** Levels of the grain tree; the last level is the exact answer. Not used with `graph`. */
  levels?: number;
  /**
   * A dataflow program instead of a tree: grains with inputs (see
   * `graph.ts`). A grain is sent once every grain it reads is done, its
   * worker receives those results first, and a result taken back takes back
   * everything computed from it. Levels become ranks.
   */
  graph?: GrainGraph;
  arity?: number;
  /** Skip the levels before this one (no anytime). Used to measure what the coarse levels cost. */
  firstLevel?: number;
  workers: number;
  spawn: (id: number) => WorkerPort<S, R>;
  /**
   * The program's health clause: does this result look right? Typically
   * recomputes a few random samples of it and compares exactly. Without it
   * every result is accepted.
   */
  check?: (path: Path, result: R, random: () => number, input: (dep: Path) => R) => boolean;
  /** Grains sent to one worker before it answers. */
  window?: number;
  /** Path digits that decide placement (arity^digits placement keys). */
  placementDigits?: number;
  heartbeatMs?: number;
  deadAfterMs?: number;
  /**
   * A worker silent for `deadAfterMs` is first only suspected: it gets no new grains and its running
   * grains are sent to other workers, but it keeps running, so a slow worker (a long garbage
   * collection, an overloaded machine) that speaks again is back without losing what it holds.
   * Silent for `fenceAfterMs` it is declared dead. The default, `deadAfterMs`, fences at once.
   */
  fenceAfterMs?: number;
  startupMs?: number;
  restart?: boolean;
  restartDelayMs?: number;
  maxRestarts?: number;
  hedge?: boolean;
  hedgeFactor?: number;
  hedgeMinMs?: number;
  now?: () => number;
  random?: () => number;
}

export type DeathReason = 'silent' | 'failed-check' | 'error' | 'startup';

export interface SchedulerStats {
  ok: boolean;
  grains: number;
  levels: number;
  /** Milliseconds from start until each level (rank, for a graph) was complete. */
  levelAt: number[];
  doneAt: number;
  /** Scheduling steps taken (refines). */
  steps: number;
  /** Grain messages sent, duplicates and retries included. */
  attempts: number;
  /** Results that arrived after another copy had already finished. */
  wasted: number;
  /** Grains finished on the worker that owns them by placement (a caught liar's grains are taken back out). */
  local: number;
  rejected: number;
  deaths: { worker: number; reason: DeathReason; at: number; reissued: number; redone: number }[];
  restarts: number;
  hedges: number;
  /** Workers suspected after `deadAfterMs` of silence, and those that spoke again before `fenceAfterMs`. */
  suspected: number;
  recovered: number;
  /** Results that went through `check`. */
  checks: number;
  /** Results sent to workers as inputs (dataflow graphs). */
  inputsSent: number;
  /** Grains taken back because a grain they read was taken back (dataflow graphs). */
  downstream: number;
  /** Grains finished per worker id, counting only results still accepted. */
  perWorker: Record<number, number>;
}

export type SchedulerEvent<R> =
  | { kind: 'spawn'; worker: number; at: number }
  | { kind: 'ready'; worker: number; at: number; ms: number }
  | { kind: 'grain'; path: Path; result: R; worker: number; ms: number; at: number; local: boolean }
  | { kind: 'level'; level: number; at: number }
  | { kind: 'rejected'; worker: number; path: Path; at: number }
  | { kind: 'dead'; worker: number; reason: DeathReason; reissued: number; redone: number; at: number }
  | { kind: 'hedge'; path: Path; from: number; to: number; at: number }
  | { kind: 'suspect'; worker: number; resent: number; at: number }
  | { kind: 'recovered'; worker: number; silentMs: number; at: number }
  | { kind: 'done'; stats: SchedulerStats; at: number }
  | { kind: 'stalled'; at: number };

/** What a moment of a run knows. */
export interface SchedulerView<R> {
  /** Best result per grain so far, suspect ones included until replaced. */
  results: ReadonlyMap<Path, R>;
  /** Grains whose result came from a worker since caught lying; being redone. */
  suspect: ReadonlySet<Path>;
  /** Milliseconds since the run started. */
  at: number;
  done: boolean;
  /** Every grain computed and trusted. */
  ok: boolean;
}
