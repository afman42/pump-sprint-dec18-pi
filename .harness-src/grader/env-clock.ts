// The env clock: a trial's replay hands its env the live pass's clock, so a game an env decided on time on the live pass
// is decided the same way on the replay (SUP-007898, tiny-checkers-01-run-20261201's final: 23 of 47 runs, the house
// baseline among them, ended `nondeterministic`, 139 trials all `state_mismatch`).
//
// Why. A trial's replay must export the live pass's state.json byte for byte (grader/agent.ts finishPass, REPLAY
// state_mismatch). An env that decides anything on its own wall clock (a move limit, a clock for the whole trial: a
// tiny engine env loses a game on time and writes the loss into state.json, competitions/tiny-checkers-01
// src/server/match.ts) reads another clock on the replay, so an entry that runs against that clock replays differently
// whatever its code: a deterministic node-count search that ran 360 s of its 360 s clock lost game 17 on time on the live
// pass and game 18 on the replay. That is the platform's nondeterminism, never the entry's; dev trials never replay
// (grader/worker.ts, `practice once`), so dev never showed it.
//
// The seam every trial env shares. Every agent/v1 env is a node22 program the harness starts (grader/agent.ts runPass,
// runPodPass: envProgram), and an env that keeps time reads the process's monotonic clock, `performance.now()`
// (node:perf_hooks; the same object as globalThis.performance). So the harness, not the env, owns the clock: an env whose
// competition has a row here runs under a launcher the pass writes (envClockLauncherSource) that first loads the clock
// shim (envClockShimSource) and only then imports the env's own program, unchanged, from its sealed directory (mounted
// read-only at ENV_CODE_MOUNT in a container; its host path on the process driver). The shim replaces
// performance.now() in the env's process:
//   LIVE    each reading is the real clock's, and kept; as the process exits (the env's SIGTERM handler ends it with
//           process.exit, as every env's export contract asks) the shim appends ONE line to the env's call log
//           (grader/agent.ts ENV_LOG_FILE, /state/calls.ndjson): {"clock":ENV_CLOCK_FORMAT,"mode":"live","readings":
//           [...]}, every reading in order, each a double as JSON writes it (exactly: JSON numbers round-trip). The call
//           log is stored on every pass (TrialPass.env_log_sha256, run_trial.env_log_sha256) and never compared, so the
//           tape rides in a record every replay can already read: no column, no new blob kind.
//   REPLAY  the harness reads that line out of the live pass's stored call log (ReplaySource.env_log_sha256; clockLineOf)
//           and stages its readings as ENV_CLOCK_TAPE beside the shim (with none, a tape of no readings: tapeText); the
//           env's n-th reading is the live pass's n-th.
//           An env's readings come in an order its requests fix (one request served at a time, as every env's contract
//           has it), so an entry that sends the same requests reads the same clock, and a game decided on time on the
//           live pass is decided the same way, whatever the replay's own pace. Past the tape's end (an entry that asked
//           something else) the clock runs on from the tape's last reading at the real clock's pace, monotonic still,
//           and the replay's own line says so (`served` short of its readings): an entry that truly differs (unseeded
//           randomness, its own clock deciding its moves) sends other moves, its state.json differs, and the replay
//           ends state_mismatch as ever.
// The replay's line names the tape it was given and how much of it it served, so a state_mismatch on an env clock says
// whether the replay's env read the live pass's clock through (TrialPass.env_clock; a run flag, envClockFlag).
//
// What a row costs an env. Its code runs from ENV_CODE_MOUNT rather than /bot (where the launcher sits), so an env that
// names /bot by path, reads anything of its clock elsewhere (Date.now(), new Date(), process.hrtime), or arms a timer
// (setTimeout, setInterval: it fires on the real clock, at moments no request fixes), is no candidate until it does
// not: tiny-checkers-01's bundle reads performance.now() alone (three calls: the Gauntlet's clock, and the call log's
// `ms` around each request), arms no timer and names no /bot (tests/unit/grader-env-clock.test.ts reads every row's). The env's `ms` in its call log is read off the same
// clock, so on a replay it is the live pass's figure: a contest with a house clock (grader/house-clock.ts, which reads
// `ms` to move the entry's deadline) cannot also have a row here (checkEnvClocks refuses it). Nor can a contest whose
// harness names a target (a house lane its env calls): Node's fetch (undici) reads performance.now() itself, three times
// a call on Node 26 (measured 8 Dec 2026), at moments its sockets decide, so its readings would land among the env's in
// no order the requests fix (grader/agent.ts checkRunOptions refuses the pair).
//
// A live pass of a contest with a row whose env log holds no live clock line (the env never exited by its own hand) is
// void `env`: its replay could not read its clock, and so is one whose line dropped readings past MAX_CLOCK_READINGS. A
// replay given no tape runs on the real clock, as before, and its state_mismatch says why (EnvClockSource): handed no
// env log of its live pass, or a log with no tape (a live pass recorded before this). A log named that the blob store
// does not hold (or holds damaged) is the platform's storage fault, never the entrant's: the replay is void `cassette`,
// as a missing cassette is (grader/agent.ts envClockTape).
// A final kit of such a contest carries each trial's live env log (cli/kit.ts kitRunEnvLogPath, kit level 170), so the
// public verifier's replay (cli/verify-result.ts --replay) reads the same clock.
//
// How an env opts in: a row here, keyed by its competition's slug, or by its home's for every run of the home
// (`<home>-run-<yyyymmdd>`, server/releases/own-slugs.ts OWN_SLUG: OWN_RUN_SLUG), once its bundle is read to meet the two conditions
// above (a performance.now() clock alone, no /bot path). The row is the harness's, so a sealed env opts in with no
// rebuild and no new seal: tiny-checkers-01-run-20261201's env (env_sha256 76eeda41…) runs byte for byte as sealed.
// An env with a per-move clock and an env with a whole-trial clock are the same case here: each is a reading at each
// request. tiny-chess-02's env is the same design as tiny-checkers-01's and the next candidate; tiny-chess-01's has a
// house clock row and so cannot take one.
//
// This file imports nothing, as house-clock.ts: so the kit's command line and a Job read the registry as the grader does,
// and every byte that decides a replay's clock is a harness source (grader/version.ts HARNESS_SOURCES, which a file under
// server/ is not). The run-slug grammar is copied from server/releases/own-slugs.ts OWN_SLUG for that reason
// (OWN_RUN_SLUG; tests/unit/grader-env-clock.test.ts holds the two equal).

/** The clock line's format, in the call log (`clock`) and the staged tape (`format`). */
export const ENV_CLOCK_FORMAT = 'makefun/env-clock/v1';
/** Where an env under a clock reads its own program from in a container (types.ts MOUNT_POINTS `/env`, read-only). */
export const ENV_CODE_MOUNT = '/env';
/** The launcher the env's process starts from (its /bot in a container): the shim, then the env's own program. */
export const ENV_CLOCK_LAUNCHER = 'launch.mjs';
/** The shim beside it. */
export const ENV_CLOCK_SHIM = 'env-clock.mjs';
/** The replay's tape beside it: {"format": ENV_CLOCK_FORMAT, "readings": [...]}, the live pass's readings. */
export const ENV_CLOCK_TAPE = 'env-clock-tape.json';
/** The prefix of a pass's run flag (envClockFlag). */
export const ENV_CLOCK_FLAG_PREFIX = 'env_clock:';
/** The most readings a tape holds: about 40 bytes each, so a call log grows by at most ~80 MiB (STATE_RETURNS is 256). */
export const MAX_CLOCK_READINGS = 2_000_000;

/** A contest's env clock: the timing source the shim serves (performance.now() alone, for now). */
export interface EnvClockRow {
  readonly source: 'performance.now';
}

/** The registry, by competition slug or home slug (one row each). */
export type EnvClocks = Readonly<Record<string, EnvClockRow>>;

/**
 * Every contest whose env decides on its own clock and replays on the live pass's. tiny-checkers-01: its env loses a game
 * on time past a 10 s move limit or its 360 s trial clock (CLOCK_MS_PER_GAME 15,000 ms a game, 24 games;
 * src/server/match.ts overTime), every run of the home with it.
 */
export const ENV_CLOCKS: EnvClocks = Object.freeze({
  'tiny-checkers-01': Object.freeze({ source: 'performance.now' }),
});

/** A run of a home: `<home>-run-<yyyymmdd>`, the home the first group (server/releases/own-slugs.ts OWN_SLUG, copied). */
export const OWN_RUN_SLUG = /^([a-z0-9][a-z0-9-]{1,40})-run-(\d{8})$/;

/** The slug a row is looked up by: the slug itself when it has one, else a home run's home (`<home>-run-<yyyymmdd>`). */
function rowKey(slug: string, clocks: EnvClocks): string | null {
  if (Object.hasOwn(clocks, slug)) return slug;
  const m = OWN_RUN_SLUG.exec(slug);
  return m !== null && Object.hasOwn(clocks, m[1]!) ? m[1]! : null;
}

/** A contest's env clock row (its own, else its home's), or null when it has none (or no slug is known). */
export function envClockOf(slug: string | null | undefined, clocks: EnvClocks = ENV_CLOCKS): EnvClockRow | null {
  if (typeof slug !== 'string') return null;
  const key = rowKey(slug, clocks);
  if (key === null) return null;
  const row = clocks[key]!;
  if (row === null || typeof row !== 'object' || row.source !== 'performance.now') {
    throw new RangeError(`${key}'s env clock names its source, performance.now, got ${JSON.stringify((row as { source?: unknown } | null)?.source)}`);
  }
  return row;
}

/**
 * Refuses a contest with both an env clock and a house clock (house-clock.ts reads the env log's `ms`, which an env
 * clock makes the live pass's on a replay): `hasHouseClock` is whether `slug` has a house clock row.
 */
export function checkEnvClocks(slug: string | null | undefined, hasHouseClock: boolean, clocks: EnvClocks = ENV_CLOCKS): EnvClockRow | null {
  const row = envClockOf(slug, clocks);
  if (row !== null && hasHouseClock) {
    throw new RangeError(`${String(slug)} has both an env clock and a house clock: a house clock reads the env's \`ms\`, which on a replay under an env clock are the live pass's`);
  }
  return row;
}

/** One clock line of an env's call log, as the shim writes it. */
export interface EnvClockLine {
  mode: 'live' | 'replay';
  /** Every reading the env's process took of performance.now(), in order. */
  readings: number[];
  /** REPLAY: how many readings the tape it was given held; null with none (and on a live pass). */
  tape: number | null;
  /** REPLAY: how many of the tape's readings it served (the rest of its readings ran on past the tape); 0 live. */
  served: number;
  /**
   * The readings the shim took but did not keep, past MAX_CLOCK_READINGS (`readings` holds the first MAX_CLOCK_READINGS):
   * a live pass that dropped any is void (grader/agent.ts finishPass), as its tape could not replay its whole clock.
   */
  dropped: number;
}

/** A number the shim can have read: a finite double from 0. */
const reading = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/**
 * The last clock line in an env's call log text (the shim writes one, last, as the process exits), or null when it holds
 * none. A line is the shim's when it is a JSON object whose `clock` is ENV_CLOCK_FORMAT; one that is that but malformed
 * (readings not finite numbers from 0 in non-decreasing order, past MAX_CLOCK_READINGS, a mode that is neither) is a
 * RangeError: the log is the record a replay reads its clock from, never guessed at. Every other line is the env's own.
 */
export function clockLineOf(text: string): EnvClockLine | null {
  let found: EnvClockLine | null = null;
  for (const line of text.split('\n')) {
    if (!line.startsWith('{"clock":')) continue;
    let doc: unknown;
    try {
      doc = JSON.parse(line);
    } catch {
      continue;
    }
    if (doc === null || typeof doc !== 'object' || Array.isArray(doc) || (doc as { clock?: unknown }).clock !== ENV_CLOCK_FORMAT) continue;
    found = parseClockLine(doc as Record<string, unknown>);
  }
  return found;
}

function parseClockLine(d: Record<string, unknown>): EnvClockLine {
  const { mode, readings, tape, served } = d;
  const dropped = d.dropped ?? 0;
  if (mode !== 'live' && mode !== 'replay') throw new RangeError(`an env clock line's mode is live or replay, got ${JSON.stringify(mode)}`);
  if (!Array.isArray(readings) || readings.length > MAX_CLOCK_READINGS) throw new RangeError(`an env clock line holds at most ${MAX_CLOCK_READINGS} readings, as an array`);
  for (let i = 0; i < readings.length; i++) {
    if (!reading(readings[i]) || (i > 0 && readings[i] < readings[i - 1])) throw new RangeError(`an env clock line's reading ${i} is no monotonic clock's (${JSON.stringify(readings[i])})`);
  }
  const whole = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
  if (!(tape === null || whole(tape)) || !whole(served) || (tape === null ? served !== 0 : served > tape) || served > readings.length) {
    throw new RangeError(`an env clock line's tape ${JSON.stringify(tape)} and served ${JSON.stringify(served)} are no counts of its readings`);
  }
  if (mode === 'live' && (tape !== null || served !== 0)) throw new RangeError('a live env clock line is given no tape');
  if (!whole(dropped) || (dropped > 0 && readings.length !== MAX_CLOCK_READINGS)) throw new RangeError(`an env clock line's dropped ${JSON.stringify(dropped)} is no count past its ${MAX_CLOCK_READINGS} kept readings`);
  return { mode, readings: readings as number[], tape: tape as number | null, served: served as number, dropped };
}

/**
 * The staged tape's text (ENV_CLOCK_TAPE), which every replay under an env clock is given: the live pass's readings, which
 * the shim serves in order, or `readings` null when there is no tape to serve (the env then runs on the real clock, and
 * its line still says it was a replay's, tape null).
 */
export function tapeText(live: EnvClockLine | null): string {
  if (live !== null && live.mode !== 'live') throw new RangeError('a replay reads its clock from its live pass, never from another replay');
  if (live !== null && live.dropped > 0) throw new RangeError(`a live pass that dropped ${live.dropped} clock readings holds no whole tape`);
  return `${JSON.stringify({ format: ENV_CLOCK_FORMAT, readings: live === null ? null : live.readings })}\n`;
}

/**
 * The clock shim (ENV_CLOCK_SHIM, the header): performance.now() in the env's process replaced before the env loads,
 * each reading kept, served from ENV_CLOCK_TAPE beside it when there is one; one clock line appended to the env's call
 * log as the process exits (its state directory: MAKEFUN_STATE_DIR on the process driver, /state in a container, as
 * every env finds it). `max`: the most readings its line keeps (MAX_CLOCK_READINGS; a test hands a small one), the rest
 * counted as `dropped`.
 */
export function envClockShimSource(max: number = MAX_CLOCK_READINGS): string {
  if (!Number.isSafeInteger(max) || max < 1) throw new RangeError(`a shim keeps a whole number of readings from 1, got ${max}`);
  return [
    "// grader/env-clock.ts's clock shim: the env's performance.now(), kept (LIVE) or served from the live pass's tape (REPLAY).",
    "import { appendFileSync, readFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "import { performance } from 'node:perf_hooks';",
    `const FORMAT = ${JSON.stringify(ENV_CLOCK_FORMAT)};`,
    `const MAX = ${max};`,
    'const stateDir = process.env.MAKEFUN_STATE_DIR ? process.env.MAKEFUN_STATE_DIR : "/state";',
    `const log = join(stateDir, ${JSON.stringify('calls.ndjson')});`,
    'let replay = false;',
    'let tape = null;',
    'try {',
    `  const doc = JSON.parse(readFileSync(new URL(${JSON.stringify(`./${ENV_CLOCK_TAPE}`)}, import.meta.url), 'utf8'));`,
    '  if (doc === null || doc.format !== FORMAT || !(doc.readings === null || Array.isArray(doc.readings))) throw new Error(`the env clock tape is no ${FORMAT} tape`);',
    '  replay = true;',
    '  tape = doc.readings;',
    '} catch (err) {',
    "  if (err === null || typeof err !== 'object' || err.code !== 'ENOENT') throw err;",
    '}',
    'const real = performance.now.bind(performance);',
    'const readings = [];',
    'let served = 0;',
    'let lastTape = 0;',
    'let lastReal = 0;',
    'let dropped = 0;',
    'performance.now = function now() {',
    '  const t = real();',
    '  let v = t;',
    '  if (tape !== null && served < tape.length) {',
    '    v = tape[served++];',
    '    lastTape = v;',
    '    lastReal = t;',
    '  } else if (tape !== null && served > 0) {',
    '    v = lastTape + (t - lastReal);',
    '  }',
    '  if (readings.length < MAX) readings.push(v);',
    '  else dropped++;',
    '  return v;',
    '};',
    "process.on('exit', () => {",
    "  const line = { clock: FORMAT, mode: replay ? 'replay' : 'live', readings, tape: tape === null ? null : tape.length, served, dropped };",
    '  try {',
    "    appendFileSync(log, JSON.stringify(line) + '\\n');",
    '  } catch {}',
    '});',
    '',
  ].join('\n');
}

/**
 * The launcher (ENV_CLOCK_LAUNCHER, the header): the shim first (a static import, evaluated before this module's body),
 * then the env's own program at `target` (ENV_CODE_MOUNT/<script> in a container, its host path on the process driver),
 * with process.argv[1] naming it. `tail` is what runs between them (grader/agent.ts launcherSource's process-driver
 * lines: stdin's end as the SIGTERM a container gets), none in a container.
 */
export function envClockLauncherSource(target: string, tail: readonly string[] = []): string {
  return [
    "// grader/env-clock.ts's launcher: the env clock's shim, then the env's own program, unchanged.",
    `import ${JSON.stringify(`./${ENV_CLOCK_SHIM}`)};`,
    "import { pathToFileURL } from 'node:url';",
    `const target = ${JSON.stringify(target)};`,
    'process.argv[1] = target;',
    ...tail,
    'await import(pathToFileURL(target).href);',
    '',
  ].join('\n');
}

/** What a pass under an env clock records (TrialPass.env_clock): its own line's counts, as its env log holds it. */
export interface EnvClockPass {
  /** How many readings its env took (kept and dropped alike). */
  readings: number;
  /** REPLAY: the tape's readings (null: no tape, the real clock); LIVE: null. */
  tape: number | null;
  /** REPLAY: how many of them it served; LIVE: 0. */
  served: number;
  /** How many readings it took past MAX_CLOCK_READINGS and did not keep (EnvClockLine.dropped). */
  dropped: number;
}

/** A pass's record of its line. */
export function envClockPassOf(line: EnvClockLine): EnvClockPass {
  return { readings: line.readings.length + line.dropped, tape: line.tape, served: line.served, dropped: line.dropped };
}

/**
 * Where a replay's tape came from (grader/agent.ts stageEnvCode): `tape` the live pass's clock line; `no_log` no env log
 * of its live pass was handed (ReplaySource.env_log_sha256 absent); `no_tape` the log holds no live clock line (a live
 * pass recorded before env clocks). On both but `tape` the replay's env runs on the real clock. A log named that the blob
 * store does not hold is no source: the replay is void `cassette` (agent.ts envClockTape).
 */
export type EnvClockSource = 'tape' | 'no_log' | 'no_tape';

/** Whether a replay read its live pass's clock through: a tape, every reading of it served, and no reading past it. */
export function servedWhole(c: EnvClockPass): boolean {
  return c.tape !== null && c.served === c.tape && c.readings === c.tape;
}

/** The words a replay's state_mismatch adds of its clock (the header): what it read of its live pass's, and why not. */
export function envClockWords(c: EnvClockPass | null, source: EnvClockSource | null = null): string {
  if (source === 'no_log') return '; this replay was handed no env log of its live pass, so its env ran on the real clock';
  if (c === null) return "; its env wrote no clock line, so whether it read the live pass's clock is unknown";
  if (c.tape === null) return "; its env ran on the real clock: the live pass's call log holds no clock tape";
  if (servedWhole(c)) return `; its env read the live pass's clock through (${c.tape} readings), so the entry's own requests differed`;
  return `; its env read ${c.served} of the live pass's ${c.tape} clock readings and ${c.readings} in all: its requests differed from the live pass's`;
}

/** A pass's run flag: `env_clock:t<trial>.<pass>.<live|replay>:readings=<n>,tape=<n|none>,served=<n>,dropped=<n>`. */
export function envClockFlag(trialIndex: number, pass: number, mode: 'live' | 'replay', c: EnvClockPass): string {
  return `${ENV_CLOCK_FLAG_PREFIX}t${trialIndex}.${pass}.${mode}:readings=${c.readings},tape=${c.tape === null ? 'none' : c.tape},served=${c.served},dropped=${c.dropped}`;
}
