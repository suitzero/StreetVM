/**
 * Messages between the supervisor and a worker. Plain data, so they cross
 * any channel that copies structured data: a Node worker thread, a browser
 * Web Worker, a function call in tests, and later a socket.
 */
import type { Path } from './tree.js';

export type FaultMode = 'none' | 'lie' | 'slow';

/** Supervisor to worker. */
export type ToWorker<S, R = unknown> =
  | { type: 'program'; spec: S; heartbeatMs: number }
  /** A finished grain another grain reads (dataflow graphs). Sent before the first grain that needs it, and again if it is redone. */
  | { type: 'input'; path: Path; result: R }
  | { type: 'grain'; id: number; path: Path }
  /** Experiments only: lie about a share of each result, or do every grain `amount` times. */
  | { type: 'fault'; mode: FaultMode; amount: number };

/** Worker to supervisor. */
export type FromWorker<R> =
  | { type: 'ready'; ms: number }
  | { type: 'beat' }
  | { type: 'done'; id: number; path: Path; result: R; ms: number }
  | { type: 'error'; id: number; message: string };

/** A worker as the supervisor sees it: a message channel it can cut. */
export interface WorkerPort<S, R> {
  post(msg: ToWorker<S, R>): void;
  onMessage(handler: (msg: FromWorker<R>) => void): void;
  /** Stops the worker. Used to fence a worker declared dead, and to crash one in experiments. */
  terminate(): void;
}
