// BTC Ledger's replay input, made at load from a frozen window's USD candles (grader/dataset.ts
// readFrozenBtcLedgerDataset reads and verifies the files; this module is pure). The window's files hold each
// recording's own 15-minute candles in USD at one shared scale (agent-fun/btc-ledger-dataset/v1, usd_scale 12); the
// BTC quoting is the reviewed exact arithmetic of ledger.ts btcQuotedCandle, run here, inside scorer source, so an L1
// regrade and a kit's grade-local re-derive every price the bot saw rather than trusting a collector's output.
//
// The steps (ledgerStepsOf): one per 15-minute close in the window, (start_ms, end_ms], step k closing at
// start_ms + (k + 1) * STEP_MS. A step holds, in the universe's order, btcQuotedCandle(asset, its candle, BTC's) of
// every universe asset that has a candle closing then, when BTC has one too. An asset with no candle gets no line at
// that step, and neither does any asset at a step where BTC has none (rules-draft.md: "An asset with no recorded
// candle at a step gets no line at that step"). The files carry no volume (the recorders read pool state, not trades),
// so every candle's v is 0 and the line's volume is "0".
//
// A candle off the window's 15-minute grid, outside it, or closing twice in one series is a LedgerDataError, as is a
// universe asset with no series: the reader turns it into its DatasetIntegrityError.

import { btcQuotedCandle, LedgerDataError, STEP_MS, type LedgerCandle, type QuoteCandle } from './ledger.ts';

/** A frozen window's 15-minute grid: its first close is start_ms + STEP_MS, its last end_ms, `steps` closes in all. */
export interface BtcLedgerWindow {
  start_ms: number;
  end_ms: number;
  steps: number;
}

/**
 * Which pool a frozen window's series was cut from (the manifest's sources[]: BTC first, then the universe's order):
 * the series, its token's mint and its pool. The plan holds them to the harness's sealed feed (grader/harnesses.ts
 * btcLedgerReplayIssue), so a window cut from other pools never grades.
 */
export interface BtcLedgerSource {
  series: string;
  mint: string;
  pool: string;
}

/**
 * A frozen BTC Ledger window, loaded: what the replay and its score read (sim/btc-ledger/engine.ts). `sha256` is the
 * dataset row's (the manifest's canonical digest: the run, its action log and its score name it); `sources` where
 * each series was cut from (BtcLedgerSource, BTC first); `steps` the BTC-quoted candles of each step (ledgerStepsOf);
 * `lines` how many candle lines the bot is sent, every step's together.
 */
export interface BtcLedgerDataset {
  sha256: string;
  universe: readonly string[];
  sources: readonly BtcLedgerSource[];
  window: BtcLedgerWindow;
  steps: readonly (readonly LedgerCandle[])[];
  lines: number;
}

/** One series' candle as a frozen file holds it (contracts/btc-ledger.ts BtcLedgerCandleLine): USD at usd_scale, decimal strings. */
export interface UsdCandleInput {
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
}

/** A file's candle as the quote candle btcQuotedCandle takes: its prices as BigInt, its volume 0 (the files hold none). */
export function quoteCandleOf(line: UsdCandleInput): QuoteCandle {
  return { t: line.t, o: BigInt(line.o), h: BigInt(line.h), l: BigInt(line.l), c: BigInt(line.c), v: 0n };
}

/** A series' candles by close, each checked on the window's grid and closing once; `what` names the series in a refusal. */
function byClose(what: string, candles: readonly QuoteCandle[], window: BtcLedgerWindow): Map<number, QuoteCandle> {
  const out = new Map<number, QuoteCandle>();
  for (const cd of candles) {
    if (!Number.isSafeInteger(cd.t) || cd.t <= window.start_ms || cd.t > window.end_ms || (cd.t - window.start_ms) % STEP_MS !== 0) {
      throw new LedgerDataError(`${what}'s candle closing at ${cd.t} is not a 15-minute close of the window (${window.start_ms}, ${window.end_ms}]`);
    }
    if (out.has(cd.t)) throw new LedgerDataError(`${what} has two candles closing at ${cd.t}`);
    out.set(cd.t, cd);
  }
  return out;
}

/**
 * The replay's steps over `window` (the header's steps): steps[k] the BTC-quoted candles closing at
 * start_ms + (k + 1) * STEP_MS, in `universe` order, each asset's only where it and BTC both have a candle then.
 */
export function ledgerStepsOf(universe: readonly string[], btc: readonly QuoteCandle[], assets: ReadonlyMap<string, readonly QuoteCandle[]>, window: BtcLedgerWindow): LedgerCandle[][] {
  if (!Number.isSafeInteger(window.steps) || window.steps < 1 || window.end_ms - window.start_ms !== window.steps * STEP_MS) {
    throw new LedgerDataError(`the window (${window.start_ms}, ${window.end_ms}] is not ${window.steps} 15-minute steps`);
  }
  const btcAt = byClose('BTC', btc, window);
  const assetAt = universe.map((asset) => {
    const series = assets.get(asset);
    if (series === undefined) throw new LedgerDataError(`the window carries no candles of ${asset}`);
    return [asset, byClose(asset, series, window)] as const;
  });
  const steps: LedgerCandle[][] = [];
  for (let k = 0; k < window.steps; k++) {
    const t = window.start_ms + (k + 1) * STEP_MS;
    const b = btcAt.get(t);
    const step: LedgerCandle[] = [];
    if (b !== undefined) {
      for (const [asset, at] of assetAt) {
        const a = at.get(t);
        if (a !== undefined) step.push(btcQuotedCandle(asset, a, b));
      }
    }
    steps.push(step);
  }
  return steps;
}

/** The loaded window (BtcLedgerDataset) of a verified manifest's facts (its sources among them) and its series' USD candles (ledgerStepsOf). */
export function btcLedgerDatasetOf(input: { sha256: string; universe: readonly string[]; sources: readonly BtcLedgerSource[]; window: BtcLedgerWindow; btc: readonly QuoteCandle[]; assets: ReadonlyMap<string, readonly QuoteCandle[]> }): BtcLedgerDataset {
  const steps = ledgerStepsOf(input.universe, input.btc, input.assets, input.window);
  return {
    sha256: input.sha256,
    universe: [...input.universe],
    sources: input.sources.map(({ series, mint, pool }) => ({ series, mint, pool })),
    window: { start_ms: input.window.start_ms, end_ms: input.window.end_ms, steps: input.window.steps },
    steps,
    lines: steps.reduce((n, s) => n + s.length, 0),
  };
}
