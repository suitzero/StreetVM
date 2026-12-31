/**
 * Scheduler = Value.
 *
 * The distributed runtime is itself a refinable value. `SchedulerValue`
 * holds one moment of a distributed run:
 *
 * - `current()`: what the run knows now — the best result for every grain
 *   so far, which of them are suspect (delivered by a worker since caught
 *   lying, being redone), and whether the run is over.
 * - `quality()`: the level coverage of those results (same measure as
 *   `GrainTreeValue`). A grain enters once and is only ever replaced, never
 *   removed, so quality never drops — not even when a liar is caught.
 * - `refine()`: ONE scheduling step, synchronous and non-blocking: take in
 *   the messages that have arrived, notice dead workers, restart them,
 *   hedge stragglers, hand out grains. Cost 1 per step (a step is a tick of
 *   the scheduler's budget); cost 0 once the run is over.
 *
 * Asynchrony lives outside the VM. Workers answer whenever they answer; their
 * messages wait in a mailbox until the next `refine()`. Something has to call
 * `refine()` as time passes: `run(value, budget)` does it synchronously (fine
 * when workers answer synchronously, as in tests), and `drive()` does it on a
 * timer and on every arriving message (the event loop as the clock). REFINE
 * stays one synchronous primitive; no fourth primitive is needed.
 *
 * Values are immutable snapshots, but the run they describe has real
 * workers: a `SchedulerValue` is linear. Refine the newest one; refining an
 * older one throws, because the workers have already moved on.
 */
import type { Value } from '../../vm/value.js';
import type { FromWorker, FaultMode, WorkerPort } from './protocol.js';
import { GrainTreeValue, allPaths, placementKey, rendezvous, type GrainFn, type Path } from './tree.js';
import { GrainGraphValue, rankCoverage, ranks, type GrainGraph } from './graph.js';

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

interface WorkerState<S, R> {
  id: number;
  port: WorkerPort<S, R>;
  state: 'starting' | 'ready' | 'suspect' | 'dead';
  spawnedAt: number;
  lastSeen: number;
  inflight: Set<number>;
  /** Input versions this worker holds. */
  holds: Map<Path, number>;
}

interface GrainState {
  path: Path;
  state: 'blocked' | 'ready' | 'running' | 'done';
  running: Set<number>;
  /** Queue index: the tree level, or the graph rank. */
  rank: number;
  /** Grains this one waits for (tree: its parent). */
  reads: readonly Path[];
  /** Grains waiting for this one. */
  dependents: Path[];
  /**
   * Entries of `reads` whose grain is not done. Kept up to date as grains finish and are taken back, so a
   * grain that reads thousands of others is not rescanned each time one of them finishes (2026-12-31: a
   * sum reading 6,000 one-element grains made a run quadratic, 24,000 grains taking minutes).
   */
  missing: number;
  /** Bumped whenever a new result is accepted, so workers holding an old copy get the new one. */
  version: number;
  /** Set each time the grain is queued; an entry with another ticket is dead (2026-12-31). */
  ticket: number;
  /** Worker whose result was accepted. */
  by?: number;
  /** Whether that worker was the grain's placement owner. */
  local?: boolean;
}

type Settings<S, R> = Required<Omit<SchedulerOptions<S, R>, 'check' | 'graph' | 'levels'>> & Pick<SchedulerOptions<S, R>, 'check' | 'graph' | 'levels'>;

/**
 * The mutable side of a run: workers, mailbox, grain states. Only
 * `SchedulerValue.refine()` advances it (one `step()`); everything else here
 * is either IO the outside world does to it (messages arriving, a crash) or
 * read-only.
 */
export class SchedulerCore<S, R> {
  readonly levels: number;
  readonly arity: number;
  readonly o: Settings<S, R>;
  readonly stats: SchedulerStats;
  /** Bumped by every step; a value is refinable only at its own version. */
  version = 0;
  /** Called when a message arrives, so a driver can refine at once. */
  wake: (() => void) | null = null;
  /** Results are inputs: dataflow graph mode. */
  readonly data: boolean;
  readonly rank = new Map<Path, number>();
  /** Grains per rank. */
  readonly rankSize: number[] = [];
  private readonly workers = new Map<number, WorkerState<S, R>>();
  private readonly grains = new Map<Path, GrainState>();
  private readonly best = new Map<Path, R>();
  private readonly suspect = new Set<Path>();
  /**
   * Every change to `best` and `suspect`, in order: a result accepted (it is no longer suspect), or a result
   * marked suspect. A moment of the run (a `SchedulerValue`) remembers how long this was and rebuilds its view
   * only when asked (2026-12-31: copying every result at every step made a run quadratic in its grains).
   */
  readonly journal: { path: Path; result?: R; suspect: boolean }[] = [];

  private readonly ready: ReadyQueue[] = [];
  private tickets = 0;
  private readonly levelLeft: number[] = [];
  private readonly attempts = new Map<number, { path: Path; worker: number; start: number }>();
  private readonly turnaround: number[] = [];
  private readonly listeners: ((event: SchedulerEvent<R>) => void)[] = [];
  private readonly mailbox: { worker: number; msg: FromWorker<R>; at: number }[] = [];
  private readonly pendingSpawns: number[] = [];
  private nextWorker = 0;
  private nextAttempt = 0;
  private doneCount = 0;
  private startedAt = NaN;
  private finished = false;
  private stepping = false;

  constructor(options: SchedulerOptions<S, R>) {
    this.o = {
      arity: 4, firstLevel: 0, window: 2, placementDigits: 2, heartbeatMs: 50, deadAfterMs: 400, startupMs: 10_000,
      restart: true, restartDelayMs: 50, maxRestarts: 8, hedge: true, hedgeFactor: 4, hedgeMinMs: 60,
      now: () => performance.now(), random: Math.random,
      // An option passed as undefined keeps its default (callers forward their own optional settings).
      ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)),
    } as Settings<S, R>;
    this.o.fenceAfterMs = Math.max(this.o.deadAfterMs, options.fenceAfterMs ?? this.o.deadAfterMs);
    this.arity = this.o.arity;
    this.data = options.graph !== undefined;
    const graph = options.graph;
    if (graph) {
      for (const [path, r] of ranks(graph)) this.rank.set(path, r);
      for (const path of graph.paths) this.addGrain(path, this.rank.get(path)!, graph.reads(path));
    } else {
      if (options.levels === undefined) throw new Error('A scheduler needs `levels` (a grain tree) or `graph`');
      for (const path of allPaths(options.levels - 1, this.arity)) {
        if (path.length < this.o.firstLevel) continue;
        this.rank.set(path, path.length);
        this.addGrain(path, path.length, path.length > this.o.firstLevel ? [path.slice(0, -1)] : []);
      }
    }
    this.levels = graph ? this.rankSize.length : options.levels!;
    for (let r = 0; r < this.levels; r++) {
      this.rankSize[r] ??= 0;
      this.levelLeft[r] ??= 0;
    }
    for (const grain of this.grains.values()) for (const dep of grain.reads) this.grains.get(dep)!.dependents.push(grain.path);
    for (let l = 0; l < this.levels; l++) this.ready.push(new ReadyQueue());
    this.stats = {
      ok: false, grains: this.grains.size, levels: this.levels, levelAt: [], doneAt: NaN, steps: 0, attempts: 0, wasted: 0,
      local: 0, rejected: 0, deaths: [], restarts: 0, hedges: 0, suspected: 0, recovered: 0, checks: 0, inputsSent: 0, downstream: 0, perWorker: {},
    };
  }

  private addGrain(path: Path, rank: number, reads: readonly Path[]): void {
    this.grains.set(path, { path, state: 'blocked', running: new Set(), rank, reads, dependents: [], version: 0, ticket: 0, missing: reads.length });
    this.levelLeft[rank] = (this.levelLeft[rank] ?? 0) + 1;
    this.rankSize[rank] = (this.rankSize[rank] ?? 0) + 1;
  }

  /** Level coverage of a set of results (same measure as `GrainTreeValue` and `GrainGraphValue`). */
  coverage(results: ReadonlyMap<Path, unknown>): number {
    return rankCoverage(results.keys(), this.rank, this.rankSize);
  }

  on(listener: (event: SchedulerEvent<R>) => void): void {
    this.listeners.push(listener);
  }

  get done(): boolean {
    return this.finished;
  }

  /** Milliseconds since the run started (0 before the first step). */
  elapsed(): number {
    return Number.isNaN(this.startedAt) ? 0 : this.o.now() - this.startedAt;
  }

  view(): SchedulerView<R> {
    return {
      results: new Map(this.best), suspect: new Set(this.suspect), at: this.elapsed(),
      done: this.finished, ok: this.stats.ok,
    };
  }

  /** The view as it was when the journal had `length` entries, with that moment's time and state. */
  viewAt(length: number, at: number, done: boolean, ok: boolean): SchedulerView<R> {
    if (length === this.journal.length) return { ...this.view(), at, done, ok };
    const results = new Map<Path, R>();
    const suspect = new Set<Path>();
    for (let i = 0; i < length; i++) {
      const e = this.journal[i];
      if (e.suspect) suspect.add(e.path);
      else {
        results.set(e.path, e.result as R);
        suspect.delete(e.path);
      }
    }
    return { results, suspect, at, done, ok };
  }

  /** Trusted results only: suspect grains left out. */
  trusted(): Map<Path, R> {
    const out = new Map<Path, R>();
    for (const [path, r] of this.best) if (!this.suspect.has(path)) out.set(path, r);
    return out;
  }

  /** Stops the run without finishing: workers are terminated, the value becomes final. */
  stop(): void {
    for (const w of this.workers.values()) if (w.state !== 'dead') w.port.terminate();
    this.finished = true;
    this.version++;
  }

  liveWorkers(): number[] {
    return [...this.workers.values()].filter((w) => w.state !== 'dead').map((w) => w.id);
  }

  workerStates(): { id: number; state: 'starting' | 'ready' | 'suspect' | 'dead'; inflight: number; done: number }[] {
    return [...this.workers.values()].map((w) => ({
      id: w.id, state: w.state, inflight: w.inflight.size, done: this.stats.perWorker[w.id] ?? 0,
    }));
  }

  inflight(worker: number): number {
    return this.workers.get(worker)?.inflight.size ?? 0;
  }

  /** The outside world crashes a worker: it stops, and nobody tells the scheduler. */
  crash(worker: number): void {
    this.workers.get(worker)?.port.terminate();
  }

  /** Fault injection for experiments and demos. */
  setFault(worker: number, mode: FaultMode, amount: number): void {
    this.workers.get(worker)?.port.post({ type: 'fault', mode, amount });
  }

  /**
   * One scheduling step. Synchronous; never waits. Returns false once the
   * run is over (nothing more to do).
   */
  step(): boolean {
    if (this.stepping) throw new Error('step() called from inside step()');
    if (this.finished) return false;
    this.stepping = true;
    try {
      const now = this.o.now();
      this.stats.steps++;
      if (Number.isNaN(this.startedAt)) {
        this.startedAt = now;
        for (let i = 0; i < this.o.workers; i++) this.spawnWorker();
        for (const grain of this.grains.values()) if (grain.reads.length === 0) this.makeReady(grain.path);
      }
      while (this.pendingSpawns.length && this.pendingSpawns[0] <= now && !this.finished) {
        this.pendingSpawns.shift();
        this.spawnWorker();
      }
      // Messages first: a worker that answered is not dead.
      while (this.mailbox.length && !this.finished) {
        const { worker, msg, at } = this.mailbox.shift()!;
        this.onMessage(worker, msg, at);
      }
      if (!this.finished) {
        for (const worker of this.workers.values()) {
          if (worker.state === 'starting' && now - worker.spawnedAt > this.o.startupMs) this.declareDead(worker, 'startup');
          else if (worker.state !== 'starting' && worker.state !== 'dead' && now - worker.lastSeen > this.o.fenceAfterMs) this.declareDead(worker, 'silent');
          else if (worker.state === 'ready' && now - worker.lastSeen > this.o.deadAfterMs) this.suspectWorker(worker);
        }
      }
      if (!this.finished && this.o.hedge && this.turnaround.length >= 8) this.hedge(now);
      this.dispatch();
      this.version++;
      return true;
    } finally {
      this.stepping = false;
    }
  }

  // -------------------------------------------------------------------------

  private emit(event: SchedulerEvent<R>): void {
    for (const listener of this.listeners) listener(event);
  }

  private spawnWorker(): void {
    const id = this.nextWorker++;
    const port = this.o.spawn(id);
    const now = this.o.now();
    this.workers.set(id, { id, port, state: 'starting', spawnedAt: now, lastSeen: now, inflight: new Set(), holds: new Map() });
    port.onMessage((msg) => {
      if (this.finished) return;
      this.mailbox.push({ worker: id, msg, at: this.o.now() });
      this.wake?.();
    });
    port.post({ type: 'program', spec: this.o.spec, heartbeatMs: this.o.heartbeatMs });
    this.emit({ kind: 'spawn', worker: id, at: this.elapsed() });
  }

  private makeReady(path: Path): void {
    const grain = this.grains.get(path)!;
    grain.state = 'ready';
    grain.ticket = ++this.tickets;
    this.ready[grain.rank].push({ path, ticket: grain.ticket });
  }

  private inputsDone(grain: GrainState): boolean {
    return grain.missing === 0;
  }

  /** A grain enters or leaves 'done': every grain that reads it has one input more, or less, missing. */
  private doneChanged(grain: GrainState, done: boolean): void {
    for (const next of grain.dependents) this.grains.get(next)!.missing += done ? -1 : 1;
  }

  /** What a grain function or check sees as its inputs: trusted results of the grains it reads. */
  private inputOf(path: Path): (dep: Path) => R {
    const reads = this.grains.get(path)!.reads;
    let known: Set<Path> | null = null; // built on first use: a check may read every one of thousands of inputs
    return (dep) => {
      known ??= new Set(reads);
      if (!known.has(dep)) throw new Error(`Grain ${JSON.stringify(path)} does not read ${JSON.stringify(dep)}`);
      return this.best.get(dep)!;
    };
  }

  private onMessage(id: number, msg: FromWorker<R>, at: number): void {
    const worker = this.workers.get(id);
    if (!worker || worker.state === 'dead' || this.finished) return; // fenced
    if (worker.state === 'suspect') {
      worker.state = 'ready';
      this.stats.recovered++;
      this.emit({ kind: 'recovered', worker: id, silentMs: Math.round(at - worker.lastSeen), at: this.elapsed() });
    }
    worker.lastSeen = Math.max(worker.lastSeen, at);
    if (msg.type === 'ready') {
      worker.state = 'ready';
      this.emit({ kind: 'ready', worker: id, at: this.elapsed(), ms: msg.ms });
    } else if (msg.type === 'done') {
      this.onDone(worker, msg);
    } else if (msg.type === 'error') {
      this.declareDead(worker, 'error');
    }
  }

  private onDone(worker: WorkerState<S, R>, msg: Extract<FromWorker<R>, { type: 'done' }>): void {
    const attempt = this.attempts.get(msg.id);
    this.attempts.delete(msg.id);
    worker.inflight.delete(msg.id);
    if (!attempt) return;
    const grain = this.grains.get(attempt.path)!;
    grain.running.delete(msg.id);
    if (grain.state === 'done') {
      this.stats.wasted++;
      return;
    }
    if (this.o.check) {
      this.stats.checks++;
      if (!this.o.check(attempt.path, msg.result, this.o.random, this.inputOf(attempt.path))) {
        this.stats.rejected++;
        this.emit({ kind: 'rejected', worker: worker.id, path: attempt.path, at: this.elapsed() });
        if (grain.running.size === 0) this.requeue(grain);
        this.declareDead(worker, 'failed-check');
        return;
      }
    }
    const now = this.o.now();
    this.turnaround.push(now - attempt.start);
    if (this.turnaround.length > 64) this.turnaround.shift();
    const local = this.owner(attempt.path, this.readyIds()) === worker.id;
    if (local) this.stats.local++;
    this.stats.perWorker[worker.id] = (this.stats.perWorker[worker.id] ?? 0) + 1;
    grain.state = 'done';
    this.doneChanged(grain, true);
    grain.version++;
    grain.by = worker.id;
    grain.local = local;
    this.best.set(attempt.path, msg.result);
    this.suspect.delete(attempt.path);
    this.journal.push({ path: attempt.path, result: msg.result, suspect: false });
    this.doneCount++;
    this.emit({ kind: 'grain', path: attempt.path, result: msg.result, worker: worker.id, ms: msg.ms, at: this.elapsed(), local });
    const level = grain.rank;
    if (--this.levelLeft[level] === 0) {
      this.stats.levelAt[level] = this.elapsed();
      this.emit({ kind: 'level', level, at: this.elapsed() });
    }
    for (const next of grain.dependents) {
      const g = this.grains.get(next)!;
      if (g.state === 'blocked' && this.inputsDone(g)) this.makeReady(next);
    }
    if (this.doneCount === this.grains.size) this.finish(true);
  }

  private requeue(grain: GrainState): void {
    if (this.data && !this.inputsDone(grain)) {
      grain.state = 'blocked';
      return;
    }
    grain.state = 'ready';
    grain.ticket = ++this.tickets;
    this.ready[grain.rank].unshift({ path: grain.path, ticket: grain.ticket });
  }

  private readyIds(): number[] {
    return [...this.workers.values()].filter((w) => w.state === 'ready').map((w) => w.id);
  }

  private owner(path: Path, live: number[]): number {
    // The owner only changes when the live workers do; pick asks it for up to 256 grains each time.
    if (live !== this.ownerLiveList) {
      this.ownerLiveList = live;
      const liveKey = live.join(',');
      if (liveKey !== this.ownerLive) {
        this.ownerLive = liveKey;
        this.owners.clear();
      }
    }
    let o = this.owners.get(path);
    if (o === undefined) {
      const key = this.o.graph ? (this.o.graph.place?.(path) ?? path) : placementKey(path, this.o.placementDigits);
      o = rendezvous(key, live);
      this.owners.set(path, o);
    }
    return o;
  }
  private ownerLive = '';
  private ownerLiveList: number[] | null = null;
  private readonly owners = new Map<Path, number>();

  private dispatch(): void {
    if (this.finished) return;
    const live = this.readyIds();
    if (live.length === 0) return;
    // First every worker takes grains it owns, then idle workers steal.
    for (const steal of [false, true]) {
      // Nothing is queued during a pass, so a worker that found none of its own grains will not find one later in it.
      const empty = new Set<number>();
      let progress = true;
      while (progress) {
        progress = false;
        for (const id of live) {
          const worker = this.workers.get(id)!;
          if (empty.has(id) || worker.state !== 'ready' || worker.inflight.size >= this.o.window) continue;
          const path = this.pick(id, live, steal);
          if (path === null) { empty.add(id); continue; }
          this.send(worker, path);
          progress = true;
        }
      }
    }
  }

  /** A grain from the coarsest level that has ready grains. */
  private pick(worker: number, live: number[], steal: boolean): Path | null {
    // An entry is live while its grain is ready under the ticket it was queued with. A grain put back while a
    // copy still ran (a suspected worker's) may have finished since, or been queued again: its old entry is dead,
    // or sending it again would mark a done grain running and count it done twice.
    const isLive = (e: QueueEntry | null): e is QueueEntry => {
      if (!e) return false;
      const g = this.grains.get(e.path)!;
      return g.state === 'ready' && g.ticket === e.ticket;
    };
    for (const queue of this.ready) {
      const taken = queue.take(isLive, (path) => this.owner(path, live) === worker, steal);
      if (taken !== undefined) return taken;
    }
    return null;
  }

  private send(worker: WorkerState<S, R>, path: Path): void {
    const id = this.nextAttempt++;
    const grain = this.grains.get(path)!;
    this.attempts.set(id, { path, worker: worker.id, start: this.o.now() });
    worker.inflight.add(id);
    grain.running.add(id);
    grain.state = 'running';
    this.stats.attempts++;
    if (this.data) {
      for (const dep of grain.reads) {
        const from = this.grains.get(dep)!;
        if (worker.holds.get(dep) === from.version) continue;
        worker.holds.set(dep, from.version);
        this.stats.inputsSent++;
        worker.port.post({ type: 'input', path: dep, result: this.best.get(dep)! });
      }
    }
    worker.port.post({ type: 'grain', id, path });
  }

  /** Silent for `deadAfterMs`: no new grains, and its running grains go to other workers too (first answer wins). */
  private suspectWorker(worker: WorkerState<S, R>): void {
    worker.state = 'suspect';
    this.stats.suspected++;
    let resent = 0;
    for (const id of worker.inflight) {
      const attempt = this.attempts.get(id);
      if (!attempt) continue;
      const grain = this.grains.get(attempt.path)!;
      if (grain.state === 'done' || grain.running.size > 1) continue;
      const target = [...this.workers.values()].filter((w) => w.state === 'ready' && w.inflight.size < this.o.window).sort((a, b) => a.inflight.size - b.inflight.size)[0];
      if (target) { this.send(target, attempt.path); resent++; }
      else { this.requeue(grain); resent++; }
    }
    this.emit({ kind: 'suspect', worker: worker.id, resent, at: this.elapsed() });
  }

  private declareDead(worker: WorkerState<S, R>, reason: DeathReason): void {
    if (worker.state === 'dead') return;
    worker.state = 'dead';
    worker.port.terminate();
    let reissued = 0;
    for (const id of worker.inflight) {
      const attempt = this.attempts.get(id);
      this.attempts.delete(id);
      if (!attempt) continue;
      const grain = this.grains.get(attempt.path)!;
      grain.running.delete(id);
      if (grain.state !== 'done' && grain.running.size === 0) {
        this.requeue(grain);
        reissued++;
      }
    }
    worker.inflight.clear();
    // A worker caught lying may have lied before: redo everything it
    // delivered. Its results stay as the best estimate, marked suspect,
    // until the redo replaces them (anytime: never blank).
    let redone = 0;
    if (reason === 'failed-check') {
      const taken: GrainState[] = [];
      for (const grain of this.grains.values()) {
        if (grain.state !== 'done' || grain.by !== worker.id) continue;
        this.takeBack(grain);
        taken.push(grain);
        redone++;
      }
      // Dataflow: whatever was computed from a taken-back result is taken back too.
      if (this.data) taken.push(...this.takeBackDownstream(taken));
      for (const grain of taken) this.requeue(grain);
    }
    const at = this.elapsed();
    this.stats.deaths.push({ worker: worker.id, reason, at, reissued, redone });
    this.emit({ kind: 'dead', worker: worker.id, reason, reissued, redone, at });
    if (this.o.restart && this.stats.restarts < this.o.maxRestarts) {
      this.stats.restarts++;
      this.pendingSpawns.push(this.o.now() + this.o.restartDelayMs);
    } else if (this.liveWorkers().length === 0) {
      this.emit({ kind: 'stalled', at });
      this.finish(false);
    }
  }

  /** A done grain stops counting as finished; its result stays as the best estimate, marked suspect. */
  private takeBack(grain: GrainState): void {
    if (grain.local) this.stats.local--;
    if (grain.by !== undefined) this.stats.perWorker[grain.by]--;
    grain.by = undefined;
    grain.local = undefined;
    grain.state = 'blocked';
    this.doneChanged(grain, false);
    this.suspect.add(grain.path);
    this.journal.push({ path: grain.path, suspect: true });
    this.doneCount--;
    this.levelLeft[grain.rank]++;
  }

  /**
   * Every grain that reads a taken-back grain, directly or not: done ones are
   * taken back, running ones lose their attempts (their answers would come
   * from old inputs and are ignored), ready ones leave the queue. All of
   * them wait again.
   */
  private takeBackDownstream(from: GrainState[]): GrainState[] {
    const seen = new Set(from.map((g) => g.path));
    const out: GrainState[] = [];
    const stack = [...from];
    while (stack.length) {
      for (const next of stack.pop()!.dependents) {
        if (seen.has(next)) continue;
        seen.add(next);
        const g = this.grains.get(next)!;
        stack.push(g);
        if (g.state === 'blocked') continue; // never started: it waits anyway
        this.stats.downstream++;
        if (g.state === 'done') this.takeBack(g);
        else if (g.state === 'ready') {
          // its queue entry dies with the state change below
        } else {
          for (const id of g.running) {
            const attempt = this.attempts.get(id);
            this.attempts.delete(id);
            if (attempt) this.workers.get(attempt.worker)?.inflight.delete(id);
          }
          g.running.clear();
        }
        g.state = 'blocked';
        out.push(g);
      }
    }
    return out;
  }

  private hedge(now: number): void {
    const idle = [...this.workers.values()].filter((w) => w.state === 'ready' && w.inflight.size === 0);
    if (idle.length === 0) return;
    const sorted = [...this.turnaround].sort((a, b) => a - b);
    const limit = Math.max(this.o.hedgeMinMs, this.o.hedgeFactor * sorted[sorted.length >> 1]);
    for (const [, attempt] of this.attempts) {
      if (idle.length === 0) break;
      if (now - attempt.start < limit) continue;
      const grain = this.grains.get(attempt.path)!;
      if (grain.state === 'done' || grain.running.size > 1) continue;
      const to = idle.findIndex((w) => w.id !== attempt.worker);
      if (to < 0) continue;
      const [target] = idle.splice(to, 1);
      this.stats.hedges++;
      this.emit({ kind: 'hedge', path: attempt.path, from: attempt.worker, to: target.id, at: this.elapsed() });
      this.send(target, attempt.path);
    }
  }

  private finish(ok: boolean): void {
    if (this.finished) return;
    this.stats.ok = ok;
    this.stats.doneAt = this.elapsed();
    for (const w of this.workers.values()) if (w.state !== 'dead') w.port.terminate();
    this.finished = true;
    this.emit({ kind: 'done', stats: this.stats, at: this.stats.doneAt });
  }
}

/** One moment of a distributed run, as a Value. See the file comment. */
export class SchedulerValue<S, R> implements Value<SchedulerView<R>> {
  readonly core: SchedulerCore<S, R>;
  private readonly version: number;
  private readonly journalLength: number;
  private readonly at: number;
  private readonly finished: boolean;
  private readonly ok: boolean;
  private view: SchedulerView<R> | null = null;

  /** A run that has not started: its first `refine()` starts the workers. */
  static start<S, R>(options: SchedulerOptions<S, R>): SchedulerValue<S, R> {
    return new SchedulerValue(new SchedulerCore(options));
  }

  constructor(core: SchedulerCore<S, R>) {
    this.core = core;
    this.version = core.version;
    this.journalLength = core.journal.length;
    this.at = core.elapsed();
    this.finished = core.done;
    this.ok = core.stats.ok;
  }

  /** This moment's results, rebuilt from the core's journal the first time they are asked for. */
  private get snapshot(): SchedulerView<R> {
    this.view ??= this.core.viewAt(this.journalLength, this.at, this.finished, this.ok);
    return this.view;
  }

  current(): SchedulerView<R> {
    return this.snapshot;
  }

  quality(): number {
    return this.core.coverage(this.snapshot.results);
  }

  refine(): { value: Value<SchedulerView<R>>; cost: number } {
    if (this.version !== this.core.version) {
      throw new Error('This scheduler value is stale: refine the newest one (a run has one timeline)');
    }
    if (!this.core.step()) return { value: this, cost: 0 };
    return { value: new SchedulerValue(this.core), cost: 1 };
  }

  /**
   * The trusted part of this moment as a plain single-machine value
   * (`GrainTreeValue`, or `GrainGraphValue` for a graph): stop the cluster
   * at any moment and finish the same program on one machine.
   */
  program(grain: GrainFn<R>): GrainTreeValue<R> | GrainGraphValue<R> {
    const trusted = new Map<Path, R>();
    for (const [path, r] of this.snapshot.results) if (!this.snapshot.suspect.has(path)) trusted.set(path, r);
    const graph = this.core.o.graph;
    if (graph) return new GrainGraphValue(grain, graph, trusted);
    return new GrainTreeValue(grain, { levels: this.core.levels, arity: this.core.arity, firstLevel: this.core.o.firstLevel }, trusted);
  }
}

/**
 * The event loop as the scheduler's clock: refine on every arriving message
 * and every `tickMs`, until the run is over. This is the only asynchronous
 * code in the runtime, and it only decides *when* to call `refine()`.
 */
export function drive<S, R>(
  start: SchedulerValue<S, R>,
  options: { tickMs?: number; onStep?: (value: SchedulerValue<S, R>) => void } = {},
): { done: Promise<SchedulerValue<S, R>>; latest: () => SchedulerValue<S, R>; stop: () => void } {
  let value = start;
  let timer: ReturnType<typeof setInterval> | null = null;
  let resolve!: (v: SchedulerValue<S, R>) => void;
  const done = new Promise<SchedulerValue<S, R>>((r) => (resolve = r));
  const finish = () => {
    if (timer !== null) clearInterval(timer);
    timer = null;
    start.core.wake = null;
    resolve(value);
  };
  // A message can arrive while a step is running (a worker that answers
  // synchronously); it is taken in by one more step right after.
  let busy = false;
  let again = false;
  const step = () => {
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    try {
      do {
        again = false;
        if (timer === null) return;
        const next = value.refine();
        value = next.value as SchedulerValue<S, R>;
        options.onStep?.(value);
        if (next.cost === 0 || value.core.done) finish();
      } while (again);
    } finally {
      busy = false;
    }
  };
  timer = setInterval(step, options.tickMs ?? 20);
  start.core.wake = step;
  queueMicrotask(step);
  return {
    done,
    latest: () => value,
    stop: () => {
      value.core.stop();
      value = new SchedulerValue(value.core);
      finish();
    },
  };
}

interface QueueEntry { path: Path; ticket: number }

/**
 * A level's ready grains, oldest first. Grains are taken from the middle (a worker takes the first grain it
 * owns) without moving the rest: the slot is cleared, and the front moves past cleared and dead slots.
 * 2026-12-31: an array spliced in the middle made a queue of 20,000 grains cost seconds.
 */
class ReadyQueue {
  private items: (QueueEntry | null)[] = [];
  private head = 0;

  push(e: QueueEntry): void {
    this.items.push(e);
  }

  /** At the front: a grain put back goes first. */
  unshift(e: QueueEntry): void {
    if (this.head > 0) this.items[--this.head] = e;
    else this.items.unshift(e);
  }

  /**
   * Among the first 256 live entries, the first that `mine` accepts; else, if `steal`, the first live one.
   * undefined if nothing is taken (the queue may still hold grains for other workers).
   */
  take(isLive: (e: QueueEntry | null) => e is QueueEntry, mine: (path: Path) => boolean, steal: boolean): Path | undefined {
    const items = this.items;
    while (this.head < items.length && !isLive(items[this.head])) items[this.head++] = null;
    if (this.head >= items.length) {
      this.items = [];
      this.head = 0;
      return undefined;
    }
    let seen = 0;
    for (let i = this.head; i < items.length && seen < 256; i++) {
      const e = items[i];
      if (!isLive(e)) { items[i] = null; continue; }
      seen++;
      if (mine(e.path)) {
        items[i] = null;
        this.compact();
        return e.path;
      }
    }
    if (!steal) return undefined;
    const e = items[this.head]!;
    items[this.head++] = null;
    this.compact();
    return e.path;
  }

  private compact(): void {
    if (this.head > 1024 && this.head * 2 > this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
  }
}
