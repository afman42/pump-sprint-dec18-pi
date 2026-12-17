// BTC Ledger's lockstep engine (btc-ledger/v1): the candle lines a bot reads, one decision line back for each, and
// the score of what it answered. grader/run.ts executeLockstep drives it over BTC_LEDGER_LOCKSTEP, its line codec; the
// replay and the score are ledger.ts's reviewed LedgerEngine and scoreOf, never a second implementation.
//
// The wire (rules-draft.md "The input line" and "The order"). The bot reads only candle lines and writes one decision
// line per candle line. It never sees a hello, its balance or a done message: BTC_LEDGER_HELLO and BTC_LEDGER_DONE
// encode to '' and executeLockstep writes nothing for them (run.ts LockstepProtocol.encode). One batch is one candle
// line, `seq` the global line index 0..lines-1, in step order and, within a step, the universe's order:
//
//   {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}\n
//
// keys in that order, no spaces; open, high, low and close the step's BTC-quoted candle (sim/btc-ledger/dataset.ts,
// ledger.ts btcQuotedCandle) as decimal pBTC per unit, volume its v (always 0: the recordings carry none).
//
// The reply never fails the run: any answer that is not a well-formed decision is a hold (ledger.ts parseDecision), so
// parseLedgerReply always answers ok with no orders, and the reply's text is kept as its normalised decision token
// (contracts/btc-ledger.ts BtcLedgerDecisionToken: 'h' hold, 'b<pct>' buy, 's<pct>' sell, 'x' not well formed). Two
// garbage answers that differ in text are the same decision, so two executions of one bot give byte-equal action logs;
// lineOfToken gives back a line parseDecision reads as the same decision, so the replay's input is re-derived exactly.
// The platform's own limits still fail a run (grader/run.ts header, sandbox/io.ts Supervisor): a line over 64 KiB or not
// UTF-8, a second line for one candle, output after the last, exiting before the last line is answered.
//
// Equivalence with the rules' timing: the lines sent are the same whatever the bot answers (it sees nothing but
// candles), so recording its answers and running the reviewed replay once at the end (replayBtcLedger: ledger.ts
// runLedger with a `decide` that replays the tokens in line order) is exactly the rules' step-by-step result, the fills
// before the next step's first line and the after_end and no_candle rejections included.

import { z } from 'zod';
import { BTC_LEDGER_PROTOCOL, BtcLedgerDecisionToken, type BtcLedgerDecisionTokenT, type BtcLedgerMetricsT } from '../../contracts/btc-ledger.ts';
import { Sha256Hex } from '../../contracts/primitives.ts';
import type { LockstepEngine } from '../bars/engine.ts';
import { ACTION_LOG_FORMAT, SimDataError, SimProtocolError } from '../engine.ts';
import type { BtcLedgerDataset } from './dataset.ts';
import { LedgerDataError, parseDecision, runLedger, type Decision, type LedgerCandle, type LedgerEngine, type LedgerScore } from './ledger.ts';

/** The engine's hello: never written (encodeLedgerLine gives '' for it), the bot's first line is its first candle. */
export const BTC_LEDGER_HELLO = Object.freeze({ type: 'hello' as const });
/** The engine's done: never written either; stdin closes after the last candle line's reply and the bot reads EOF. */
export const BTC_LEDGER_DONE = Object.freeze({ type: 'done' as const });

export type BtcLedgerHello = typeof BTC_LEDGER_HELLO;
export type BtcLedgerDone = typeof BTC_LEDGER_DONE;

/** One candle line: its global index `seq`, the step it closes at, and the BTC-quoted candle. */
export interface BtcLedgerBatch {
  seq: number;
  step: number;
  candle: LedgerCandle;
}

/** One answer, as the driver hands it to the engine: no orders (the driver's cap is 1 and never reached), the decision's token. */
export interface BtcLedgerReply {
  orders: readonly [];
  token: BtcLedgerDecisionTokenT;
}

/** What the bot did: one normalised decision token per candle line, in line order, and the window it answered. */
export const BtcLedgerActionLog = z
  .strictObject({
    format: z.literal(ACTION_LOG_FORMAT),
    protocol: z.literal(BTC_LEDGER_PROTOCOL),
    /** The dataset row's digest (the manifest's canonical sha256). */
    dataset_sha256: Sha256Hex,
    /** The candle lines sent. */
    lines: z.int().min(1),
    /** One per line, in line order. */
    decisions: z.array(BtcLedgerDecisionToken),
  })
  .refine((l) => l.decisions.length === l.lines, { message: 'one decision per line' });
export type BtcLedgerActionLogT = z.infer<typeof BtcLedgerActionLog>;

/** A decision as its token: null (not well formed) 'x', hold 'h', buy 20 'b20', sell 100 's100'. */
export function tokenOf(d: Decision | null): BtcLedgerDecisionTokenT {
  if (d === null) return 'x';
  if (d.action === 'hold') return 'h';
  return `${d.action === 'buy' ? 'b' : 's'}${d.pct}`;
}

/** A token as an answer line parseDecision reads back as the same decision: 'x' the empty line (not JSON, so not well formed). */
export function lineOfToken(t: BtcLedgerDecisionTokenT): string {
  if (t === 'x') return '';
  if (t === 'h') return '{"action":"hold"}';
  const m = /^([bs])(\d+)$/.exec(t);
  if (m === null) throw new SimDataError(`${JSON.stringify(t)} is not a decision token`);
  return `{"action":"${m[1] === 'b' ? 'buy' : 'sell'}","pct":${Number(m[2])}}`;
}

/** One harness message as the line written to the bot: '' for hello and done (nothing is written), a candle line for a batch. */
export function encodeLedgerLine(msg: BtcLedgerHello | BtcLedgerBatch | BtcLedgerDone): string {
  if (!('candle' in msg)) return '';
  const c = msg.candle;
  return `{"asset":${JSON.stringify(c.asset)},"t":${c.t},"open":"${c.o}","high":"${c.h}","low":"${c.l}","close":"${c.c}","volume":"${c.v}"}\n`;
}

/** One line the bot wrote, as its decision's token (ledger.ts parseDecision): always ok, anything not well formed 'x'. */
export function parseLedgerReply(text: string): { ok: true; reply: BtcLedgerReply } {
  return { ok: true, reply: { orders: [], token: tokenOf(parseDecision(text)) } };
}

/**
 * The candle-line codec executeLockstep drives btc-ledger/v1 over (the header's wire), in the shape of grader/run.ts
 * LockstepProtocol (hello, batch, done, BtcLedgerReply), as sim/clmm/engine.ts CLMM_LOCKSTEP is.
 */
export const BTC_LEDGER_LOCKSTEP: {
  encode(msg: BtcLedgerHello | BtcLedgerBatch | BtcLedgerDone): string;
  parseLine(line: string): { ok: true; reply: BtcLedgerReply } | { ok: false; reason: string };
  replyOrderCap(hello: BtcLedgerHello): number;
} = {
  encode: encodeLedgerLine,
  parseLine: parseLedgerReply,
  replyOrderCap: () => 1,
};

/** What a finished btc-ledger/v1 execution carries (run.ts LockstepRun): never aborted, and its action log. */
export interface BtcLedgerRun {
  aborted: null;
  action_log: BtcLedgerActionLogT;
}

/** Every candle line of a window in the order it is sent: step by step, each step's candles in the universe's order. */
function linesOf(dataset: BtcLedgerDataset): { step: number; candle: LedgerCandle }[] {
  const out: { step: number; candle: LedgerCandle }[] = [];
  dataset.steps.forEach((s, step) => {
    for (const candle of s) out.push({ step, candle });
  });
  return out;
}

/**
 * The lockstep engine of one execution (the header): hands out the window's candle lines one at a time, records each
 * reply's token for the line it answers, and finishes with the action log. It owns no balance: the replay runs once,
 * at scoring (scoreBtcLedgerActionLog). Throws SimDataError for a window with no line to send.
 */
export class BtcLedgerLockstep implements LockstepEngine<BtcLedgerHello, BtcLedgerBatch, BtcLedgerDone, BtcLedgerRun> {
  readonly hello = BTC_LEDGER_HELLO;
  private readonly sha256: string;
  private readonly lines: readonly { step: number; candle: LedgerCandle }[];
  private readonly decisions: BtcLedgerDecisionTokenT[] = [];
  private next = 0;
  private awaiting: number | null = null;

  constructor(dataset: BtcLedgerDataset) {
    this.lines = linesOf(dataset);
    if (this.lines.length === 0) throw new SimDataError(`dataset ${dataset.sha256} has no candle line to send`);
    this.sha256 = dataset.sha256;
  }

  /** The next candle line, or null after the last; refused (SimProtocolError) while a line waits for its reply. */
  nextBatch(): BtcLedgerBatch | null {
    if (this.awaiting !== null) throw new SimProtocolError(`line ${this.awaiting} still waits for its reply`);
    if (this.next >= this.lines.length) return null;
    const { step, candle } = this.lines[this.next]!;
    this.awaiting = this.next;
    this.next += 1;
    return { seq: this.awaiting, step, candle };
  }

  /** Records the reply to the line handed out last; refused (SimProtocolError) when no line waits or the reply carries no token. */
  submit(reply: unknown): void {
    if (this.awaiting === null) throw new SimProtocolError('no line waits for a reply');
    const token = (reply as { token?: unknown } | null)?.token;
    const parsed = BtcLedgerDecisionToken.safeParse(token);
    if (!parsed.success) throw new SimProtocolError(`the reply to line ${this.awaiting} carries no decision token`);
    this.decisions.push(parsed.data);
    this.awaiting = null;
  }

  /** The done message and the action log; a harness fault (Error) before every line is answered. */
  finish(): { done: BtcLedgerDone; run: BtcLedgerRun } {
    if (this.awaiting !== null || this.next < this.lines.length) throw new Error(`the btc-ledger engine finished at line ${this.next} of ${this.lines.length}`);
    return {
      done: BTC_LEDGER_DONE,
      run: { aborted: null, action_log: { format: ACTION_LOG_FORMAT, protocol: BTC_LEDGER_PROTOCOL, dataset_sha256: this.sha256, lines: this.lines.length, decisions: [...this.decisions] } },
    };
  }
}

/**
 * The reviewed replay (ledger.ts runLedger) over the window with `decisions` as the bot's answers, one per candle line
 * in line order (lineOfToken gives each back as a line parseDecision reads): its engine (log, curve, balances) and score.
 * Throws SimDataError when the answers are not one per line, or the window is one LedgerEngine refuses.
 */
export function replayBtcLedger(dataset: BtcLedgerDataset, decisions: readonly BtcLedgerDecisionTokenT[]): { engine: LedgerEngine; score: LedgerScore } {
  if (decisions.length !== dataset.lines) throw new SimDataError(`${decisions.length} decisions for ${dataset.lines} candle lines`);
  let i = 0;
  let out: { engine: LedgerEngine; score: LedgerScore };
  try {
    out = runLedger(dataset.universe, dataset.steps, () => lineOfToken(decisions[i++]!));
  } catch (err) {
    if (err instanceof LedgerDataError) throw new SimDataError(`the window cannot replay: ${err.message}`);
    throw err;
  }
  if (i !== decisions.length) throw new SimDataError(`the replay asked for ${i} answers, the window sends ${decisions.length} lines`);
  return out;
}

/**
 * The btc-ledger/v1 score of an action log over its window (contracts/btc-ledger.ts BtcLedgerMetrics): the replay
 * (replayBtcLedger) scored by ledger.ts scoreOf, every amount a U64 decimal string. `minTrades` is the harness's
 * min_trades: an entry with fewer filled trades of its own is not compliant (ranks below every compliant one, takes no
 * prize). Throws SimDataError when the log is not this window's.
 */
export function scoreBtcLedgerActionLog(dataset: BtcLedgerDataset, log: BtcLedgerActionLogT, opts: { minTrades?: number } = {}): { metrics: BtcLedgerMetricsT; engine: LedgerEngine } {
  if (log.dataset_sha256 !== dataset.sha256) throw new SimDataError(`the action log answers dataset ${log.dataset_sha256}, not ${dataset.sha256}`);
  if (log.lines !== dataset.lines) throw new SimDataError(`the action log answers ${log.lines} lines, the window sends ${dataset.lines}`);
  const { engine, score } = replayBtcLedger(dataset, log.decisions);
  const minTrades = opts.minTrades ?? 1;
  const perAsset = new Map(dataset.universe.map((a) => [a, { trades: 0, fees: 0n }]));
  let fees = 0n;
  let rejected = 0;
  for (const e of engine.log) {
    if (e.kind === 'rejected') rejected += 1;
    if (e.kind !== 'fill' && e.kind !== 'close') continue;
    const row = perAsset.get(e.asset)!;
    if (e.kind === 'fill') row.trades += 1;
    row.fees += e.fee;
    fees += e.fee;
  }
  const tradesOk = score.trades >= minTrades;
  return {
    engine,
    metrics: {
      score_pbtc: score.score.toString(),
      final_pbtc: score.final.toString(),
      keep_num: score.keep_num.toString(),
      keep_den: score.keep_den.toString(),
      drawdown_ppm: Number(score.drawdown_ppm),
      trades: score.trades,
      rejected,
      lines: dataset.lines,
      fees_pbtc: fees.toString(),
      per_asset: dataset.universe.map((asset) => ({ asset, trades: perAsset.get(asset)!.trades, fees_pbtc: perAsset.get(asset)!.fees.toString() })),
      constraints: { min_trades: minTrades, trades_ok: tradesOk, compliant: tradesOk },
    },
  };
}
