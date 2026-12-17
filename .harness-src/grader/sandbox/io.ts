// Supervising one sandboxed program: its wall budget, its stdout (protocol lines with a per-line byte
// cap, or a capped capture), its stderr (capped), and how it stopped. A harness drives it with
// write / expectLine / nextLine / closeStdin / waitExit; anything that ends the program early
// (the budget running out, a limit broken, a line nobody asked for, the program exiting) is
// recorded once as `stopped` and kills the program, and every pending or later call rejects with
// a Stopped error carrying that reason.
//
// The budget runs on the program's clock: from spawn, or from the process's `started` when its
// driver sets one (k8s, whose pod is created and seen Ready, and its exec opened, before the program
// runs). Until then nothing counts and no budget timer runs: the driver bounds that wait itself,
// ending the process with an exit when the program never starts.
//
// Lockstep is enforced here: a stdout line is accepted only while the harness is expecting one
// (expectLine before writing the message it answers, then nextLine). A line that arrives when none
// is expected (two replies to one batch, output before the first batch or after done) is a
// violation. Lines are strict UTF-8; a line longer than the cap is a violation as soon as its
// buffered prefix passes the cap, so an endless line never buffers more than the cap.
//
// Think time (budgetClock 'think': a race's racer, grader/race.ts): the budget counts only while a
// reply is expected, from expectLine (the batch it answers is written right after) to that line's
// arrival, and only once the program has started. The waits between replies (a racer waiting for the
// next bar to close) are never charged, so a program that answers slowly falls behind and catches up,
// and is stopped only when the spans it took to answer add up to the budget: then the stop reason is
// `{kind: 'timeout', clock: 'think'}`. elapsedMs and remainingMs are on that clock; waitExit is not
// (its grace is the program's own time, as ever).
//
// A wall budget that moves (grader/house-clock.ts: time the program spent waiting on the house, given back): on the wall
// clock its owner may raise the budget while the program runs (extendBudget: monotone and idempotent, never shortened,
// the deadline moved out with it), and with SupervisorOptions.atDeadline it is asked once more each time the deadline
// falls due, before the timeout is called, so time owed up to the last moment counts: a budget it raises runs on, else
// the timeout stands. Without atDeadline and no extendBudget call, the budget is fixed, as it always was.
//
// Turns (wall clock, SupervisorOptions.paused / pauseOnLine / backstopMs: a lockstep replay's bot, grader/run.ts
// executeLockstep): the budget may be paused while the harness holds the turn and resumed when it hands the turn back
// (pause / resume), so only the program's own turns are charged to it. `paused` starts it paused (the harness's turn
// from the start); `pauseOnLine` pauses it the moment an expected line arrives (the reply hands the turn back), never a
// tick later; resume() runs it on, its deadline the budget left. elapsedMs and remainingMs read the budget's clock,
// wallMs the total wall (every pause included). A backstop bounds the total: once wallMs passes backstopMs with the
// budget not spent, the program is stopped with `{kind: 'timeout', clock: 'total'}`, which the harness reads as its
// own fault (the time went to its turns), never the program's timeout. Without these the wall clock is as it was.
//
// The program's end: `exited`, or the process's `finished` when its driver sets one (k8s, which returns a writable
// mount's files and removes the pod between the program's end and `exited`). From then the program's clock stands:
// elapsedMs and remainingMs read the end, no budget timer runs on (no timeout is called on the driver's time), and
// a waitExit's grace neither arms nor fires (the exit is the driver's to bring). Its stdout and stderr are still
// read, and every limit on them still holds, until `exited`.
//
// Program clock (SupervisorOptions.programClock true: grader/program.ts's runs per case and a pack build's runs; #280). This
// process's clock reads the program's start and end as its event loop takes in the driver's lines, so a loop held by
// other work (a grader's or the worker's: 0.5 s or more in 19 % and 79 % of their minutes on makefun-prod, 2026-11-22..29)
// lengthens or shortens what it reads, and a hold across the deadline times out a program whose end already came: the
// timer runs before the socket is read. On the program clock the wall is the driver's own reading where it has one
// (SandboxProcess.programWallMs: the pod's clock around the program, k8s.ts PROGRAM_CLOCK_FILE), and a deadline that
// falls due, the budget's or a waitExit's, first lets the loop take in the I/O already pending (afterPendingIo): an end
// it brings ends the program, which is then waited out to its exit as any end is; no end, and the timeout stands. The
// budget is still the cap (the drain gap 1ba9b79598 left, #300): a program that ended with a reading over its budget is
// its timeout, whenever its end was read (before the deadline or in the drain after it), and one at or within the
// budget is not. With no reading (the driver gave none) its end stands on this process's clock, as before.
//
// Late ends (SUP-008237; on the program clock, with a driver that can ask its sandbox whether the program is still there:
// SandboxProcess.programEnded and lateEndBackstopMs, k8s's K8sProcess). A program's end can reach this process seconds
// after it came in the pod (the relay to a burst pod silent 10-18 s, makefun-prod 2026-12-01: 55 final runs that had
// finished in under 1.4 s timed out at exactly their wall). So when the deadline falls due after the start and the I/O
// already pending brings no end, the program is not stopped at once: the sandbox is asked (programEnded). Its word that
// something of the program still runs stops it as the timeout, as before; so does no answer (none, an answer cut, none by
// the backstop): an unanswered ask is the timeout as before, never the harness's fault, so a program that stalls the ask
// (a survivor of the wrapper's kill can SIGSTOP the ask's shell and the wrapper, all 65534's in a whole-run pod) gains
// nothing by it (#574's third reading). Only on its explicit word that nothing of the program runs (`true`) is the end
// waited for, up to lateEndBackstopMs from the deadline, and judged on the program's own reading; an end that comes
// before the answer is held for it: at or within the budget, the program's end stands (its exit, its wall the reading);
// over it, the timeout; no end by the backstop after `true` is the timeout of clock `end`: the harness's fault (no end
// read from a sandbox that said the program was gone), never the program's. After `true`, an
// end with no reading is judged at its exit (lateUnreadStop), never at `finished`; a clean end (a status under 128) is
// the timeout of clock `end` only where the reading's absence is none of the program's doing; the program's own kill (a
// signal, 137 out of memory or evicted, any status of 128 or more) is its timeout, so a program past its budget cannot
// trade its timeout for a retry by getting itself killed after its deadline (#574's second reading). Nor by withholding
// its reading (#595): k8s.ts's wrappers print both readings on their own record of the exec's claim (EXEC_CLAIMED_VAR),
// never on the claim directory, which an untimed pod's program (its wrapper's own uid) can delete; and a clean end whose
// start reading came with no end reading from a wrapper of the program's own uid (SandboxProcess.endReadingWithheld: the
// program can make that wrapper's read fail, lowering its open files with prlimit) is its timeout too. Nor by killing
// that wrapper (#614): its exec then ends with its own status, no sentinel and no reading, which the driver reports as its
// own failure (k8s.ts K8sProcess #unexplained), a retry, but marks as the wrapper's death (SandboxExit.wrapperDied: no
// session, relay or watch error, the pod read standing); after `true` such an end is the timeout, never the driver's
// failure. Every other driver's failure stays its own, late or in time (a session lost, the relay down, a pod the
// platform ended, a watch fault: retried or handed back), and so does a wrapper's death read in time (the deadline had
// not fallen due). Forging the wrapper's lines needs the nonce's unwritten half, which only a read of the wrapper's memory (a
// trace of it) would give. A late end itself gives a program nothing: this process's clock starts when the start line arrives, never
// before the program started, so at its deadline the program has had its whole budget on its own clock, and only its own
// reading passes it. Each late end is told once (SupervisorOptions.onLateEnd): how it was judged, the reading, and this process's
// start to end. A driver with no programEnded, or off the program clock: the deadline is the timeout, as before.
//
// Late ends alone (SupervisorOptions.programClock 'late': grader/program.ts's whole runs and scorers on k8s; #574's
// fourth reading). An end read before the deadline is judged exactly as off the program clock: its verdict and its wall
// on this process's clock, no reading consulted, no pending I/O taken in at the deadline; so no reading a program could
// make early (a survivor of the wrapper's kill stopping it after its end-clock read) ever becomes an in-time run's wall.
// Only a late end goes the way above, and one saved records the reading as its wall.

import type { SandboxExit, SandboxProcess } from './types.ts';

export type StopReason =
  /**
   * clock: absent the wall budget, `think` the think budget, `total` the turns' backstop (the harness's fault, never the
   * program's), `end` a late end not read with its reading by the backstop (the header's Late ends: the harness's fault).
   */
  | { kind: 'timeout'; clock?: 'think' | 'total' | 'end' }
  | { kind: 'violation'; message: string }
  | { kind: 'exited'; exit: SandboxExit };

export class Stopped extends Error {
  readonly reason: StopReason;
  constructor(reason: StopReason) {
    super(describeStop(reason));
    this.name = 'Stopped';
    this.reason = reason;
  }
}

export function describeStop(r: StopReason): string {
  switch (r.kind) {
    case 'timeout':
      return r.clock === 'think'
        ? 'the think budget ran out'
        : r.clock === 'total'
          ? "the total wall passed its backstop with the program's budget not spent"
          : r.clock === 'end'
            ? "the program's end was not read with its own clock's reading by the late-end backstop after its deadline"
            : 'the wall budget ran out';
    case 'violation':
      return r.message;
    case 'exited':
      return `exited (${describeExit(r.exit)})`;
  }
}

export function describeExit(e: SandboxExit): string {
  if (e.error !== undefined) return e.error;
  if (e.signal !== null) return `signal ${e.signal}`;
  return `code ${e.code}`;
}

export interface SupervisorOptions {
  /** The budget, in ms: wall time from the program's start (spawn, or the process's `started`), or its think time (budgetClock). */
  budgetMs: number;
  /**
   * What the budget counts (default `wall`): `wall`, everything from the program's start; `think`, only the
   * spans a reply is expected in once it has started (the header's Think time).
   */
  budgetClock?: 'wall' | 'think';
  maxStderrBytes: number;
  /** `lines`: protocol lines of at most maxLineBytes (UTF-8, the `\n` not counted); `capture`: keep up to maxBytes. */
  stdout: { mode: 'lines'; maxLineBytes: number } | { mode: 'capture'; maxBytes: number };
  /** Monotonic clock in ms (tests inject one). */
  now?: () => number;
  /**
   * Wall clock only: asked once each time the deadline falls due, before the timeout is called: the budget (ms, from the
   * program's start) it stands at now. One above the budget raises it (extendBudget) and the program runs on to the new
   * deadline; anything else (the same, lower, not a finite number, a rejection) and the timeout stands.
   */
  atDeadline?: () => number | Promise<number>;
  /**
   * Wall clock only, with no turns and no atDeadline (the header's Program clock): the program's wall is its own
   * (SandboxProcess.programWallMs) once it has ended with one, and a deadline that falls due takes in the I/O already
   * pending first, so an end that came while this process's loop was held is the program's end, never its timeout. A
   * program that ended with its own wall over the budget is its timeout all the same (the header's Program clock).
   * `'late'` (the header's Late ends alone): this process's clock for every end read in time, the reading for a late end
   * alone.
   */
  programClock?: boolean | 'late';
  /** The program clock (the header's Late ends): told once how a late end was judged. What it throws is dropped. */
  onLateEnd?: (late: LateEnd) => void;
  /** Wall clock only (the header's Turns): start with the budget paused, so it runs only from the first resume(). */
  paused?: boolean;
  /** Wall clock only (the header's Turns): each expected stdout line pauses the budget as it arrives, until resume(). */
  pauseOnLine?: boolean;
  /**
   * Wall clock only (the header's Turns): the most total wall (ms from the program's start, every pause included) it may
   * take with its budget not spent; past it, stopped with `{kind: 'timeout', clock: 'total'}`. Absent: no backstop.
   */
  backstopMs?: number;
}

/**
 * How a late end was judged (the header's Late ends): `saved`, its reading at or within the budget (the end stands);
 * `timeout`, its reading over it, or the program's own kill or its wrapper's death with none (#614); `running`, the sandbox said the program still ran
 * (stopped, the timeout); `unanswered`, the sandbox never said the program was gone (no answer, an answer cut, none by the
 * backstop: the timeout, as before); `unread`, the sandbox said it was gone and no end with a reading came by the backstop,
 * or one came with none and a clean exit (the harness's fault). `programWallMs`, the reading (null: none);
 * `hostWallMs`, this process's start to end (to the judgement when no end came).
 */
export interface LateEnd {
  judged: 'saved' | 'timeout' | 'running' | 'unanswered' | 'unread';
  budgetMs: number;
  programWallMs: number | null;
  hostWallMs: number;
}

/** Late ends (the header's): the wait for a late end, the sandbox's answer (undefined until it came), told once judged. */
interface LateWait {
  told: boolean;
  answer: boolean | null | undefined;
  /** Settles once the answer came (or none will: null). */
  settled: Promise<void>;
  settle: () => void;
}

/** How near the deadline (ms of the budget left) a waitExit's grace falls with it (the header's Late ends): timer slack. */
const LATE_GRACE_SLACK_MS = 2;

const NEWLINE = 0x0a;

export class Supervisor {
  readonly proc: SandboxProcess;
  /** When the process was spawned (the Supervisor made), on the `now` clock. */
  readonly startedAt: number;
  /** What the budget counts (SupervisorOptions.budgetClock). */
  readonly budgetClock: 'wall' | 'think';
  #budgetMs: number;
  /** Wall clock: SupervisorOptions.atDeadline is being asked (the deadline fell due); its answer arms or stops. */
  #asking = false;
  #now: () => number;
  #runningAt: number | null = null;
  /** Think time: the closed spans' total, and when the open one began (null while none is open). */
  #charged = 0;
  #chargeFrom: number | null = null;
  #stopped: StopReason | null = null;
  #exit: SandboxExit | null = null;
  /** When the program ended (the header's end: the process's `finished`, else its exit), on the `now` clock. */
  #endAt: number | null = null;
  #timer: NodeJS.Timeout | null = null;
  /** Late ends (the header's): the deadline fell due with no end read and the end is waited for; told once judged. */
  #late: LateWait | null = null;
  /** Late ends: the backstop's timer, from the deadline. */
  #lateTimer: NodeJS.Timeout | null = null;
  /** Turns (wall clock): whether the budget is paused, the closed pauses' total once started, and when the open one began counting (null while none is open or before the start). */
  #paused: boolean;
  #pausedMs = 0;
  #pausedFrom: number | null = null;
  /** Turns: the backstop's timer (SupervisorOptions.backstopMs), armed at the start. */
  #backstop: NodeJS.Timeout | null = null;
  #killed = false;
  #expecting = false;
  #queue: string[] = [];
  #waiter: { resolve: (l: string) => void; reject: (e: Stopped) => void } | null = null;
  #partial: Buffer[] = [];
  #partialBytes = 0;
  #decoder = new TextDecoder('utf-8', { fatal: true });
  #stderr: Buffer[] = [];
  #stderrBytes = 0;
  #stdoutCapture: Buffer[] = [];
  #stdoutBytes = 0;
  #listeners = new Set<() => void>();
  readonly #opts: SupervisorOptions;

  constructor(proc: SandboxProcess, opts: SupervisorOptions) {
    this.proc = proc;
    this.#opts = opts;
    this.#now = opts.now ?? (() => performance.now());
    this.startedAt = this.#now();
    this.#budgetMs = opts.budgetMs;
    this.budgetClock = opts.budgetClock ?? 'wall';
    if (opts.atDeadline !== undefined && this.budgetClock !== 'wall') throw new TypeError('atDeadline runs on the wall clock alone');
    if ((opts.paused !== undefined || opts.pauseOnLine !== undefined || opts.backstopMs !== undefined) && this.budgetClock !== 'wall') throw new TypeError('turns run on the wall clock alone');
    if (opts.programClock !== undefined && opts.programClock !== false && (this.budgetClock !== 'wall' || opts.atDeadline !== undefined || opts.paused !== undefined || opts.pauseOnLine !== undefined || opts.backstopMs !== undefined)) {
      throw new TypeError('the program clock runs on the wall clock alone, with no turns and no atDeadline');
    }
    if (opts.backstopMs !== undefined && !(Number.isFinite(opts.backstopMs) && opts.backstopMs > 0)) throw new RangeError(`a backstop is a positive number of ms, got ${String(opts.backstopMs)}`);
    this.#paused = opts.paused === true;
    if (proc.started === undefined) this.#begin(this.startedAt);
    else void proc.started.then(() => this.#begin(this.#now()));
    proc.stdout.on('data', (chunk: Buffer) => this.#onStdout(chunk));
    proc.stderr.on('data', (chunk: Buffer) => this.#onStderr(chunk));
    // A write after the program died raises EPIPE here; the exit itself is what gets reported.
    proc.stdin.on('error', () => undefined);
    proc.stdout.on('error', () => undefined);
    proc.stderr.on('error', () => undefined);
    if (proc.finished !== undefined) {
      const finish = () => this.#finish(this.#now());
      void proc.finished.then(finish, finish);
    }
    void proc.exited.then(async (exit) => {
      // Late ends (the header's): an exit that comes before the sandbox answered the ask waits for its answer (or the
      // backstop, or a stop), which says whether this end may be judged on its reading at all.
      const late = this.#late;
      if (late !== null && late.answer === undefined) await late.settled;
      if (this.#timer !== null) clearTimeout(this.#timer);
      this.#clearBackstop();
      this.#clearLate();
      if (this.#endAt === null) this.#endAt = this.#now();
      // The program clock (the header's): an end at the exit with the driver's wall over the budget is the timeout.
      if (this.#stopped === null && this.#overBudget()) this.#stopped = { kind: 'timeout' };
      // A late end (the header's) that came with no reading, the sandbox having said the program was gone: judged here at
      // the exit (lateUnreadStop), a wrapper's death among them (#614). Any other answer stopped the program already.
      if (this.#stopped === null && this.#late !== null && this.#late.answer === true && this.#programWall() === null) this.#stopped = lateUnreadStop(exit, this.proc.endReadingWithheld === true);
      this.#tellLate();
      if (this.#opts.stdout.mode === 'lines' && this.#partialBytes > 0 && this.#stopped === null) {
        this.#stopped = { kind: 'violation', message: 'stdout ended inside a line (no trailing newline)' };
      }
      this.#exit = exit;
      this.#rejectWaiter(new Stopped(this.#stopped ?? { kind: 'exited', exit }));
      this.#notify();
    });
  }

  /** How the program was stopped early, or null. */
  get stopped(): StopReason | null {
    return this.#stopped;
  }

  /** The program's exit, once it has exited. */
  get exit(): SandboxExit | null {
    return this.#exit;
  }

  /** When the program ended (the header's end: the process's `finished`, else its exit), or null while it runs. */
  get endedAt(): number | null {
    return this.#endAt;
  }

  /** When the program began to run (the budget's start: startedAt, or the process's `started`), or null while it has not. */
  get runningAt(): number | null {
    return this.#runningAt;
  }

  /** The budget, in ms: SupervisorOptions.budgetMs, or what extendBudget (or atDeadline) raised it to since. */
  get budgetMs(): number {
    return this.#budgetMs;
  }

  /**
   * Wall clock: raise the budget to `ms` (from the program's start; the header's moving budget). Monotone and idempotent:
   * a budget at or under the current one changes nothing, so it is never shortened; one above it moves the deadline out
   * while the program runs (a timeout already called stays called). Returns the budget as it stands.
   */
  extendBudget(ms: number): number {
    if (this.budgetClock !== 'wall') throw new TypeError('extendBudget runs on the wall clock alone');
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= this.#budgetMs) return this.#budgetMs;
    this.#budgetMs = ms;
    // While atDeadline is asked, its answer arms the deadline (or stops); before the start #begin arms it.
    if (!this.#asking && this.#timer !== null) this.#armWall();
    return this.#budgetMs;
  }

  /**
   * ms from the program's start until now, or until its end once it has ended (the header's end); 0 while it has not
   * started, less every pause (the header's Turns; wallMs is the total). On the think clock: the spans a reply was
   * expected in, the open one until now (or the end).
   */
  elapsedMs(): number {
    if (this.budgetClock === 'think') return this.#charged + (this.#chargeFrom === null ? 0 : (this.#endAt ?? this.#now()) - this.#chargeFrom);
    return this.#programWall() ?? this.#wallElapsed();
  }

  /** The budget left: all of it while the program has not started, what was left at its end once it has ended. */
  remainingMs(): number {
    return this.budgetMs - this.elapsedMs();
  }

  /** The total wall: ms from the program's start until now, or until its end once it has ended, every pause included; 0 while it has not started. */
  wallMs(): number {
    const own = this.#programWall();
    if (own !== null) return own;
    return this.#runningAt === null ? 0 : (this.#endAt ?? this.#now()) - this.#runningAt;
  }

  /** Whether the budget is paused (the header's Turns). */
  get paused(): boolean {
    return this.#paused;
  }

  /** Wall clock (the header's Turns): pause the budget now (the harness takes the turn); its timer stops, the backstop's runs on. Idempotent. */
  pause(): void {
    if (this.budgetClock !== 'wall') throw new TypeError('pause runs on the wall clock alone');
    if (this.#paused) return;
    this.#paused = true;
    if (this.#runningAt === null) return;
    this.#pausedFrom = this.#endAt ?? this.#now();
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }

  /** Wall clock (the header's Turns): run the budget on now (the program takes the turn), its deadline the budget left. Idempotent. */
  resume(): void {
    if (this.budgetClock !== 'wall') throw new TypeError('resume runs on the wall clock alone');
    if (!this.#paused) return;
    this.#paused = false;
    if (this.#pausedFrom !== null) this.#pausedMs += Math.max(0, (this.#endAt ?? this.#now()) - this.#pausedFrom);
    this.#pausedFrom = null;
    if (!this.#asking) this.#armWall();
  }

  stderr(): Buffer {
    return Buffer.concat(this.#stderr);
  }

  stdoutCapture(): Buffer {
    return Buffer.concat(this.#stdoutCapture);
  }

  /** Accept exactly one stdout line from now on (call before writing the message it answers). On the think clock its span opens here, or at the start. */
  expectLine(): void {
    this.#throwIfStopped();
    this.#expecting = true;
    if (this.budgetClock === 'think' && this.#runningAt !== null) this.#charge(this.#now());
  }

  /** The line expectLine allowed. */
  nextLine(): Promise<string> {
    const queued = this.#queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.#stopped !== null) return Promise.reject(new Stopped(this.#stopped));
    if (this.#exit !== null) return Promise.reject(new Stopped({ kind: 'exited', exit: this.#exit }));
    return new Promise<string>((resolve, reject) => {
      this.#waiter = { resolve, reject };
    });
  }

  /** Write to stdin, waiting for the pipe to drain when it is full. */
  async write(text: string): Promise<void> {
    this.#throwIfStopped();
    if (this.#exit !== null) throw new Stopped({ kind: 'exited', exit: this.#exit });
    const ok = this.proc.stdin.write(text);
    if (ok) return;
    await new Promise<void>((resolve, reject) => {
      const done = () => {
        this.proc.stdin.off('drain', done);
        this.#listeners.delete(onChange);
        resolve();
      };
      const onChange = () => {
        if (this.#stopped !== null || this.#exit !== null) {
          this.proc.stdin.off('drain', done);
          this.#listeners.delete(onChange);
          reject(new Stopped(this.#stopped ?? { kind: 'exited', exit: this.#exit! }));
        }
      };
      this.proc.stdin.on('drain', done);
      this.#listeners.add(onChange);
    });
  }

  closeStdin(): void {
    if (!this.proc.stdin.destroyed && !this.proc.stdin.writableEnded) this.proc.stdin.end();
  }

  /**
   * Wait for the exit, at most `ms` of the program's clock (so counted from its start when it has not
   * started yet: `waitExit(remainingMs())` waits out the budget). Resolves the exit, or 'grace' when `ms`
   * passed first while the budget still had time; rejects with Stopped when the budget ran out or a
   * limit broke meanwhile. Once the program has ended (the header's end) its clock stands, so the grace never comes:
   * it waits for the exit.
   */
  async waitExit(ms: number): Promise<SandboxExit | 'grace'> {
    if (this.#exit !== null) return this.#exit;
    this.#throwIfStopped();
    return new Promise<SandboxExit | 'grace'>((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null;
      const due = (): void => {
        // Off the program clock, or on late ends alone with no late end to wait for: the grace at once, as ever.
        if (this.#opts.programClock !== true && !(this.#opts.programClock === 'late' && this.#lateCapable())) {
          this.#listeners.delete(onChange);
          resolve('grace');
          return;
        }
        // The program clock (the header's): the pending I/O first; an end it brings is waited out to the exit (onChange).
        afterPendingIo(() => {
          if (!this.#listeners.has(onChange) || this.#endAt !== null) return;
          // Late ends (the header's): a grace that falls with the deadline waits as the deadline does, for the end or the
          // stop (onChange); one that falls before the deadline's own turn looks again just after it.
          if (this.#lateCapable()) {
            if (this.#late !== null) return;
            const left = this.#budgetMs - this.#wallElapsed();
            if (left < LATE_GRACE_SLACK_MS && this.#stopped === null && this.#exit === null && !this.#killed) {
              timer = setTimeout(due, Math.max(1, Math.ceil(left) + 1));
              return;
            }
          }
          this.#listeners.delete(onChange);
          resolve('grace');
        });
      };
      const arm = () => {
        if (this.#endAt !== null) return;
        timer = setTimeout(due, Math.max(0, ms));
      };
      const onChange = () => {
        if (this.#exit !== null) {
          if (timer !== null) clearTimeout(timer);
          this.#listeners.delete(onChange);
          if (this.#stopped !== null && this.#stopped.kind !== 'exited') reject(new Stopped(this.#stopped));
          else resolve(this.#exit);
        } else if (this.#stopped !== null) {
          if (timer !== null) clearTimeout(timer);
          this.#listeners.delete(onChange);
          reject(new Stopped(this.#stopped));
        } else if (this.#endAt !== null) {
          if (timer !== null) clearTimeout(timer);
          timer = null;
        } else if (timer === null && this.#runningAt !== null) arm();
      };
      this.#listeners.add(onChange);
      if (this.#runningAt !== null) arm();
    });
  }

  /** Kill the program (if still running) and wait for it to be gone. */
  async kill(): Promise<void> {
    this.#killed = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#clearBackstop();
    this.#clearLate();
    this.#settleLate(null);
    await this.proc.kill();
  }

  /** Record a violation found by the harness (bad reply, cap exceeded) and kill the program. */
  violate(message: string): Stopped {
    this.#stop({ kind: 'violation', message });
    return new Stopped(this.#stopped!);
  }

  // ---------------------------------------------------------------- internals

  #throwIfStopped(): void {
    if (this.#stopped !== null) throw new Stopped(this.#stopped);
  }

  /**
   * The program started at `at`: its clock and its budget run from then (a waitExit waiting on the start arms); on
   * the think clock, a reply already expected opens its span then.
   */
  #begin(at: number): void {
    if (this.#runningAt !== null || this.#exit !== null || this.#endAt !== null) return;
    this.#runningAt = at;
    // A budget paused before the start counts its pause from the start (the header's Turns).
    if (this.#paused) this.#pausedFrom = at;
    if (this.#stopped !== null || this.#killed) return;
    if (this.budgetClock === 'think') {
      if (this.#expecting) this.#charge(at);
    } else if (!this.#paused) this.#timer = setTimeout(() => this.#wallDue(), Math.max(0, this.budgetMs));
    const backstop = this.#opts.backstopMs;
    if (backstop !== undefined) this.#backstop = setTimeout(() => this.#backstopDue(), Math.max(0, backstop));
    this.#notify();
  }

  /** The program ended at `at` (the process's `finished`): its clock stands from then, and no budget timer runs on. */
  #finish(at: number): void {
    if (this.#endAt !== null || this.#exit !== null) return;
    this.#endAt = at;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    this.#clearBackstop();
    // The program clock (the header's): an end whose wall on the driver's clock passed the budget is the timeout,
    // whether it was read before the deadline or in the drain after it.
    if (this.#overBudget()) {
      this.#stop({ kind: 'timeout' });
      this.#tellLate();
      return;
    }
    const late = this.#late;
    if (late !== null) {
      // A late end (the header's) before the sandbox's answer: held, the backstop still running, until the answer judges
      // it (#answered); after its `true`, judged now.
      if (late.answer === true) this.#judgeLateEnd();
      this.#notify();
      return;
    }
    this.#notify();
  }

  /**
   * Late ends (the header's): the sandbox said the program is gone and its end has come. With a reading (at or within
   * the budget: over it the end stopped it already) the end stands, saved; with none it is judged at the exit.
   */
  #judgeLateEnd(): void {
    this.#clearLate();
    if (this.#programWall() !== null && this.#stopped === null) this.#tellLate('saved');
  }

  /** Late ends (the header's): the sandbox's answer to the ask, or null for none (cut, refused, by the backstop, a stop). */
  #settleLate(answer: boolean | null): void {
    const late = this.#late;
    if (late === null || late.answer !== undefined) return;
    late.answer = answer;
    late.settle();
  }

  /** Late ends (the header's): judge on the sandbox's answer, once it came (the first answer is the only one). */
  #answered(answer: boolean | null): void {
    const late = this.#late;
    if (late === null || late.answer !== undefined) return;
    this.#settleLate(answer);
    if (this.#stopped !== null || this.#exit !== null || this.#killed) return;
    if (answer === true) {
      // Gone: its end is waited for to the backstop (#lateDue), or judged now when it came first.
      if (this.#endAt !== null) this.#judgeLateEnd();
      return;
    }
    // Still running (false), or no word that it is gone (null): the timeout, as before the late wait, never the
    // harness's fault: an unanswered ask is no lever for a retry, and no end it brings is judged on its reading.
    this.#clearLate();
    this.#stop({ kind: 'timeout' });
    this.#tellLate(answer === false ? 'running' : 'unanswered');
  }

  /**
   * Late ends (the header's): the backstop fell due. No answer yet: unanswered, the timeout as before. The answer
   * `true` and no end: the harness's fault (no end read from a sandbox that said the program was gone).
   */
  #lateDue(): void {
    this.#lateTimer = null;
    const late = this.#late;
    if (late === null || this.#stopped !== null || this.#exit !== null || this.#killed) return;
    if (late.answer === undefined) {
      this.#answered(null);
      return;
    }
    if (late.answer === true && this.#endAt === null) {
      this.#stop({ kind: 'timeout', clock: 'end' });
      this.#tellLate('unread');
    }
  }

  /** Late ends (the header's): the program clock, and a driver that can ask its sandbox whether the program is still there. */
  #lateCapable(): boolean {
    const b = this.proc.lateEndBackstopMs;
    const clock = this.#opts.programClock;
    return (clock === true || clock === 'late') && typeof this.proc.programEnded === 'function' && typeof b === 'number' && Number.isFinite(b) && b > 0;
  }

  /**
   * Late ends (the header's): the deadline fell due with no end read. False when this run has none (the caller times it
   * out); else the sandbox is asked and the end waited for, to the backstop, and true.
   */
  #awaitLate(): boolean {
    if (!this.#lateCapable() || this.#runningAt === null || this.#late !== null || this.#stopped !== null || this.#exit !== null || this.#killed) return false;
    let settle: () => void = () => undefined;
    const settled = new Promise<void>((resolve) => (settle = resolve));
    this.#late = { told: false, answer: undefined, settled, settle };
    this.#lateTimer = setTimeout(() => this.#lateDue(), this.proc.lateEndBackstopMs!);
    const ask = this.proc.programEnded!;
    void Promise.resolve()
      .then(() => ask.call(this.proc))
      .then(
        (ended) => this.#answered(ended === true ? true : ended === false ? false : null),
        () => this.#answered(null),
      );
    this.#notify();
    return true;
  }

  #clearLate(): void {
    if (this.#lateTimer !== null) clearTimeout(this.#lateTimer);
    this.#lateTimer = null;
  }

  /** Late ends (the header's): tell onLateEnd once how the late end was judged (`judged`, or read from how it ended). */
  #tellLate(judged?: LateEnd['judged']): void {
    const late = this.#late;
    if (late === null || late.told) return;
    late.told = true;
    const own = this.#programWall();
    const stop = this.#stopped;
    const how: LateEnd['judged'] =
      judged ??
      (stop?.kind === 'timeout' && stop.clock === 'end'
        ? 'unread'
        : stop?.kind === 'timeout' || (own !== null && own > this.#budgetMs)
          ? 'timeout'
          : own === null
            ? 'unread'
            : 'saved');
    const at = this.#endAt ?? this.#now();
    try {
      this.#opts.onLateEnd?.({ judged: how, budgetMs: this.#budgetMs, programWallMs: own, hostWallMs: this.#runningAt === null ? 0 : at - this.#runningAt });
    } catch {
      // Told, never in the way of the run.
    }
  }

  /** The program clock (the header's): it ended with the driver's reading of its wall over the budget (at the budget is within it). */
  #overBudget(): boolean {
    const own = this.#programWall();
    return own !== null && own > this.#budgetMs;
  }

  /** The program clock (the header's): the driver's reading of the program's wall once it has ended with one; null otherwise. */
  #programWall(): number | null {
    const clock = this.#opts.programClock;
    if ((clock !== true && clock !== 'late') || this.#endAt === null) return null;
    // Late ends alone (the header's): an end read in time is on this process's clock, never the reading.
    if (clock === 'late' && this.#late === null) return null;
    const own = this.proc.programWallMs;
    return typeof own === 'number' && Number.isFinite(own) && own >= 0 ? own : null;
  }

  /** Wall clock: the budget's clock (the header's Turns): from the start, less every pause. */
  #wallElapsed(): number {
    if (this.#runningAt === null) return 0;
    const to = this.#endAt ?? this.#now();
    return to - this.#runningAt - this.#pausedMs - (this.#pausedFrom === null ? 0 : Math.max(0, to - this.#pausedFrom));
  }

  /** Wall clock: the deadline moved (extendBudget, an atDeadline answer, a resume): its timer set again to the budget left; none while paused. */
  #armWall(): void {
    if (this.#runningAt === null || this.#endAt !== null || this.#stopped !== null || this.#exit !== null || this.#killed || this.#paused) return;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#wallDue(), Math.max(0, this.#budgetMs - this.#wallElapsed()));
  }

  /**
   * The backstop fell due (the header's Turns): the total wall passed backstopMs. A budget already spent is the
   * program's timeout, as its own deadline would have called it; otherwise the backstop's stop, the harness's fault.
   */
  #backstopDue(): void {
    this.#backstop = null;
    if (this.#endAt !== null || this.#stopped !== null || this.#exit !== null || this.#killed) return;
    this.#stop(this.#wallElapsed() >= this.#budgetMs && !this.#asking ? { kind: 'timeout' } : { kind: 'timeout', clock: 'total' });
  }

  #clearBackstop(): void {
    if (this.#backstop !== null) clearTimeout(this.#backstop);
    this.#backstop = null;
  }

  /**
   * Wall clock: the deadline fell due. Without atDeadline the timeout, as ever; with it, asked once: a budget it raises
   * (or one extendBudget raised meanwhile) runs on to the new deadline, else the timeout.
   */
  #wallDue(): void {
    const ask = this.#opts.atDeadline;
    if (this.#endAt !== null) return;
    if (ask === undefined) {
      // The program clock (the header's): the pending I/O first; an end it brings is the program's, never its timeout.
      if (this.#opts.programClock === true) {
        afterPendingIo(() => {
          // No end yet: a late end waited for (the header's Late ends), else the timeout.
          if (this.#endAt === null && !this.#awaitLate()) this.#stop({ kind: 'timeout' });
        });
        return;
      }
      // Late ends alone (the header's): at the deadline, as off the program clock, but a late end waited for.
      if (this.#opts.programClock === 'late' && this.#awaitLate()) return;
      this.#stop({ kind: 'timeout' });
      return;
    }
    if (this.#stopped !== null || this.#exit !== null || this.#killed || this.#asking) return;
    this.#asking = true;
    const before = this.#budgetMs;
    void Promise.resolve()
      .then(ask)
      .then(
        (ms) => {
          this.extendBudget(ms);
        },
        () => undefined,
      )
      .then(() => {
        this.#asking = false;
        if (this.#killed || this.#endAt !== null) return;
        if (this.#budgetMs > before) this.#armWall();
        else this.#stop({ kind: 'timeout' });
      });
  }

  /** Think clock: open a span at `at` (none while one is open, or once the program has stopped), its timer set to the budget left. */
  #charge(at: number): void {
    if (this.#chargeFrom !== null || this.#endAt !== null || this.#stopped !== null || this.#exit !== null || this.#killed) return;
    this.#chargeFrom = at;
    this.#timer = setTimeout(() => {
      if (this.#endAt === null) this.#stop({ kind: 'timeout', clock: 'think' });
    }, Math.max(0, this.budgetMs - this.#charged));
  }

  /** Think clock: close the open span now (the expected line came), or at the program's end when a line it wrote before it came after. */
  #uncharge(): void {
    if (this.#chargeFrom === null) return;
    this.#charged += (this.#endAt ?? this.#now()) - this.#chargeFrom;
    this.#chargeFrom = null;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }

  #stop(reason: StopReason): void {
    if (this.#stopped !== null || this.#exit !== null) return;
    this.#stopped = reason;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#clearBackstop();
    this.#clearLate();
    this.#settleLate(null);
    this.#rejectWaiter(new Stopped(reason));
    this.#notify();
    void this.proc.kill();
  }

  #rejectWaiter(err: Stopped): void {
    const w = this.#waiter;
    this.#waiter = null;
    w?.reject(err);
  }

  #notify(): void {
    for (const l of [...this.#listeners]) l();
  }

  #onStderr(chunk: Buffer): void {
    if (this.#stopped !== null) return;
    const room = this.#opts.maxStderrBytes - this.#stderrBytes;
    if (chunk.length > room) {
      if (room > 0) this.#stderr.push(chunk.subarray(0, room));
      this.#stderrBytes = this.#opts.maxStderrBytes;
      this.#stop({ kind: 'violation', message: `stderr passed ${this.#opts.maxStderrBytes} bytes` });
      return;
    }
    this.#stderr.push(chunk);
    this.#stderrBytes += chunk.length;
  }

  #onStdout(chunk: Buffer): void {
    if (this.#stopped !== null) return;
    const mode = this.#opts.stdout;
    if (mode.mode === 'capture') {
      if (this.#stdoutBytes + chunk.length > mode.maxBytes) {
        this.#stop({ kind: 'violation', message: `stdout passed ${mode.maxBytes} bytes` });
        return;
      }
      this.#stdoutCapture.push(chunk);
      this.#stdoutBytes += chunk.length;
      return;
    }
    let start = 0;
    for (let nl = chunk.indexOf(NEWLINE); nl !== -1; nl = chunk.indexOf(NEWLINE, start)) {
      const piece = chunk.subarray(start, nl);
      start = nl + 1;
      if (this.#partialBytes + piece.length > mode.maxLineBytes) {
        this.#stop({ kind: 'violation', message: `stdout line is over ${mode.maxLineBytes} bytes` });
        return;
      }
      const bytes = this.#partialBytes === 0 ? piece : Buffer.concat([...this.#partial, piece]);
      this.#partial = [];
      this.#partialBytes = 0;
      if (!this.#line(bytes)) return;
    }
    const rest = chunk.subarray(start);
    if (rest.length > 0) {
      if (this.#partialBytes + rest.length > mode.maxLineBytes) {
        this.#stop({ kind: 'violation', message: `stdout line is over ${mode.maxLineBytes} bytes` });
        return;
      }
      this.#partial.push(rest);
      this.#partialBytes += rest.length;
    }
  }

  /** One complete stdout line; false once the program was stopped. */
  #line(bytes: Buffer): boolean {
    let text: string;
    try {
      text = this.#decoder.decode(bytes);
    } catch {
      this.#stop({ kind: 'violation', message: 'stdout line is not valid UTF-8' });
      return false;
    }
    if (!this.#expecting) {
      this.#stop({ kind: 'violation', message: 'stdout line arrived while no reply was expected (out of lockstep)' });
      return false;
    }
    this.#expecting = false;
    if (this.budgetClock === 'think') this.#uncharge();
    // The reply hands the turn back (the header's Turns): the budget stops as it arrives, not when the harness reads it.
    else if (this.#opts.pauseOnLine === true) this.pause();
    const w = this.#waiter;
    if (w !== null) {
      this.#waiter = null;
      w.resolve(text);
    } else {
      this.#queue.push(text);
    }
    return true;
  }
}

/**
 * How a late end that came with no reading is judged at its exit (the header's Late ends): an exit the driver failed
 * (its `error`) is left as it is, null, so its caller reads it as the driver's failure in the driver's own words, unless
 * the driver marks it its wrapper's death (SandboxExit.wrapperDied, #614: k8s.ts K8sProcess #unexplained), which the
 * program, the wrapper's own uid, can bring about: past its deadline that is its timeout, never a retry; the
 * program's own clean end (a status under 128, 0 among them: it ended by itself, its reading lost on the way) is the
 * timeout of clock `end`, the harness's fault; an end by a signal or a status of 128 or more (137: out of memory,
 * evicted, killed from inside; a signal's 128+n) is the program's own kill, past its deadline: its timeout, as
 * before, never a retry. So is a clean end whose reading the program itself can have withheld (`withheld`: the driver's
 * SandboxProcess.endReadingWithheld, #595): its start reading came and its wrapper, the program's own uid, printed the
 * sentinel and no end reading, which no relay loses alone.
 */
export function lateUnreadStop(exit: SandboxExit, withheld = false): StopReason | null {
  if (exit.error !== undefined) return exit.wrapperDied === true ? { kind: 'timeout' } : null;
  if (exit.signal !== null || exit.code === null || exit.code >= 128) return { kind: 'timeout' };
  if (withheld) return { kind: 'timeout' };
  return { kind: 'timeout', clock: 'end' };
}

/**
 * Run `fn` once the event loop has taken in the I/O pending now (the header's Program clock): two turns of the loop,
 * each with its poll phase before the check phase setImmediate runs in, so a line a held loop left unread is read first.
 */
function afterPendingIo(fn: () => void): void {
  setImmediate(() => setImmediate(fn));
}
