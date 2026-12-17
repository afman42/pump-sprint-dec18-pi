// agent-fun/btc-ledger/v1: the harness kind btc-ledger/v1 (a lockstep bot trading assets against BTC over frozen
// 15-minute candles, scored on the BTC it keeps and its worst drawdown), its line protocol, its dataset manifest and
// its score's performance block. The market model and the exact score are sim/btc-ledger/ledger.ts's (its header
// states every division); this module holds the wire and storage shapes only. competition.ts's Harness union holds
// BtcLedgerHarness and score.ts's Performance union BtcLedgerPerformance, so this module imports neither of them.
//
// The protocol. One JSON object per line (UTF-8, `\n`-terminated) each way, with nothing else on the wire: no hello,
// no balance, no done. The bot reads only candle lines and answers each with exactly one decision line, before the
// next candle line is sent (lockstep); after the last answer its stdin closes, and it should exit.
//
//   harness -> bot   {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//                    one per asset with a candle at a step, steps in order, the assets in the harness universe's
//                    order (BtcLedgerInputLine, keys in that order, no spaces). Prices are decimal integer strings
//                    in pBTC (10^-12 BTC) per whole unit of the asset (ledger.ts btcQuotedCandle); volume is always
//                    "0" (the house recorders read pool state, which has no volume)
//   bot -> harness   {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}, N a whole number from
//                    20 to 100 (BtcLedgerDecisionLine). Any other answer counts as a hold: the harness never refuses
//                    an answer (ledger.ts parseDecision decides), so the schema below is documentation
//
// The action log keeps each answer as a BtcLedgerDecisionToken, so two executions that answer the same decision in
// different bytes log the same thing: h a hold, x anything malformed (a hold, logged rejected), b<N> / s<N> a buy or
// sell of N percent.
//
// The dataset (BtcLedgerDatasetManifest): USD candles stored at one shared scale (usd_scale, USD x 10^12), one
// candles file a series (BTC's first, then each universe asset's), quoted to BTC at load (ledger.ts btcQuotedCandle).
//
//   <dir>/candles/BTC.ndjson.gz       BTC's candles, then one file per universe asset in universe order: one
//   <dir>/candles/<ASSET>.ndjson.gz   candle a line, btcLedgerCandleNdjsonLine's bytes, t strictly ascending, each
//                                     t a multiple of BTC_LEDGER_STEP_MS in (window.start_ms, window.end_ms]; a
//                                     step with no sample has no line and counts as a gap. gzip pinned
//                                     (collector/freeze.ts pinnedGzip)
//   <dir>/manifest.json               this manifest, written last (tmp + rename)
//
// dataset_sha256 is the sha256 of every file's decompressed NDJSON, concatenated in files[] order; a file's own
// sha256 and bytes are the file's as stored (gzip bytes), as bars-dataset.ts BarsDatasetFile's are.
//
// The performance (BtcLedgerMetrics): every amount an exact integer, serialised as a U64 decimal string; counts are
// integers. The rank key is score_pbtc, the tie-break final_pbtc; an entry with fewer than min_trades filled trades
// is not compliant and ranks below every compliant one.

import { z } from 'zod';
import { BarsVenue } from './bars-dataset.ts';
import { barsIssuer, barsOhlcIssues, BarsScale, BarSymbol, whenBarsValid, type BarsIssue } from './bars-protocol.ts';
import { IsoDateTime, Pubkey, Sha256Hex, Slot, Slug, U64 } from './primitives.ts';
import { MAX_BOT_LINE_BYTES, MAX_HARNESS_LINE_BYTES } from './protocol.ts';

/** The harness kind a competition bundle names (one of competition.ts HARNESS_KINDS, the last). */
export const BTC_LEDGER_HARNESS_KIND = 'btc-ledger/v1' as const;
export const BTC_LEDGER_PROTOCOL = 'agent-fun/btc-ledger/v1' as const;
export const BTC_LEDGER_PROTOCOL_SCHEMA_ID = 'https://make.fun/schemas/agent-fun/btc-ledger/v1.json';
export const BTC_LEDGER_DATASET_SCHEMA = 'agent-fun/btc-ledger-dataset/v1' as const;
/** One step: a 15-minute candle (ledger.ts STEP_MS). */
export const BTC_LEDGER_STEP_MS = 900_000;
/** The stored candles' scale: USD x 10^12 (every recording's price_scale is at most 12, so the rescale is exact). */
export const BTC_LEDGER_USD_SCALE = 12;
/** The most assets a universe holds. */
export const BTC_LEDGER_MAX_ASSETS = 8;
/** The quote: never a universe asset, and the series name of BTC's own candles file. */
export const BTC_LEDGER_QUOTE = 'BTC' as const;

/**
 * Sandbox runtimes: competition.ts RUNTIMES, repeated here because competition.ts imports this module (its Harness
 * union holds BtcLedgerHarness), and importing it back would be a cycle. tests/unit/contracts-btc-ledger.test.ts pins
 * the two lists equal.
 */
const Runtime = z.enum(['node22', 'python3.13']);

/** An asset traded against BTC, e.g. ETH: 1-20 of [A-Z0-9], never BTC itself (the quote). */
export const LedgerAsset = z.string().regex(/^(?!BTC$)[A-Z0-9]{1,20}$/, 'expected an asset ticker: 1-20 of [A-Z0-9], not BTC');

const FeedSeries = z.strictObject({ symbol: BarSymbol, mint: Pubkey, pool: Pubkey });

/**
 * Which pool each series is read from: BTC's, then each asset's (the recording's pools.json symbol, mint and pool).
 * The harness seals mints and pools only; which recordings and pools files they are cut from is the server's
 * (server/proposals/btc-ledger.ts BTC_LEDGER_FEED).
 */
export const BtcLedgerFeed = z.strictObject({
  btc: FeedSeries,
  assets: z.array(FeedSeries.extend({ asset: LedgerAsset })).min(1).max(BTC_LEDGER_MAX_ASSETS),
});

function distinctIssues(items: readonly string[], at: (string | number)[], what: string, issue: BarsIssue): void {
  const seen = new Set<string>();
  items.forEach((x, i) => {
    if (seen.has(x)) issue([...at, i], `${what} ${x} appears twice`);
    seen.add(x);
  });
}

/**
 * The harness block of a btc-ledger/v1 competition bundle. The literals pin ledger.ts's constants (START_PBTC,
 * FEE_BPS, MIN_TRADE_PCT, MAX_TRADE_PCT, STEP_MS); they are rules, not knobs: a change is a new kind version.
 */
export const BtcLedgerHarness = z
  .strictObject({
    kind: z.literal(BTC_LEDGER_HARNESS_KIND),
    protocol: z.literal(BTC_LEDGER_PROTOCOL),
    runtimes: z.array(Runtime).min(1),
    /** The assets traded against BTC, in line order (ETH, SOL, RAY). */
    universe: z.array(LedgerAsset).min(1).max(BTC_LEDGER_MAX_ASSETS),
    feed: BtcLedgerFeed,
    step_minutes: z.literal(15),
    /** The starting balance, pBTC: 1 BTC. */
    start_pbtc: z.literal('1000000000000'),
    fee_bps: z.literal(30),
    min_trade_pct: z.literal(20),
    max_trade_pct: z.literal(100),
    /** An entry with fewer filled trades ranks below every one with at least this many, and takes no prize. */
    min_trades: z.literal(1),
  })
  .superRefine((h, ctx) => {
    const issue = barsIssuer(ctx);
    distinctIssues(h.universe, ['universe'], 'asset', issue);
    const fed = h.feed.assets.map((a) => a.asset);
    if (fed.join(',') !== h.universe.join(',')) issue(['feed', 'assets'], `the feed's assets are [${fed.join(', ')}], the universe [${h.universe.join(', ')}]: one feed row an asset, in universe order`);
    distinctIssues([h.feed.btc.mint, ...h.feed.assets.map((a) => a.mint)], ['feed', 'mints'], 'mint', issue);
    distinctIssues([h.feed.btc.pool, ...h.feed.assets.map((a) => a.pool)], ['feed', 'pools'], 'pool', issue);
  }, whenBarsValid);

// ---------------------------------------------------------------- the line protocol

/** A candle line, harness -> bot. Key order on the wire: asset, t, open, high, low, close, volume. */
export const BtcLedgerInputLine = z.strictObject({
  asset: LedgerAsset,
  /** The candle's close, ms since the Unix epoch. */
  t: z.int().min(0),
  open: U64,
  high: U64,
  low: U64,
  close: U64,
  /** Always "0": the recordings carry no volume. */
  volume: z.literal('0'),
});

/** A decision line, bot -> harness. Documentation only: any other answer is a hold, never a refusal. */
export const BtcLedgerDecisionLine = z.union([
  z.strictObject({ action: z.literal('hold') }),
  z.strictObject({ action: z.enum(['buy', 'sell']), pct: z.int().min(20).max(100) }),
]);

/** One answer as the action log keeps it: h hold, x malformed, b<N> buy N%, s<N> sell N% (N 20..100). */
export const BtcLedgerDecisionToken = z.string().regex(/^(h|x|[bs](?:[2-9][0-9]|100))$/, 'expected a decision token: h, x, or b/s and a whole percent 20..100');

/**
 * The protocol as one JSON Schema (draft 2020-12) document: `$defs.harness_message` the candle line the bot reads,
 * `$defs.bot_message` the decision line it writes. Published in every btc-ledger competition kit as
 * protocol.schema.json.
 */
export function btcLedgerProtocolJsonSchema(): Record<string, unknown> {
  const strip = (schema: Record<string, unknown>) => {
    const { $schema: _drop, ...rest } = schema;
    return rest;
  };
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: BTC_LEDGER_PROTOCOL_SCHEMA_ID,
    title: BTC_LEDGER_PROTOCOL,
    description:
      `makefun BTC ledger protocol v1: newline-delimited JSON, one candle line harness -> bot on stdin, answered by exactly one decision line bot -> harness on stdout before the next is sent; nothing else is sent, and stdin closes after the last answer. Harness lines are at most ${MAX_HARNESS_LINE_BYTES} bytes, bot lines at most ${MAX_BOT_LINE_BYTES} bytes (UTF-8, the newline not counted). One line per asset with a candle at each 15-minute step, in the universe's order. Prices are integer decimal strings in pBTC (10^-12 BTC) per whole unit; volume is always "0". A decision buys or sells a whole percent (20 to 100) of total holdings, filled at the asset's next open with a 0.3% fee; any answer that is not a well-formed decision counts as a hold.`,
    $defs: {
      harness_message: strip(z.toJSONSchema(BtcLedgerInputLine, { io: 'output' }) as Record<string, unknown>),
      bot_message: strip(z.toJSONSchema(BtcLedgerDecisionLine, { io: 'input' }) as Record<string, unknown>),
    },
  };
}

// ---------------------------------------------------------------- the dataset

/** One stored USD candle (usd_scale): t its close, o the first sample, h the highest, l the lowest, c the last. */
export const BtcLedgerCandleLine = z
  .strictObject({
    t: z.int().min(0),
    o: U64,
    h: U64,
    l: U64,
    c: U64,
    samples: z.int().min(1),
    first_slot: Slot,
    last_slot: Slot,
  })
  .superRefine((b, ctx) => {
    const issue = barsIssuer(ctx);
    if (b.t % BTC_LEDGER_STEP_MS !== 0) issue(['t'], `t ${b.t} is not a multiple of ${BTC_LEDGER_STEP_MS} ms`);
    barsOhlcIssues(b, issue);
    if (b.first_slot > b.last_slot) issue(['last_slot'], 'last_slot is before first_slot');
    if (b.samples === 1) {
      if (!(b.o === b.h && b.h === b.l && b.l === b.c)) issue(['samples'], 'a one-sample candle has o = h = l = c');
      if (b.first_slot !== b.last_slot) issue(['samples'], 'a one-sample candle has first_slot = last_slot');
    }
  }, whenBarsValid);

/** A candles file line's canonical bytes: keys in BtcLedgerCandleLine's order, no spaces, `\n`-terminated. */
export function btcLedgerCandleNdjsonLine(c: BtcLedgerCandleLineT): string {
  const b = BtcLedgerCandleLine.parse(c);
  return `${JSON.stringify({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, samples: b.samples, first_slot: b.first_slot, last_slot: b.last_slot })}\n`;
}

/** A series: BTC (the quote's own USD candles) or a universe asset. */
export const BtcLedgerSeries = z.union([z.literal(BTC_LEDGER_QUOTE), LedgerAsset]);

/** A series' candles file, relative to the dataset root. */
export function btcLedgerFilePath(series: string): string {
  return `candles/${BtcLedgerSeries.parse(series)}.ndjson.gz`;
}

export const BtcLedgerSeriesFile = z.strictObject({
  series: BtcLedgerSeries,
  /** candles/<SERIES>.ndjson.gz (btcLedgerFilePath). */
  path: z.string().regex(/^candles\/[A-Z0-9]{1,20}\.ndjson\.gz$/, 'expected candles/<SERIES>.ndjson.gz'),
  /** sha256 of the file as stored (gzip bytes). */
  sha256: Sha256Hex,
  bytes: z.int().min(0),
  candles: z.int().min(0),
  /** Steps of the window with no candle: candles + gaps = window.steps. */
  gaps: z.int().min(0),
});

/** Where a series was cut from: its pool (pools.json) and the recording that sampled it. */
export const BtcLedgerSeriesSource = z.strictObject({
  series: BtcLedgerSeries,
  symbol: BarSymbol,
  mint: Pubkey,
  pool: Pubkey,
  venue: BarsVenue,
  /** The pool's quote: USDC, or SOL with the price chained through the SOL/USDC leg. */
  quote: z.enum(['USDC', 'SOL']),
  /** The recording's price scale, before the rescale to usd_scale. */
  price_scale: BarsScale,
  recording: Slug,
  record_sha256: Sha256Hex,
  pools_sha256: Sha256Hex,
  sample_every_ms: z.int().min(1),
  covered_until_ms: z.int().min(0),
});

export const BtcLedgerDatasetManifest = z
  .strictObject({
    schema: z.literal(BTC_LEDGER_DATASET_SCHEMA),
    id: Slug,
    /** accepted windows are graded; a rejected one is kept for inspection only. */
    status: z.enum(['accepted', 'rejected']),
    created_at: IsoDateTime,
    /** start_ms the first step's open, end_ms the last step's close, steps (end_ms - start_ms) / step_ms. */
    window: z.strictObject({ start_ms: z.int().min(0), end_ms: z.int().min(1), steps: z.int().min(1) }),
    step_ms: z.literal(BTC_LEDGER_STEP_MS),
    usd_scale: z.literal(BTC_LEDGER_USD_SCALE),
    universe: z.array(LedgerAsset).min(1).max(BTC_LEDGER_MAX_ASSETS),
    /** BTC first, then universe order. */
    sources: z.array(BtcLedgerSeriesSource).min(2).max(BTC_LEDGER_MAX_ASSETS + 1),
    /** BTC first, then universe order. */
    files: z.array(BtcLedgerSeriesFile).min(2).max(BTC_LEDGER_MAX_ASSETS + 1),
    /** sha256 of every file's decompressed NDJSON, concatenated in files[] order. */
    dataset_sha256: Sha256Hex,
    /** A freeze either finishes or writes no manifest. */
    fatal: z.null(),
  })
  .superRefine((m, ctx) => {
    const issue = barsIssuer(ctx);
    const { start_ms, end_ms, steps } = m.window;
    if (start_ms % m.step_ms !== 0) issue(['window', 'start_ms'], `start_ms is not a multiple of ${m.step_ms} ms`);
    if (end_ms % m.step_ms !== 0) issue(['window', 'end_ms'], `end_ms is not a multiple of ${m.step_ms} ms`);
    if (end_ms <= start_ms) issue(['window', 'end_ms'], 'end_ms must be after start_ms');
    else if ((end_ms - start_ms) / m.step_ms !== steps) issue(['window', 'steps'], `the window holds ${(end_ms - start_ms) / m.step_ms} steps, not ${steps}`);
    distinctIssues(m.universe, ['universe'], 'asset', issue);
    const series = [BTC_LEDGER_QUOTE, ...m.universe];
    if (m.sources.length !== series.length) issue(['sources'], `${m.sources.length} sources for ${series.length} series: BTC, then one an asset`);
    m.sources.forEach((s, i) => {
      if (series[i] !== undefined && s.series !== series[i]) issue(['sources', i, 'series'], `sources[${i}] is ${s.series}, not ${series[i]}: BTC first, then universe order`);
    });
    if (m.files.length !== series.length) issue(['files'], `${m.files.length} files for ${series.length} series: BTC, then one an asset`);
    m.files.forEach((f, i) => {
      if (series[i] !== undefined && f.series !== series[i]) issue(['files', i, 'series'], `files[${i}] is ${f.series}, not ${series[i]}: BTC first, then universe order`);
      if (f.path !== `candles/${f.series}.ndjson.gz`) issue(['files', i, 'path'], `${f.series}'s file is candles/${f.series}.ndjson.gz, not ${f.path}`);
      if (f.candles + f.gaps !== steps) issue(['files', i, 'gaps'], `${f.series}: candles ${f.candles} + gaps ${f.gaps} != the window's ${steps} steps`);
    });
  }, whenBarsValid);

// ---------------------------------------------------------------- the performance

export const BtcLedgerAssetMetrics = z.strictObject({
  asset: LedgerAsset,
  /** Filled orders of the bot's own in this asset. */
  trades: z.int().min(0),
  /** Fees paid on this asset: its fills and its closing sale. */
  fees_pbtc: U64,
});

export const BtcLedgerConstraints = z.strictObject({
  min_trades: z.int().min(1),
  trades_ok: z.boolean(),
  compliant: z.boolean(),
});

export const BtcLedgerMetrics = z
  .strictObject({
    /** floor(F x keep_num / keep_den): the rank key. */
    score_pbtc: U64,
    /** F, the final BTC balance after the closing sale. */
    final_pbtc: U64,
    /** 1 - D as the exact fraction e_w / peak_w at the worst step (ledger.ts scoreOf). */
    keep_num: U64,
    keep_den: U64,
    /** floor((keep_den - keep_num) x 10^6 / keep_den): shown, never ranked. */
    drawdown_ppm: z.int().min(0).max(1_000_000),
    /** Filled orders of the bot's own (the closing sale not counted). */
    trades: z.int().min(0),
    /** Decisions logged rejected (malformed included). */
    rejected: z.int().min(0),
    /** Candle lines sent, one decision each. */
    lines: z.int().min(1),
    /** Every fee paid, fills and the closing sale. */
    fees_pbtc: U64,
    per_asset: z.array(BtcLedgerAssetMetrics).max(BTC_LEDGER_MAX_ASSETS),
    constraints: BtcLedgerConstraints,
  })
  .superRefine((m, ctx) => {
    const issue = barsIssuer(ctx);
    const [num, den, final] = [BigInt(m.keep_num), BigInt(m.keep_den), BigInt(m.final_pbtc)];
    if (den === 0n) return issue(['keep_den'], 'keep_den is above 0');
    if (num > den) issue(['keep_num'], 'keep_num is at most keep_den: 1 - D is at most 1');
    const score = (final * num) / den;
    if (BigInt(m.score_pbtc) !== score) issue(['score_pbtc'], `score_pbtc is floor(final_pbtc x keep_num / keep_den) = ${score}, not ${m.score_pbtc}`);
    if (num <= den) {
      const ppm = ((den - num) * 1_000_000n) / den;
      if (BigInt(m.drawdown_ppm) !== ppm) issue(['drawdown_ppm'], `drawdown_ppm is floor((keep_den - keep_num) x 10^6 / keep_den) = ${ppm}, not ${m.drawdown_ppm}`);
    }
    if (m.trades + m.rejected > m.lines) issue(['rejected'], `trades ${m.trades} + rejected ${m.rejected} exceed the ${m.lines} lines: one decision a line`);
    distinctIssues(
      m.per_asset.map((a) => a.asset),
      ['per_asset'],
      'asset',
      issue,
    );
    const trades = m.per_asset.reduce((s, a) => s + a.trades, 0);
    if (trades !== m.trades) issue(['per_asset'], `per_asset trades add up to ${trades}, not trades ${m.trades}`);
    const fees = m.per_asset.reduce((s, a) => s + BigInt(a.fees_pbtc), 0n);
    if (fees > BigInt(m.fees_pbtc)) issue(['per_asset'], `per_asset fees add up to ${fees}, more than fees_pbtc ${m.fees_pbtc}`);
    const c = m.constraints;
    if (c.trades_ok !== m.trades >= c.min_trades) issue(['constraints', 'trades_ok'], 'trades_ok is trades >= min_trades');
    if (c.compliant !== c.trades_ok) issue(['constraints', 'compliant'], 'compliant is trades_ok');
  }, whenBarsValid);

export const BtcLedgerPerformance = z.strictObject({
  kind: z.literal(BTC_LEDGER_HARNESS_KIND),
  metrics: BtcLedgerMetrics,
});

export type LedgerAssetT = z.infer<typeof LedgerAsset>;
export type BtcLedgerFeedT = z.infer<typeof BtcLedgerFeed>;
export type BtcLedgerHarnessT = z.infer<typeof BtcLedgerHarness>;
export type BtcLedgerInputLineT = z.infer<typeof BtcLedgerInputLine>;
export type BtcLedgerDecisionLineT = z.infer<typeof BtcLedgerDecisionLine>;
export type BtcLedgerDecisionTokenT = z.infer<typeof BtcLedgerDecisionToken>;
export type BtcLedgerCandleLineT = z.infer<typeof BtcLedgerCandleLine>;
export type BtcLedgerSeriesT = z.infer<typeof BtcLedgerSeries>;
export type BtcLedgerSeriesFileT = z.infer<typeof BtcLedgerSeriesFile>;
export type BtcLedgerSeriesSourceT = z.infer<typeof BtcLedgerSeriesSource>;
export type BtcLedgerDatasetManifestT = z.infer<typeof BtcLedgerDatasetManifest>;
export type BtcLedgerAssetMetricsT = z.infer<typeof BtcLedgerAssetMetrics>;
export type BtcLedgerConstraintsT = z.infer<typeof BtcLedgerConstraints>;
export type BtcLedgerMetricsT = z.infer<typeof BtcLedgerMetrics>;
export type BtcLedgerPerformanceT = z.infer<typeof BtcLedgerPerformance>;
