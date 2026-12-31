/**
 * The worker side. Pure code with no threads of its own: give `serveWorker`
 * a way to post and a way to listen, and it runs in a Node worker thread, a
 * browser Web Worker, or (with `localPort`) in the same thread for tests.
 */
import type { FromWorker, FaultMode, ToWorker, WorkerPort } from './protocol.js';
import type { GrainFn, GrainKernel } from './tree.js';

const clock = (): number => performance.now();

/** A worker's message handler. Returns the reply, if any. */
export function createExecutor<S, R>(
  kernel: GrainKernel<S, R>,
  now: () => number = clock,
  beat?: () => void,
): (msg: ToWorker<S, R>) => FromWorker<R> | null {
  let grain: GrainFn<R> | null = null;
  // Results of other grains this worker was sent as inputs.
  const inputs = new Map<string, R>();
  const input = (dep: string): R => {
    const r = inputs.get(dep);
    if (r === undefined) throw new Error(`Input ${JSON.stringify(dep)} was not sent to this worker`);
    return r;
  };
  let fault: { mode: FaultMode; amount: number } = { mode: 'none', amount: 0 };
  let seed = 0;
  // A fixed LCG, so a lying worker lies the same way on every run.
  const random = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 8) / 0x1000000;
  };

  return (msg) => {
    if (msg.type === 'program') {
      const start = now();
      grain = kernel.load(msg.spec);
      inputs.clear();
      return { type: 'ready', ms: now() - start };
    }
    if (msg.type === 'fault') {
      fault = { mode: msg.mode, amount: msg.amount };
      return null;
    }
    if (msg.type === 'input') {
      inputs.set(msg.path, msg.result);
      return null;
    }
    if (!grain) return { type: 'error', id: msg.id, message: 'No program yet' };
    const start = now();
    try {
      let result = grain(msg.path, input, beat);
      if (fault.mode === 'slow') {
        // A slow machine: redo the same work, so the delay is real CPU time.
        for (let k = 1; k < fault.amount; k++) result = grain(msg.path, input, beat);
      }
      if (fault.mode === 'lie') {
        if (!kernel.corrupt) throw new Error('This kernel cannot lie');
        result = kernel.corrupt(result, fault.amount, random);
      }
      return { type: 'done', id: msg.id, path: msg.path, result, ms: now() - start };
    } catch (e) {
      return { type: 'error', id: msg.id, message: e instanceof Error ? e.message : String(e) };
    }
  };
}

/**
 * Answers supervisor messages and, once it has a program, sends a heartbeat
 * every `heartbeatMs`. Grains run one per task, so the heartbeat timer gets a
 * turn between them. A grain that runs longer than the supervisor's
 * `deadAfterMs` must call the `beat` it is given now and then, or the worker
 * looks dead (a timeout failure detector cannot tell slow from dead).
 */
export function serveWorker<S, R>(
  kernel: GrainKernel<S, R>,
  post: (msg: FromWorker<R>, transfer?: ArrayBuffer[]) => void,
  listen: (handler: (msg: ToWorker<S, R>) => void) => void,
  now: () => number = clock,
): () => void {
  let heartbeatMs = 0, last = -Infinity;
  const send = () => { last = now(); post({ type: 'beat' }); };
  // a heartbeat from inside a grain, when one is due
  const pulse = () => { if (heartbeatMs > 0 && now() - last >= heartbeatMs) send(); };
  const execute = createExecutor(kernel, now, pulse);
  let beat: ReturnType<typeof setInterval> | null = null;
  // Yield between grains so heartbeats and faults get a turn, but without a timer: setTimeout(0) waits at
  // least a millisecond, which on GFL's tensor VM was most of a small grain's cost (1.2 ms of each).
  const immediate = (globalThis as { setImmediate?: (f: () => void) => unknown }).setImmediate;
  const soon: (f: () => void) => void = typeof immediate === 'function' ? (f) => { immediate(f); } : (f) => { setTimeout(f, 0); };
  const queue: ToWorker<S, R>[] = [];
  let scheduled = false;
  const runNext = () => {
    scheduled = false;
    const msg = queue.shift();
    if (!msg) return;
    const reply = execute(msg);
    if (reply?.type === 'done' && kernel.transfer) post(reply, kernel.transfer(reply.result));
    else if (reply) post(reply);
    if (queue.length && !scheduled) {
      scheduled = true;
      soon(runNext);
    }
  };
  listen((msg) => {
    if (msg.type === 'program' && beat === null) {
      heartbeatMs = msg.heartbeatMs;
      beat = setInterval(send, msg.heartbeatMs);
    }
    // Faults and inputs take effect at once instead of waiting for a turn of
    // their own behind queued grains.
    // An input that replaces a redone result can overtake a queued grain that
    // read the old one; the supervisor has already taken that attempt back.
    if (msg.type === 'fault' || msg.type === 'input') {
      execute(msg);
      return;
    }
    queue.push(msg);
    if (!scheduled) {
      scheduled = true;
      soon(runNext);
    }
  });
  return () => {
    if (beat !== null) clearInterval(beat);
    beat = null;
  };
}

/** A worker in this thread, with delivery deferred like a real channel. For tests and single-machine runs. */
export function localPort<S, R>(kernel: GrainKernel<S, R>): WorkerPort<S, R> {
  let toSupervisor: ((msg: FromWorker<R>) => void) | null = null;
  let toWorker: ((msg: ToWorker<S, R>) => void) | null = null;
  let alive = true;
  const stop = serveWorker(
    kernel,
    (msg) => setTimeout(() => alive && toSupervisor?.(msg), 0),
    (handler) => (toWorker = handler),
  );
  return {
    post: (msg) => setTimeout(() => alive && toWorker?.(msg), 0),
    onMessage: (handler) => (toSupervisor = handler),
    terminate: () => {
      alive = false;
      stop();
    },
  };
}

/**
 * A worker that answers inside `post`, in the same call. With it a whole
 * distributed run is deterministic and needs no event loop: `run(scheduler,
 * budget)` alone drives it. `beat()` sends one heartbeat, standing in for the
 * heartbeat timer a real worker has.
 */
export function syncPort<S, R>(kernel: GrainKernel<S, R>): WorkerPort<S, R> & { beat(): void } {
  const execute = createExecutor(kernel);
  let toSupervisor: ((msg: FromWorker<R>) => void) | null = null;
  let alive = true;
  return {
    post: (msg) => {
      if (!alive) return;
      const reply = execute(msg);
      if (reply) toSupervisor?.(reply);
    },
    onMessage: (handler) => (toSupervisor = handler),
    terminate: () => {
      alive = false;
    },
    beat: () => {
      if (alive) toSupervisor?.({ type: 'beat' });
    },
  };
}
