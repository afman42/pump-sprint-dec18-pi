// BTC Ledger: the market model and the score of a sponsor brief that ranks trading bots by the BTC they keep and how
// shallow their worst drawdown stays (proposal 01a240c3, "BTC Ledger: Trade 14 Assets, Keep the Most BTC"). Its
// brief: a bot reads one closed 15-minute candle per line, every price quoted in BTC; starts with 1 BTC of paper money;
// may hold any mix of the listed assets; pays 0.3% on every trade; every trade at least 20% of total holdings; scored
// on the BTC it finishes with together with the depth of its worst drawdown. No house template takes it (bars-replay/v1
// is USDC-quoted cash on hourly, daily or 1-minute bars, its sponsor finals whole UTC days from a midnight), so this is
// the arithmetic a new grader runs, pure and exact: no float anywhere, every amount a BigInt, every division stated.
//
// Units
//   - A BTC amount is an integer of pBTC, 10^-12 BTC (PBTC_PER_BTC); the bot starts with START_PBTC, 1 BTC.
//   - A price is pBTC per whole unit of the asset; a quantity an integer of 10^-12 units (QTY_PER_UNIT).
//   - value(q, p) = floor(q * p / QTY_PER_UNIT): the pBTC q units are worth at price p.
//
// Candles (btcQuotedCandle): a source's candles in any one quote (USD), the asset's and BTC's of the same 15 minutes,
// at one scale; the BTC-quoted candle is o = floor(o_a * 10^12 / o_btc) and c = floor(c_a * 10^12 / c_btc), the only
// prices anything fills or marks at. h and l are information only, never a fill or a mark: the asset's high over BTC's
// low and the asset's low over BTC's high (the widest the ratio can have been inside the candle), widened to hold o and
// c. v is the candle's volume valued in pBTC at the BTC close: floor(v_quote * 10^12 / c_btc).
//
// The replay (LedgerEngine), one step per 15-minute close, the assets' lines in the universe's order:
//   - Each line is one asset's candle closing at that step; an asset with no candle at a step gets no line then. Each
//     line's answer is one decision for that line's asset: hold, or buy or sell a whole percent pct of 20 to 100 of
//     total holdings (parseDecision); anything else is not well formed and counts as a hold (rejected, malformed).
//   - Total holdings E at a decision: the BTC balance plus every position at its latest close (no fee), as of that
//     line; orders still waiting to fill are not counted twice (a waiting buy's BTC is still BTC).
//   - buy pct:  spend = floor(E * pct / 100). Rejected (insufficient_btc) when spend is more than the BTC balance less
//               the spend of the buys still waiting to fill. Filled at the open of the asset's next candle:
//               qty = floor(floor(spend * (10000 - 30) / 10000) * 10^12 / open); the BTC balance falls by spend at the
//               fill, never before, so the fee is spend - floor(spend * 9970 / 10000). Rejected (zero_qty) at the fill
//               when qty is 0, taking no BTC.
//   - sell pct: want = floor(E * pct / 100); qty = floor(want * 10^12 / latest close), or the whole position when that
//               is as much or more (a position that has shrunk under 20% of holdings can always be closed); the sells
//               of one asset waiting to fill count against what it holds. Rejected (no_position) when nothing is left
//               to sell, and (zero_qty) when the quantity floors to 0. Filled at the open of the asset's next candle: gross = value(qty, open), proceeds =
//               floor(gross * 9970 / 10000), the BTC balance rises by proceeds.
//   - Every order of a step fills before any line of the next step is sent, in the order they were decided. An order
//     whose asset has no candle at the next step is rejected (no_candle); one decided on the last step is rejected
//     (after_end). A buy's spend never comes from the proceeds of a sell still waiting to fill.
//   - At the end every position is sold at its latest close (however old, after a gap) with the same fee, floored
//     position by position: the final BTC balance F. A trade is a filled order of the bot's; that sale is none.
//
// The score (scoreOf):
//   - The equity curve: e_0 = 1 BTC before the first step, then the holdings at each step's closes (after that step's
//     fills, marked at the latest closes, no fee), then F. peak_t = max(e_0..e_t). The worst drawdown D is the largest
//     (peak_t - e_t) / peak_t; its complement 1 - D = min over t of e_t / peak_t, kept as the exact fraction
//     keep_num / keep_den of the step where it falls (the first, on equal fractions).
//   - score = floor(F * keep_num / keep_den) pBTC: the final BTC times one minus the worst drawdown, floored once, at
//     the end, from exact integers. Nothing is rounded before it, so equal outcomes give equal scores to the pBTC.
//   - Ranking (compareEntries): an entry with at least minTrades filled trades of its own (the closing sale does not
//     count) ranks above every one with fewer; then the higher score; then the higher F; then the earlier receipt.
//     A bot that only holds keeps exactly 1 BTC with no drawdown: score START_PBTC.
//   - drawdownPpm is the drawdown in millionths, floor((keep_den - keep_num) * 10^6 / keep_den), shown, never ranked.

export const PBTC_PER_BTC = 10n ** 12n;
export const START_PBTC = PBTC_PER_BTC;
export const QTY_PER_UNIT = 10n ** 12n;
export const FEE_BPS = 30n;
export const BPS = 10_000n;
export const MIN_TRADE_PCT = 20;
export const MAX_TRADE_PCT = 100;
export const STEP_MS = 15 * 60_000;

/** A BTC-quoted 15-minute candle: t its close (ms since the epoch, a multiple of 15 minutes), prices pBTC per unit. */
export interface LedgerCandle {
  asset: string;
  t: number;
  o: bigint;
  h: bigint;
  l: bigint;
  c: bigint;
  v: bigint;
}

/** One quote's candle (USD, at any one scale shared by the asset's and BTC's): the source the BTC candle is made from. */
export interface QuoteCandle {
  t: number;
  o: bigint;
  h: bigint;
  l: bigint;
  c: bigint;
  v: bigint;
}

export class LedgerDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerDataError';
  }
}

const max = (...xs: bigint[]): bigint => xs.reduce((a, b) => (b > a ? b : a));
const min = (...xs: bigint[]): bigint => xs.reduce((a, b) => (b < a ? b : a));

/** The BTC-quoted candle of `asset` from its quote candle and BTC's of the same close (the header's Candles). */
export function btcQuotedCandle(asset: string, a: QuoteCandle, btc: QuoteCandle): LedgerCandle {
  if (a.t !== btc.t) throw new LedgerDataError(`${asset} closes at ${a.t}, BTC at ${btc.t}`);
  if (a.t % STEP_MS !== 0) throw new LedgerDataError(`${asset}'s candle closes at ${a.t}, not on a 15-minute boundary`);
  for (const [k, x] of Object.entries({ o: a.o, h: a.h, l: a.l, c: a.c, bo: btc.o, bh: btc.h, bl: btc.l, bc: btc.c })) {
    if (x <= 0n) throw new LedgerDataError(`${asset} at ${a.t}: ${k} is ${x}, not above 0`);
  }
  if (a.v < 0n || btc.v < 0n) throw new LedgerDataError(`${asset} at ${a.t}: a negative volume`);
  const o = (a.o * PBTC_PER_BTC) / btc.o;
  const c = (a.c * PBTC_PER_BTC) / btc.c;
  if (o === 0n || c === 0n) throw new LedgerDataError(`${asset} at ${a.t}: its price is under 1 pBTC`);
  return {
    asset,
    t: a.t,
    o,
    h: max(o, c, (a.h * PBTC_PER_BTC) / btc.l),
    l: min(o, c, (a.l * PBTC_PER_BTC) / btc.h),
    c,
    v: (a.v * PBTC_PER_BTC) / btc.c,
  };
}

export const value = (qty: bigint, price: bigint): bigint => (qty * price) / QTY_PER_UNIT;
export const afterFee = (x: bigint): bigint => (x * (BPS - FEE_BPS)) / BPS;

export type Decision = { action: 'hold' } | { action: 'buy' | 'sell'; pct: number };
export type RejectReason = 'malformed' | 'insufficient_btc' | 'no_position' | 'zero_qty' | 'no_candle' | 'after_end';

/**
 * One answer line as the bot wrote it: {"action":"hold"}, or {"action":"buy"|"sell","pct":<a whole number 20 to 100>},
 * no other key. Anything else (not JSON, another key, a fraction, out of range) is malformed: a hold, recorded rejected.
 */
export function parseDecision(line: string): Decision | null {
  let x: unknown;
  try {
    x = JSON.parse(line);
  } catch {
    return null;
  }
  if (x === null || typeof x !== 'object' || Array.isArray(x)) return null;
  const o = x as Record<string, unknown>;
  const keys = Object.keys(o).sort().join(',');
  if (o.action === 'hold') return keys === 'action' ? { action: 'hold' } : null;
  if (o.action !== 'buy' && o.action !== 'sell') return null;
  if (keys !== 'action,pct') return null;
  const pct = o.pct;
  if (typeof pct !== 'number' || !Number.isInteger(pct) || pct < MIN_TRADE_PCT || pct > MAX_TRADE_PCT) return null;
  return { action: o.action, pct };
}

interface Pending {
  asset: string;
  side: 'buy' | 'sell';
  /** A buy's spend, or a sell's quantity. */
  amount: bigint;
  step: number;
}

/** What happened to one decision, in the action log: filled with its numbers, rejected with its reason, or a hold. */
export type LedgerEvent =
  | { step: number; asset: string; kind: 'hold' }
  | { step: number; asset: string; kind: 'rejected'; reason: RejectReason }
  | { step: number; asset: string; kind: 'fill'; side: 'buy' | 'sell'; price: bigint; qty: bigint; btc: bigint; fee: bigint; decided: number }
  | { step: number; asset: string; kind: 'close'; price: bigint; qty: bigint; btc: bigint; fee: bigint };

/**
 * The replay over `steps`: steps[k] the candles closing at step k (at most one an asset, in the universe's order, each
 * close k * 15 minutes after the first). The harness asks `decide` for one answer line a candle; the engine owns every
 * balance. Pure: the same steps and answers give the same log, curve and score.
 */
export class LedgerEngine {
  readonly universe: readonly string[];
  readonly steps: readonly (readonly LedgerCandle[])[];
  btc = START_PBTC;
  readonly qty = new Map<string, bigint>();
  readonly latest = new Map<string, bigint>();
  readonly log: LedgerEvent[] = [];
  /** e_0 .. e_n then F: the equity curve the drawdown is read from. */
  readonly curve: bigint[] = [START_PBTC];
  trades = 0;
  private pending: Pending[] = [];

  constructor(universe: readonly string[], steps: readonly (readonly LedgerCandle[])[]) {
    if (universe.length === 0 || new Set(universe).size !== universe.length) throw new LedgerDataError('the universe names each asset once, at least one');
    if (steps.length === 0) throw new LedgerDataError('no steps');
    const order = new Map(universe.map((a, i) => [a, i]));
    let t0: number | null = null;
    steps.forEach((step, k) => {
      let last = -1;
      for (const cd of step) {
        const i = order.get(cd.asset);
        if (i === undefined) throw new LedgerDataError(`step ${k}: ${cd.asset} is not in the universe`);
        if (i <= last) throw new LedgerDataError(`step ${k}: ${cd.asset} out of the universe's order, or twice`);
        last = i;
        t0 ??= cd.t - k * STEP_MS;
        if (cd.t !== t0 + k * STEP_MS) throw new LedgerDataError(`step ${k}: ${cd.asset} closes at ${cd.t}, not ${t0 + k * STEP_MS}`);
        if (cd.o <= 0n || cd.c <= 0n) throw new LedgerDataError(`step ${k}: ${cd.asset}'s open and close must be above 0`);
      }
    });
    this.universe = universe;
    this.steps = steps;
    for (const a of universe) this.qty.set(a, 0n);
  }

  /** Total holdings: BTC plus every position at its latest close, no fee. */
  equity(): bigint {
    let e = this.btc;
    for (const [a, q] of this.qty) if (q > 0n) e += value(q, this.latest.get(a)!);
    return e;
  }

  /** Runs every step, asking `decide(step, candle)` for each line's answer. */
  run(decide: (step: number, candle: LedgerCandle) => string): void {
    const last = this.steps.length - 1;
    this.steps.forEach((step, k) => {
      this.fill(k, step);
      for (const cd of step) {
        this.latest.set(cd.asset, cd.c);
        this.decideOne(k, cd, decide(k, cd), k === last);
      }
      this.curve.push(this.equity());
    });
    for (const p of this.pending) this.log.push({ step: last, asset: p.asset, kind: 'rejected', reason: 'after_end' });
    this.pending = [];
    for (const a of this.universe) {
      const q = this.qty.get(a)!;
      if (q === 0n) continue;
      const price = this.latest.get(a)!;
      const gross = value(q, price);
      const btc = afterFee(gross);
      this.btc += btc;
      this.qty.set(a, 0n);
      this.log.push({ step: last, asset: a, kind: 'close', price, qty: q, btc, fee: gross - btc });
    }
    this.curve.push(this.btc);
  }

  private decideOne(k: number, cd: LedgerCandle, line: string, isLast: boolean): void {
    const d = parseDecision(line);
    if (d === null) return void this.log.push({ step: k, asset: cd.asset, kind: 'rejected', reason: 'malformed' });
    if (d.action === 'hold') return void this.log.push({ step: k, asset: cd.asset, kind: 'hold' });
    if (isLast) return void this.log.push({ step: k, asset: cd.asset, kind: 'rejected', reason: 'after_end' });
    const want = (this.equity() * BigInt(d.pct)) / 100n;
    if (d.action === 'buy') {
      const waiting = this.pending.reduce((s, p) => (p.side === 'buy' ? s + p.amount : s), 0n);
      if (want > this.btc - waiting) return void this.log.push({ step: k, asset: cd.asset, kind: 'rejected', reason: 'insufficient_btc' });
      this.pending.push({ asset: cd.asset, side: 'buy', amount: want, step: k });
      return;
    }
    const selling = this.pending.reduce((s, p) => (p.side === 'sell' && p.asset === cd.asset ? s + p.amount : s), 0n);
    const left = this.qty.get(cd.asset)! - selling;
    if (left <= 0n) return void this.log.push({ step: k, asset: cd.asset, kind: 'rejected', reason: 'no_position' });
    const q = (want * QTY_PER_UNIT) / cd.c;
    if (q === 0n) return void this.log.push({ step: k, asset: cd.asset, kind: 'rejected', reason: 'zero_qty' });
    this.pending.push({ asset: cd.asset, side: 'sell', amount: q >= left ? left : q, step: k });
  }

  private fill(k: number, step: readonly LedgerCandle[]): void {
    const opens = new Map(step.map((cd) => [cd.asset, cd.o]));
    for (const p of this.pending) {
      const open = opens.get(p.asset);
      if (open === undefined) {
        this.log.push({ step: k, asset: p.asset, kind: 'rejected', reason: 'no_candle' });
        continue;
      }
      if (p.side === 'buy') {
        const q = (afterFee(p.amount) * QTY_PER_UNIT) / open;
        if (q === 0n) {
          this.log.push({ step: k, asset: p.asset, kind: 'rejected', reason: 'zero_qty' });
          continue;
        }
        this.btc -= p.amount;
        this.qty.set(p.asset, this.qty.get(p.asset)! + q);
        this.log.push({ step: k, asset: p.asset, kind: 'fill', side: 'buy', price: open, qty: q, btc: p.amount, fee: p.amount - afterFee(p.amount), decided: p.step });
      } else {
        const gross = value(p.amount, open);
        const btc = afterFee(gross);
        this.btc += btc;
        this.qty.set(p.asset, this.qty.get(p.asset)! - p.amount);
        this.log.push({ step: k, asset: p.asset, kind: 'fill', side: 'sell', price: open, qty: p.amount, btc, fee: gross - btc, decided: p.step });
      }
      this.trades += 1;
    }
    this.pending = [];
  }
}

/** An entry's score, every field an exact integer. */
export interface LedgerScore {
  /** F, the final BTC balance in pBTC. */
  final: bigint;
  /** 1 - D as the exact fraction keep_num / keep_den (e_w / peak_w at the worst step w). */
  keep_num: bigint;
  keep_den: bigint;
  /** floor(F * keep_num / keep_den), pBTC: the rank key. */
  score: bigint;
  /** The worst drawdown in millionths, floored: shown, never ranked. */
  drawdown_ppm: bigint;
  /** Filled trades of the bot's own (the closing sale not counted). */
  trades: number;
}

/** The score of an equity curve (e_0 first, F last) and its trade count (the header's The score). */
export function scoreOf(curve: readonly bigint[], trades: number): LedgerScore {
  if (curve.length < 2) throw new LedgerDataError('a curve holds at least the start and the final balance');
  let peak = curve[0]!;
  if (peak <= 0n) throw new LedgerDataError('the curve starts above 0');
  let num = 1n;
  let den = 1n;
  for (const e of curve) {
    if (e < 0n) throw new LedgerDataError('equity below 0');
    if (e > peak) peak = e;
    // e / peak < num / den, exactly: e * den < num * peak.
    if (e * den < num * peak) {
      num = e;
      den = peak;
    }
  }
  const final = curve[curve.length - 1]!;
  return { final, keep_num: num, keep_den: den, score: (final * num) / den, drawdown_ppm: ((den - num) * 1_000_000n) / den, trades };
}

/** The rank order of two entries: negative when `a` ranks above `b` (the header's Ranking). */
export function compareEntries(a: LedgerScore & { receipt: number }, b: LedgerScore & { receipt: number }, minTrades = 1): number {
  const ab = a.trades >= minTrades;
  const bb = b.trades >= minTrades;
  if (ab !== bb) return ab ? -1 : 1;
  if (a.score !== b.score) return a.score > b.score ? -1 : 1;
  if (a.final !== b.final) return a.final > b.final ? -1 : 1;
  return a.receipt - b.receipt;
}

/** A whole run: the engine over `steps` with `decide`, then its score. */
export function runLedger(universe: readonly string[], steps: readonly (readonly LedgerCandle[])[], decide: (step: number, candle: LedgerCandle) => string): { engine: LedgerEngine; score: LedgerScore } {
  const engine = new LedgerEngine(universe, steps);
  engine.run(decide);
  return { engine, score: scoreOf(engine.curve, engine.trades) };
}
