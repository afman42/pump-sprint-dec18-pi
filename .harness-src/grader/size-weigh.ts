// The entry's code size as a grader process takes it from a snapshot in its blob store (grader/size.ts weighCodeSize):
// grader/worker.ts for every grade and regrade, cli/grade-local.ts for a local grade and a field's entries, so all of
// them read the same bytes and weigh them the same way.
//
//   the bytes    under the compressed count, every counted entry whole (asked by grader/size.ts weighCodeSize).
//                Each blob it reads (a regular file's bytes, a symlink's target text) is streamed from the blob
//                store the grade materialises its snapshot from (BlobStore.openRead: the plain file or its .zst
//                unpacked), every chunk hashed and the asked bytes kept, in an ArrayBuffer of its own (so it moves
//                to the thread, never a pooled slab); a blob missing, or whose stream does not hash to its sha256 at
//                its size, is RepoIntakeError snapshot_corrupt, as materializing the snapshot finds it
//   the bound    counted entries whose stream passes the model's bound (sim/size-model.ts SIZE_MODEL_MODELED_BYTES,
//                1 MiB) have no compressed size: weighCodeSize refuses them from the index alone
//                (SizeModelBoundError), before a blob is opened, so one weigh holds at most 1 MiB of entry bytes,
//                plus one read chunk of a blob in flight and the model's tables (two copies of about 34 MB: the
//                state after its primer, kept for the thread's life, and the copy a weigh codes on), whatever the
//                snapshot holds (up to its 1 GiB cap)
//   the weigh    sim/size-model.ts compressedSizeMilli, run as the off-thread task grader.size-compressed
//                (.cosmos/rules/off-thread.mdc): the bytes moved to the thread (transfer), its answer a number. A
//                oneshot thread, since a weigh takes up to some seconds (about 7 s for the model's full MiB on an
//                M-series core, 0.26 s more for the primer on a thread's first weigh) and the pooled lane's
//                long-lived threads serve the process's quick tasks. A lane that is full (OFFTHREAD_SATURATED: its 2
//                threads busy and its queue of 8 taken, a final-grading burst's) is WAITED out, never failed on
//                (weighWaitingForRoom: the run asked again, a quarter second on and doubling to 5 s, jittered, for up
//                to WEIGH_ROOM_WAIT_MS, stopped at the grade's abort); only past that wait does the saturation reject.
//                And the weighs never fill the lane themselves: a process puts at most weighGateWidthOf of them in it
//                at once (its threads and a quarter of its queue, WEIGH_QUEUE_FREE places always left), the rest
//                waiting their turn in arrival order, so the lane's other tasks (grader/judge-heat-tasks.ts), which do
//                not wait, keep room through a burst.
//                SUP-006988, 6 Dec 2026: the radar final's 18,231 grade-final jobs met the lane full on all three of
//                their attempts (retryLimit 2, a minute's backoff), and entries ended `failed` on it. A pool that
//                cannot run it otherwise (a timeout, a thread that died, the pool stopped) rejects, and the job
//                retries: the model never runs on a grader process's thread. The one other weigher is the command
//                line's (cli/grade-local.ts hands `weigh`): an entrant's own process, not a server's, and inside the
//                kit's one-file bundle (server/kit/cli-bundle.ts) no pool thread can start, since
//                server/offthread/pool.ts finds its thread module beside import.meta.url, the bundle's own
//   bytes count  'bytes-all-files' reads and weighs nothing: codeSize over the index, as before
//
// Not scoring source (grader/version.ts SCORER_SOURCES): what is counted, and how the answer is written, is
// grader/size.ts's; the weight is sim/size-model.ts's; this module only fetches bytes that their sha256 pins and
// hands them over.

import type { ProgramSizeT } from '../contracts/competition.ts';
import type { ScoreSizeT } from '../contracts/score.ts';
import { createHash } from 'node:crypto';
import { BlobCorruptError, BlobNotFoundError, type BlobStore } from '../server/blobstore.ts';
import { defineOffThreadTask, offThreadStats, runOffThread } from '../server/offthread/index.ts';
import { RepoIntakeError } from '../server/repos/errors.ts';
import type { SizeModelFile } from '../sim/size-model.ts';
import { weighCodeSize, type CountedSecrets, type SizedEntry, type StarterFile } from './size.ts';

/** The size model's weigh off the main thread: sim/size-model.ts compressedSizeMilli itself, its input the files, its answer thousandths of a byte. */
export const compressedSizeTask = defineOffThreadTask<typeof import('../sim/size-model.ts').compressedSizeMilli>(
  'grader.size-compressed',
  new URL('../sim/size-model.ts', import.meta.url).href,
  'compressedSizeMilli',
  { lane: 'oneshot', heapMb: 256, timeoutMs: 180_000 },
);

/**
 * How long one weigh waits for room on a saturated oneshot lane before the saturation rejects (the header's `the
 * weigh`): 20 minutes, far inside a grade job's expiry (server/jobs.ts SEND_OPTIONS, 4 h, its heartbeat refreshed
 * throughout), and long past a burst's weighs ahead of it (at most ~7 s each, two at once).
 */
export const WEIGH_ROOM_WAIT_MS = 20 * 60_000;

/** The first pause before a saturated weigh is asked again; it doubles each time, up to WEIGH_ROOM_PAUSE_MAX_MS. */
export const WEIGH_ROOM_PAUSE_MS = 250;

/** The longest pause between a saturated weigh's asks. */
export const WEIGH_ROOM_PAUSE_MAX_MS = 5_000;

/** What weighWaitingForRoom waits with: its bound, its clock and its pause (a test's own). */
export interface WeighRoomOptions {
  waitMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** `ms` passed, or `signal`'s abort, which rejects with its reason (as signal.throwIfAborted throws it). */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Whether `err` is a lane's refusal for want of room (OFFTHREAD_SATURATED): the run never started, its input never moved. */
function isSaturated(err: unknown): boolean {
  return err instanceof Error && (err as { code?: unknown }).code === 'OFFTHREAD_SATURATED';
}

/**
 * `attempt` (one run on the off-thread pool) until it is not refused OFFTHREAD_SATURATED: each refusal waited out with a
 * pause from WEIGH_ROOM_PAUSE_MS doubling to WEIGH_ROOM_PAUSE_MAX_MS (each jittered to between half and all of it), for
 * up to `o.waitMs` (WEIGH_ROOM_WAIT_MS) from the first ask; past it the last refusal rejects as it came. Any other
 * rejection rejects at once; `signal`'s abort ends a pause with its reason. A refusal never started the run, so its
 * input is asked again as it was (pool.ts refuses before it moves the transfer list); each ask after the first is handed
 * the refusal before it (`refused`), null on the first.
 */
export async function weighWaitingForRoom<T>(attempt: (refused: Error | null) => Promise<T>, signal?: AbortSignal, o: WeighRoomOptions = {}): Promise<T> {
  const waitMs = o.waitMs ?? WEIGH_ROOM_WAIT_MS;
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? pause;
  const until = now() + waitMs;
  let next = WEIGH_ROOM_PAUSE_MS;
  let refused: Error | null = null;
  for (;;) {
    try {
      return await attempt(refused);
    } catch (err) {
      if (!isSaturated(err)) throw err;
      refused = err as Error;
      const left = until - now();
      if (left <= 0) throw err;
      await sleep(Math.max(1, Math.min(left, Math.round(next * (0.5 + Math.random() / 2)))), signal);
      next = Math.min(next * 2, WEIGH_ROOM_PAUSE_MAX_MS);
    }
  }
}

/**
 * The oneshot queue places a burst of weighs always leaves to the lane's other tasks (the grader's judge-heat record end,
 * kept read, kept check and large record load: grader/judge-heat-tasks.ts, which never wait for room): a waiting weigh
 * re-asks within seconds of a place freeing, so without this bound a final-grading burst would hold the queue full for
 * its whole length and refuse them throughout (weighGateWidthOf).
 */
export const WEIGH_QUEUE_FREE = 4;

/** At most this share of the oneshot queue (1/n, rounded down) holds weighs (weighGateWidthOf). */
export const WEIGH_QUEUE_SHARE_DIVISOR = 4;

/**
 * How many weighs this process puts in the oneshot lane at once (running or queued there), given the lane's size
 * (`max` threads, `queueMax` queue places, offThreadStats): every thread, and a quarter of the queue but never past
 * WEIGH_QUEUE_FREE places left free; at least one. The grader's lane (2 threads, a queue of 8): 2 + 2 = 4, 6 places free.
 */
export function weighGateWidthOf(lane: { max: number; queueMax: number }): number {
  const share = Math.max(0, Math.min(Math.floor(lane.queueMax / WEIGH_QUEUE_SHARE_DIVISOR), lane.queueMax - WEIGH_QUEUE_FREE));
  return Math.max(1, lane.max + share);
}

/** One weigh waiting its turn at the gate. */
interface GateWaiter {
  admit: () => void;
}

/** The weighs in the lane now (holding a place at the gate), and those waiting their turn, first come first. */
let weighsIn = 0;
const weighsWaiting: GateWaiter[] = [];

/** The gate's width now, read off the process's pool (its oneshot lane's threads and queue, as configured). */
function gateWidth(): number {
  return weighGateWidthOf(offThreadStats().lanes.oneshot);
}

/** Admit the waiting weighs, first come first, while the gate has room. */
function admitWaiting(): void {
  while (weighsWaiting.length > 0 && weighsIn < gateWidth()) {
    weighsIn += 1;
    weighsWaiting.shift()!.admit();
  }
}

/**
 * A place at the weighs' gate (weighGateWidthOf), in arrival order: its release, called once the weigh is done with the
 * lane. Rejects with `signal`'s reason at its abort while waiting, its turn given up.
 */
function enterWeighGate(signal?: AbortSignal): Promise<() => void> {
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    weighsIn -= 1;
    admitWaiting();
  };
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (weighsWaiting.length === 0 && weighsIn < gateWidth()) {
    weighsIn += 1;
    return Promise.resolve(release);
  }
  return new Promise<() => void>((resolve, reject) => {
    const waiter: GateWaiter = {
      admit: () => {
        signal?.removeEventListener('abort', onAbort);
        resolve(release);
      },
    };
    const onAbort = (): void => {
      const at = weighsWaiting.indexOf(waiter);
      if (at >= 0) weighsWaiting.splice(at, 1);
      reject(signal!.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    weighsWaiting.push(waiter);
  });
}

/** The weighs' gate now (a test's read): weighs in the lane, weighs waiting their turn, and its width. */
export function weighGateStats(): { inLane: number; waiting: number; width: number } {
  return { inLane: weighsIn, waiting: weighsWaiting.length, width: gateWidth() };
}

/**
 * `files` weighed by the size model on an off-thread pool thread, their bytes moved there (detached here). At most
 * weighGateWidthOf weighs of this process are in the oneshot lane at once, the rest waiting their turn in arrival order
 * (stopped at `signal`'s abort), so a burst leaves the lane's other tasks room; a full lane all the same is waited out
 * (weighWaitingForRoom), never failed on until WEIGH_ROOM_WAIT_MS has passed.
 */
export async function weighOffThread(files: SizeModelFile[], signal?: AbortSignal, room: WeighRoomOptions = {}): Promise<number> {
  const transfer = new Set<ArrayBuffer>();
  const sent = files.map((f) => {
    let bytes = f.bytes;
    // Moved only when the view is the whole of an ArrayBuffer of its own, not yet moved: else a copy is.
    if (!(bytes.buffer instanceof ArrayBuffer) || bytes.byteOffset !== 0 || bytes.byteLength !== bytes.buffer.byteLength || transfer.has(bytes.buffer)) bytes = new Uint8Array(bytes);
    transfer.add(bytes.buffer as ArrayBuffer);
    return { path: f.path, bytes };
  });
  const buffers = [...transfer];
  const release = await enterWeighGate(signal);
  try {
    return await weighWaitingForRoom(
      (refused) => {
        // A refusal moves nothing; should a buffer be detached all the same, the input is no longer whole: never weighed short.
        if (refused !== null && buffers.some((b) => b.detached)) {
          return Promise.reject(new Error(`${compressedSizeTask.name}: its input was moved by a refused run, so it is not asked again`, { cause: refused }));
        }
        return runOffThread(compressedSizeTask, sent, { transfer: buffers, ...(signal === undefined ? {} : { signal }) });
      },
      signal,
      room,
    );
  } finally {
    release();
  }
}

/**
 * The reader snapshotCodeSize hands weighCodeSize: an entry's first `bytes` bytes from `blobs` (weighCodeSize asks
 * them all), its blob streamed whole through its sha256 (any rest hashed, never kept), stopped at `signal`'s abort. A blob
 * missing, longer or shorter than its entry's size, or not hashing to its sha256, is RepoIntakeError snapshot_corrupt.
 */
export function snapshotReader(blobs: Pick<BlobStore, 'openRead'>, signal?: AbortSignal): (e: SizedEntry, bytes: number) => Promise<Uint8Array> {
  return async (e, bytes) => {
    signal?.throwIfAborted();
    let stream: Awaited<ReturnType<BlobStore['openRead']>>;
    try {
      stream = await blobs.openRead(e.sha256);
    } catch (err) {
      if (err instanceof BlobNotFoundError) throw new RepoIntakeError('snapshot_corrupt', `blob for ${e.path} is missing`, { cause: err });
      throw err;
    }
    const kept = new Uint8Array(bytes);
    const hash = createHash('sha256');
    let n = 0;
    try {
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        signal?.throwIfAborted();
        hash.update(chunk);
        if (n < bytes) kept.set(chunk.subarray(0, Math.min(chunk.byteLength, bytes - n)), n);
        n += chunk.byteLength;
        if (n > e.size) break; // longer than its entry: no use reading on
      }
    } catch (err) {
      if (err instanceof BlobCorruptError) throw new RepoIntakeError('snapshot_corrupt', `blob for ${e.path} is corrupt`, { cause: err });
      throw err;
    } finally {
      stream.destroy();
    }
    if (n !== e.size || hash.digest('hex') !== e.sha256) throw new RepoIntakeError('snapshot_corrupt', `blob for ${e.path} is corrupt`);
    return kept;
  };
}

/**
 * How snapshotCodeSize weighs: `signal` stops it; `weigh` is the command line's own weigher (the header), absent the
 * off-thread pool's; `secrets` the entry's secrets as a count under `count_secrets: true` counts them (grader/size.ts
 * countSecrets of the rows every run of the entry gets), read by no count without the switch.
 */
export interface SnapshotCodeSizeOptions {
  signal?: AbortSignal | undefined;
  weigh?: (files: SizeModelFile[]) => Promise<number>;
  secrets?: CountedSecrets | undefined;
}

/**
 * The entry's code size under `count` over its snapshot's `entries`, less the kit's `starter` files kept as handed
 * (grader/size.ts weighCodeSize): under the compressed count the counted entries read from `blobs` (snapshotReader) and weighed
 * off the main thread (weighOffThread, or o.weigh), stopped at o.signal's abort; under 'bytes-all-files' codeSize,
 * nothing read. Under `count_secrets: true` o.secrets added (grader/size.ts: the header's entry secrets).
 */
export function snapshotCodeSize(count: ProgramSizeT, entries: readonly SizedEntry[], starter: readonly StarterFile[], blobs: BlobStore, o: SnapshotCodeSizeOptions = {}): Promise<ScoreSizeT> {
  const { signal } = o;
  return weighCodeSize(
    count,
    entries,
    starter,
    {
      read: snapshotReader(blobs, signal),
      weigh: (files) => {
        signal?.throwIfAborted();
        return o.weigh === undefined ? weighOffThread(files, signal) : o.weigh(files);
      },
    },
    o.secrets,
  );
}
