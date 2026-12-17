// server/crowd/fit.ts — THE CROWD FIT: a crowd-judged agent/v1 bundle's ratings (contracts/crowd.ts agent-fun/crowd-fit/v1)
// from its answered ballots, pure and deterministic. crowdFit(input) is the one entry: the refit sweep and the crowd
// final call it through ./fit-task.ts (off the main thread), and verify-result re-runs it over votes.json, the
// statements and the anchors to reproduce fit.json byte for byte. It decides ranks, so it is scorer source
// (grader/version.ts SCORER_SOURCES) and with it harness source (HARNESS_SOURCES: a kit's harness/harness-src.tar.gz
// carries it), and it imports nothing but contracts/ and sim/ (the scorer's own sources) and zod, so those sources hold
// everything it needs.
//
// The method (the research package of 2026-11-28, "gold-gated crowd Bradley-Terry with a no-stake top band", as the
// root ruled it):
//
//   the input     ballots (CrowdFitBallot: the fields of a crowd-votes/v1 ballot the fit reads), the entries (each
//                 entry's submission, the run whose statements were rated, its seat: the submitter's linked-account
//                 cluster hash, and its statements' crowd_statement ids), the anchors (`anchor:<tier>/<file>` refs, the
//                 sealed crowd directory's), and the params: the bundle's crowd.fit (CrowdFitParams, defaulted),
//                 house_judge.share_max, min_votes, and paid_places (the last paid place, from the bundle's prizes;
//                 the band is keyed on contracts/crowd.ts crowdBandPlaces of it: fit.band_places where the bundle names
//                 it, at most the last paid place, else the last paid place).
//                 A ballot whose statement side is no listed entry's (a superseded run's, a withdrawn entry's) or whose
//                 two sides are one entry's is set aside, counted in model.set_aside and nowhere else; a ballot naming
//                 an anchor that is not listed, or a malformed input, throws CrowdFitError
//   members       stage 1's members are every entry with a vote (a counted ballot on one of its statements) and one
//                 member per anchor tier with a vote (a house game against one of its anchors); a member with no vote
//                 is not in the fit and has no rating
//   seats         a seat is the ballot's `seat` (the voter's cluster, or house); a crowd seat's weight is 1 in all,
//                 split evenly over its counted band, field and extra ballots (whatever its electorate: a seat that
//                 answered as a person and through its agent splits the 1 over both rows), so a seat that answered 100
//                 ballots weighs what one that answered 10 does. Catch ballots (a tier-1 anchor against a bottom-tier
//                 one) and statement gold (kind gold: two statements, the side the house rated higher its gold_pick)
//                 gate alone, counted together, never a weight: a seat that missed more than fit.catch_miss_max of them
//                 weighs 0 (a gold ballot is missed when its pick is not its gold_pick; it gates whether or not its
//                 statements are a listed entry's). Calibration ballots never weigh: they feed model.calibration
//                 (accuracy on tier order by electorate).
//                 Weights are never fitted. The house seat's ballots (house_dev, house_top_up) each weigh one game
//   the scale     the virtual draw holds each member at strength 1 game, so the weights are put on the scale of
//                 games: kappa, the median (the lower one) of the counted ballots of the crowd seats that pass the
//                 gate, is one seat's weight in games (model.kappa); a crowd ballot weighs kappa x the seat's weight /
//                 its counted ballots, a house ballot 1, each before the caps
//   the caps      applied in this order, each once (crowdFitCaps): any one crowd seat (its rows together) to at most
//                 max(fit.seat_share_max, 1/seats) of the crowd's weight (every row but the house's; seats: the crowd
//                 seats with weight), one cut: a seat above it is scaled down to it, never water-filled (at 1/seats a
//                 water-fill holds every seat to the lightest one's weight), the house exempt; then agents and the house
//                 together to at most fit.model_share_max of the total, binding only against people's weight (with no
//                 people's weight it binds nothing); then the house to at most house_judge.share_max of the total,
//                 binding only against the crowd's weight (with no crowd it counts whole: a dev board with house games
//                 alone ranks by them). Each scales its group down to model_share_max / (1 - model_share_max) x the
//                 people's weight, or share_max / (1 - share_max) x the crowd's. So both published shares hold exactly
//                 (the rules tell voters agents and the house count at most model_share_max, the house at most
//                 share_max); a person's seat may end above its seat line where the models were scaled down after the
//                 seat cap. model.stage1.caps and model.band.caps tell what bound and the shares that stand
//   stage 1       weighted Bradley-Terry by Hunter's MM, grader/judge-heat.ts judgeFit's shape: W_i = 1/2 + the
//                 weight of i's wins, p_i <- W_i / (1/(p_i + 1) + sum_j N_ij/(p_i + p_j)) from p = 1, all members at
//                 once, fit.iterations times; E_i = (1/(n-1)) sum_{j != i} p_i/(p_i + p_j) over every member, anchors'
//                 tiers included; SE by the delta method (d_i / sqrt(I_i), I_i = p_i/(p_i+1)^2 + sum_j N_ij p_i
//                 p_j/(p_i+p_j)^2), scaled by fit.se_scale (the judges' shared bias, which no variance built from the
//                 ballots sees, is what the model SE misses: crowd-diag-118); the 90% interval E +- 1.6449 SE clamped to
//                 [0, 1]; each rounded to 10^-6, se_micro the scaled SE
//   the band      only where fit.band_refit names it (off by default: model.band.why 'no band (fit.band_refit
//                 false)', no entry in the band, every entry published at its stage-1 rating, and model.band still
//                 records the line and the size rule, which the crowd final's band round reads); then the partition
//                 principle on the top band: of the entries rated with at least min_votes votes, by
//                 stage-1 score (then submission_id), the band is every one whose high reaches the low of the entry
//                 at the band's places P (crowdBandPlaces: fit.band_places, else paid_places; the last of them where
//                 fewer), at least the first max(CROWD_MIN_BAND, P + fit.band_extra) and at most the first max(that,
//                 2 x P + fit.band_extra) of those (crowdBandSizes; model.band: min_size, max_size, size). Stage 2 re-fits the band alone (its members the band's entries, no
//                 anchors) on the counted ballots whose two sides are band entries, from the seats holding NO band
//                 entry and the house, weighed and capped as stage 1 (kappa and each seat's counted ballots stage 1's),
//                 so no seat with a stake in the band moves its order. A band entry is published at base + E_band x
//                 (10^6 - base), base the best stage-1 score of a rated entry outside the band (0 with none), its se and
//                 interval mapped the same way, so every band entry ranks at or above every other and the rank column
//                 stays monotone. Stage 2 runs only where at least CROWD_BAND_MIN_NO_STAKE_SEATS crowd seats holding no
//                 band entry weigh in it (a counted ballot on two band entries, weight after the caps; model.band:
//                 no_stake_seats, min_no_stake_seats): the house is capped against the crowd's weight alone, so a band
//                 every voter holds a stake in (any field the band floor covers whole) would be ordered by the house's
//                 games alone, and the crowd decides the order, not make.fun's model. A band of fewer than two entries,
//                 one with too few seats holding no band entry in it (why 'too_few_no_stake_seats': model.band.members,
//                 seats and caps still record the band drawn, so a verifier tells the staked seats), or one whose stage 2
//                 holds no weight is no band: every entry is published at its stage-1 rating, where the house holds at
//                 most share_max of the crowd's weight and agents and the house at most model_share_max of people's, and
//                 model.band.why says why
//   the record    members by submission_id (band, the published rating, votes by electorate), seats by seat then by
//                 (ballots answered, the stage-1 weight as a share of stage 1's total in 10^-6, catch seen and
//                 missed), and `model`: the method, paid places, kappa, ballots by kind, the set-aside counts, the tiers'
//                 stage-1 ratings, each entry's stage-1 and stage-2 rating, the band (its line, size floor, base,
//                 members, seats, no-stake seats and caps), stage 1's caps, and catch and calibration accuracy by electorate. Integers,
//                 booleans and strings alone, so the canonical JSON (sim/canonical.ts) is the same bytes on every host
//
// Determinism: entries, anchors and members in code-unit order; ballots folded into whole-number counts per seat row and
// ordered pair first; every floating sum in row then pair order; only + - * / and Math.sqrt (each correctly rounded in
// binary64); a fixed iteration count. The same input in any order gives the same bits. The MM loop is judgeFit's, copied
// rather than imported: its weights differ, and the module stays self-contained.

import {
  CROWD_BALLOT_KINDS,
  CROWD_FIT_KIND,
  CROWD_HOUSE,
  CROWD_HOUSE_KINDS,
  CROWD_VOTERS,
  crowdBandPlaces,
  crowdBandSizes,
  CrowdFitParams,
  CrowdFitRecord,
  crowdSideOf,
  CrowdUuid,
  CrowdVoterId,
  type CrowdBallotKindT,
  type CrowdBallotT,
  type CrowdFitParamsT,
  type CrowdFitRecordT,
  type CrowdSideT,
  type CrowdVoterT,
} from '../../contracts/crowd.ts';
import { FIXED9_SCALE, Fixed9, parseFixed9 } from '../../contracts/primitives.ts';
import { canonicalSha256, compareCodeUnits } from '../../sim/canonical.ts';
import type { z } from 'zod';

type JsonT = z.core.util.JSONType;

/** The method model.method names: a record of another method is not this module's to read. */
export const CROWD_FIT_METHOD = 'gold-gated-bt/v1';
/** The 90% interval's half-width in standard errors (grader/judge-heat.ts JUDGE_Z90's). */
export const CROWD_FIT_Z90 = 1.6449;
/** The record's unit: 10^-6. */
export const CROWD_FIT_MICRO = 1_000_000;
/** The fewest crowd seats holding no band entry that must weigh in stage 2 for the band to be refit (the header's band). */
export const CROWD_BAND_MIN_NO_STAKE_SEATS = 5;
/** model.band.why where too few seats holding no band entry answered its pairs. */
export const CROWD_BAND_TOO_FEW_NO_STAKE = 'too_few_no_stake_seats';
/** model.band.why where the bundle's fit does not name band_refit: no stage 2. */
export const CROWD_BAND_REFIT_OFF = 'no band (fit.band_refit false)';

// The kinds that weigh: a person's or an agent's band, field and extra ballots (what is neither gold nor the house's), and
// the house's own two.
const HOUSE_KINDS: readonly string[] = CROWD_HOUSE_KINDS;

/** An input the fit cannot read: a value (fit-task answers it as `{ issue }`), never a bug. */
export class CrowdFitError extends Error {
  constructor(message: string) {
    super(`crowd fit: ${message}`);
    this.name = 'CrowdFitError';
  }
}

/** What the fit reads of a ballot (contracts/crowd.ts CrowdBallot): a whole ballot is one. */
export type CrowdFitBallot = Pick<CrowdBallotT, 'id' | 'kind' | 'voter' | 'seat' | 'by' | 'a' | 'b' | 'gold' | 'gold_pick' | 'pick'>;

/** One entry of the field: its submission, the run whose statements were rated, its seat (the submitter's cluster hash) and those statements' crowd_statement ids. */
export interface CrowdFitEntry {
  submission_id: string;
  run_id: string;
  seat: string;
  statements: readonly string[];
}

export interface CrowdFitInput {
  /** The answered ballots, in any order. */
  ballots: readonly CrowdFitBallot[];
  /** Every entry of the field, a member of the record whether or not it has votes. */
  entries: readonly CrowdFitEntry[];
  /** The sealed anchors: `anchor:<tier>/<file>` refs. */
  anchors: readonly string[];
  params: {
    /** The bundle's harness.crowd.fit (its defaults filled here). */
    fit: z.input<typeof CrowdFitParams>;
    /** house_judge.share_max (Fixed9). */
    share_max: string;
    min_votes: number;
    /** The last paid place (the bundle's placement prizes): the band's line where fit.band_places names none (crowdBandPlaces). */
    paid_places: number;
  };
}

// ---------------------------------------------------------------- numbers

const share = (s: string): number => Number(parseFixed9(s)) / Number(FIXED9_SCALE);
const micro = (x: number): number => Math.round(Math.min(1, Math.max(0, x)) * CROWD_FIT_MICRO);

interface Rating {
  score_micro: number;
  se_micro: number;
  low_micro: number;
  high_micro: number;
}

/** A rating of E `e` and standard error `se` (already scaled by fit.se_scale): the 90% interval E +- CROWD_FIT_Z90 x se. */
function ratingOf(e: number, se: number): Rating {
  const half = CROWD_FIT_Z90 * se;
  return { score_micro: micro(e), se_micro: micro(se), low_micro: micro(e - half), high_micro: micro(e + half) };
}

/** A rating mapped into [base, 10^6]: the band's publication. */
function mapped(r: Rating, base: number): Rating {
  const span = CROWD_FIT_MICRO - base;
  const at = (x: number) => base + Math.round((x * span) / CROWD_FIT_MICRO);
  return { score_micro: at(r.score_micro), se_micro: Math.round((r.se_micro * span) / CROWD_FIT_MICRO), low_micro: at(r.low_micro), high_micro: at(r.high_micro) };
}

interface BtMember {
  e: number;
  se: number;
}

/**
 * Weighted Bradley-Terry by MM (the header's stage 1): `n` members, `wins[i]` the weight of i's wins, `pairs` each
 * unordered pair's weight as [i, j, w] with i < j in (i, j) order. Every member has the virtual draw (half a win against
 * strength 1). At least two members.
 */
function btFit(n: number, wins: readonly number[], pairs: ReadonlyArray<readonly [number, number, number]>, iterations: number): BtMember[] {
  const opponents: Array<Array<[number, number]>> = Array.from({ length: n }, () => []);
  for (const [i, j, w] of pairs) {
    opponents[i]!.push([j, w]);
    opponents[j]!.push([i, w]);
  }
  for (const list of opponents) list.sort((x, y) => x[0] - y[0]);
  const w = wins.map((x) => 0.5 + x);
  let p = new Array<number>(n).fill(1);
  for (let iter = 0; iter < iterations; iter++) {
    const next = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      const pi = p[i]!;
      let denom = 1 / (pi + 1);
      for (const [j, c] of opponents[i]!) denom += c / (pi + p[j]!);
      next[i] = w[i]! / denom;
    }
    p = next;
  }
  const out: BtMember[] = [];
  for (let i = 0; i < n; i++) {
    const pi = p[i]!;
    let e = 0;
    let slope = 0;
    for (let j = 0; j < n; j++) {
      if (j === i) continue;
      const s = pi + p[j]!;
      e += pi / s;
      slope += (pi * p[j]!) / (s * s);
    }
    let info = pi / ((pi + 1) * (pi + 1));
    for (const [j, c] of opponents[i]!) {
      const s = pi + p[j]!;
      info += (c * pi * p[j]!) / (s * s);
    }
    out.push({ e: e / (n - 1), se: slope / (n - 1) / Math.sqrt(info) });
  }
  return out;
}

// ---------------------------------------------------------------- weights

/** One seat row (seat, by) of a stage: its counted ballots there, folded by ordered pair (winner * n + loser, members' stage indexes). */
interface StageRow {
  seat: string;
  by: CrowdVoterT;
  counted: number;
  pairs: Map<number, number>;
}

/** What a stage's caps did (model.stage1.caps, model.band.caps): which bound, how many seats the seat cap cut, its line, and the house's and the models' shares of the stage's final weight, each in 10^-6. */
export interface CrowdFitCapsT {
  house_bound: boolean;
  model_bound: boolean;
  seats_capped: number;
  seat_cap_micro: number;
  house_share_micro: number;
  model_share_micro: number;
}

interface StageWeights {
  /** Each row's weight after the caps, in seat units (a crowd seat's whole is 1), by row key. */
  units: Map<string, number>;
  total: number;
  caps: CrowdFitCapsT;
}

const rowKey = (seat: string, by: string) => `${seat}\u0000${by}`;

/** One row the caps weigh: a seat (a cluster's hash, or house), the electorate it answered as, and its weight before the caps. */
export interface CrowdFitCapRow {
  seat: string;
  by: CrowdVoterT;
  units: number;
}

/**
 * The caps (the header's caps), in their order, over `rows` (each its weight before them: a crowd seat's rows summing to
 * at most 1, the house's its games over kappa): each row's weight after them, in the rows' order, and what bound.
 *   1. any one crowd seat (its rows together) at most c = max(fit.seat_share_max, 1/seats) of the crowd's weight (every
 *      row but the house's; seats: the crowd seats with weight), one cut: a seat above c x that weight is scaled down to
 *      it, never water-filled (at 1/seats a water-fill holds every seat to the lightest one's weight);
 *   2. agents and the house together at most fit.model_share_max of the total: scaled down to model_share_max /
 *      (1 - model_share_max) x the people's weight, binding only against people (none, and it binds nothing);
 *   3. the house at most share_max of the total: scaled down to share_max / (1 - share_max) x the crowd's weight, binding
 *      only against a crowd (none, and the house counts whole).
 * So both published shares hold exactly (the models' at most model_share_max, the house's at most share_max: the last
 * cap only lowers the models' share), and a person's seat may end above c of the crowd's weight where the models were
 * scaled down after the seat cap.
 */
export function crowdFitCaps(rows: readonly CrowdFitCapRow[], fit: Pick<CrowdFitParamsT, 'model_share_max' | 'seat_share_max'>, shareMax: string): { units: number[]; caps: CrowdFitCapsT } {
  const units = rows.map((r) => r.units);
  const sum = (pick: (r: CrowdFitCapRow) => boolean) => {
    let t = 0;
    rows.forEach((r, i) => {
      if (pick(r)) t += units[i]!;
    });
    return t;
  };
  const scale = (pick: (r: CrowdFitCapRow) => boolean, f: number) => {
    rows.forEach((r, i) => {
      if (pick(r)) units[i] = units[i]! * f;
    });
  };
  const isHouse = (r: CrowdFitCapRow) => r.by === 'house';
  const isModel = (r: CrowdFitCapRow) => r.by !== 'human';
  const isHuman = (r: CrowdFitCapRow) => r.by === 'human';
  const caps: CrowdFitCapsT = { house_bound: false, model_bound: false, seats_capped: 0, seat_cap_micro: 0, house_share_micro: 0, model_share_micro: 0 };

  // 1. Any one crowd seat, against the crowd's weight.
  const seatTotals = new Map<string, number>();
  rows.forEach((r, i) => {
    if (!isHouse(r)) seatTotals.set(r.seat, (seatTotals.get(r.seat) ?? 0) + units[i]!);
  });
  const seats = [...seatTotals].filter(([, w]) => w > 0);
  if (seats.length > 0) {
    const c = Math.max(share(fit.seat_share_max), 1 / seats.length);
    caps.seat_cap_micro = micro(c);
    const x = c * sum((r) => !isHouse(r));
    const capped = new Map(seats.filter(([, w]) => w > x).map(([s, w]) => [s, x / w]));
    rows.forEach((r, i) => {
      const f = capped.get(r.seat);
      if (f !== undefined && !isHouse(r)) units[i] = units[i]! * f;
    });
    caps.seats_capped = capped.size;
  }
  // 2. Agents and the house together, against the people's weight.
  const modelShare = share(fit.model_share_max);
  const model = sum(isModel);
  const people = sum(isHuman);
  if (model > 0 && people > 0 && modelShare < 1) {
    const limit = (modelShare * people) / (1 - modelShare);
    if (model > limit) {
      scale(isModel, limit / model);
      caps.model_bound = true;
    }
  }
  // 3. The house, against the crowd's weight.
  const sm = share(shareMax);
  const house = sum(isHouse);
  const crowd = sum((r) => !isHouse(r));
  if (house > 0 && crowd > 0 && sm < 1) {
    const limit = (sm * crowd) / (1 - sm);
    if (house > limit) {
      scale(isHouse, limit / house);
      caps.house_bound = true;
    }
  }
  const total = sum(() => true);
  if (total > 0) {
    caps.house_share_micro = micro(sum(isHouse) / total);
    caps.model_share_micro = micro(sum(isModel) / total);
  }
  return { units, caps };
}

/**
 * A stage's row weights (the header's seats and caps): `rows` in (seat, by) order, `seatBallots` each crowd seat's
 * counted weighed ballots in stage 1, `gated` the crowd seats the catch gate zeroes, `kappa` one seat in games.
 */
function stageWeights(rows: readonly StageRow[], seatBallots: ReadonlyMap<string, number>, gated: ReadonlySet<string>, kappa: number, fit: CrowdFitParamsT, shareMax: string): StageWeights {
  const before = rows.map((r): CrowdFitCapRow => ({ seat: r.seat, by: r.by, units: r.by === 'house' ? r.counted / kappa : gated.has(r.seat) ? 0 : r.counted / seatBallots.get(r.seat)! }));
  const { units, caps } = crowdFitCaps(before, fit, shareMax);
  const byKey = new Map<string, number>();
  let total = 0;
  rows.forEach((r, i) => {
    byKey.set(rowKey(r.seat, r.by), units[i]!);
    total += units[i]!;
  });
  return { units: byKey, total, caps };
}

/** A stage's weighted wins and pair weights over `n` members (the header's determinism: rows, then pairs, in order). */
function foldStage(n: number, rows: readonly StageRow[], w: StageWeights, kappa: number): { wins: number[]; pairs: Array<[number, number, number]>; weight: number } {
  const wins = new Array<number>(n).fill(0);
  const pairWeight = new Map<number, number>();
  let weight = 0;
  for (const r of rows) {
    if (r.counted === 0) continue;
    const unit = w.units.get(rowKey(r.seat, r.by))!;
    // A ballot's weight in games: the row's units over its counted ballots, times kappa (a house ballot: 1 before the caps).
    const perBallot = (unit * kappa) / r.counted;
    for (const [key, count] of [...r.pairs].sort((x, y) => x[0] - y[0])) {
      const winner = Math.floor(key / n);
      const loser = key - winner * n;
      const g = count * perBallot;
      wins[winner] = wins[winner]! + g;
      const pk = winner < loser ? winner * n + loser : loser * n + winner;
      pairWeight.set(pk, (pairWeight.get(pk) ?? 0) + g);
      weight += g;
    }
  }
  const pairs = [...pairWeight].sort((x, y) => x[0] - y[0]).map(([pk, g]): [number, number, number] => [Math.floor(pk / n), pk % n, g]);
  return { wins, pairs, weight };
}

// ---------------------------------------------------------------- the fit

interface Counted {
  ballot: CrowdFitBallot;
  /** The winner's and loser's member ids (`e:<submission_id>` or `t:<tier>`). */
  winner: string;
  loser: string;
}

const tierOf = (side: CrowdSideT) => (side.kind === 'anchor' ? side.tier : 0);

/** The crowd fit (the header): the agent-fun/crowd-fit/v1 record of `input`, the same bits for any order of its lists. */
export function crowdFit(input: CrowdFitInput): CrowdFitRecordT {
  const fitParsed = CrowdFitParams.safeParse(input.params.fit);
  if (!fitParsed.success) throw new CrowdFitError(`params.fit: ${fitParsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
  const fit = fitParsed.data;
  if (!Fixed9.safeParse(input.params.share_max).success || parseFixed9(input.params.share_max) > FIXED9_SCALE) throw new CrowdFitError(`params.share_max ${JSON.stringify(input.params.share_max)} is not a Fixed9 share`);
  const shareMax = input.params.share_max;
  const seScale = share(fit.se_scale);
  const minVotes = input.params.min_votes;
  if (!Number.isSafeInteger(minVotes) || minVotes < 1) throw new CrowdFitError(`params.min_votes ${String(minVotes)} is not a whole number of at least 1`);
  const paid = input.params.paid_places;
  if (!Number.isSafeInteger(paid) || paid < 1) throw new CrowdFitError(`params.paid_places ${String(paid)} is not a whole number of at least 1`);

  // The field: entries by submission_id, statements to entries, anchors and their tiers.
  const entries = [...input.entries].sort((x, y) => compareCodeUnits(x.submission_id, y.submission_id));
  const byStatement = new Map<string, CrowdFitEntry>();
  const seatOf = new Map<string, string>();
  entries.forEach((e, i) => {
    if (!CrowdUuid.safeParse(e.submission_id).success || !CrowdUuid.safeParse(e.run_id).success) throw new CrowdFitError(`entry ${JSON.stringify(e.submission_id)}: its submission_id and run_id are lowercase uuids`);
    if (i > 0 && entries[i - 1]!.submission_id === e.submission_id) throw new CrowdFitError(`entry ${e.submission_id} is listed twice`);
    if (!CrowdVoterId.safeParse(e.seat).success || e.seat === CROWD_HOUSE) throw new CrowdFitError(`entry ${e.submission_id}: its seat is its submitter's cluster hash (64 lowercase hex), not ${JSON.stringify(e.seat)}`);
    seatOf.set(e.submission_id, e.seat);
    for (const s of e.statements) {
      if (!CrowdUuid.safeParse(s).success) throw new CrowdFitError(`entry ${e.submission_id}: statement ${JSON.stringify(s)} is not a crowd_statement id`);
      const held = byStatement.get(s);
      if (held !== undefined) throw new CrowdFitError(`statement ${s} is listed under ${held.submission_id === e.submission_id ? 'one entry twice' : `two entries (${held.submission_id}, ${e.submission_id})`}`);
      byStatement.set(s, e);
    }
  });
  const anchors = [...input.anchors].sort(compareCodeUnits);
  anchors.forEach((a, i) => {
    const side = crowdSideOf(a);
    if (side === null || side.kind !== 'anchor') throw new CrowdFitError(`anchor ${JSON.stringify(a)} is not an anchor:<tier>/<file> ref`);
    if (i > 0 && anchors[i - 1] === a) throw new CrowdFitError(`anchor ${a} is listed twice`);
  });
  const anchorSet = new Set(anchors);

  // The ballots, by id: checked, classified, folded.
  const ballots = [...input.ballots].sort((x, y) => compareCodeUnits(x.id, y.id));
  const kinds = Object.fromEntries(CROWD_BALLOT_KINDS.map((k) => [k, 0])) as Record<CrowdBallotKindT, number>;
  const setAside = { unknown_statement: 0, same_entry: 0 };
  const electorates = () => Object.fromEntries(CROWD_VOTERS.map((v) => [v, { seen: 0, right: 0 }])) as Record<CrowdVoterT, { seen: number; right: number }>;
  const calibration = electorates();
  const catchBy = electorates();
  interface RowRecord {
    seat: string;
    by: CrowdVoterT;
    ballots: number;
    catch_seen: number;
    catch_missed: number;
  }
  const rowsSeen = new Map<string, RowRecord>();
  const counted: Counted[] = [];
  const votes = new Map<string, Record<CrowdVoterT, number>>();
  const tierVotes = new Map<number, number>();
  const seatCatch = new Map<string, { seen: number; missed: number }>();
  const seatBallots = new Map<string, number>();
  ballots.forEach((v, i) => {
    if (!CrowdUuid.safeParse(v.id).success) throw new CrowdFitError(`ballot ${JSON.stringify(v.id)}: its id is a lowercase uuid`);
    if (i > 0 && ballots[i - 1]!.id === v.id) throw new CrowdFitError(`ballot ${v.id} is listed twice`);
    if (!(CROWD_BALLOT_KINDS as readonly string[]).includes(v.kind)) throw new CrowdFitError(`ballot ${v.id}: kind ${JSON.stringify(v.kind)} is not a ballot kind`);
    if (!(CROWD_VOTERS as readonly string[]).includes(v.by)) throw new CrowdFitError(`ballot ${v.id}: by ${JSON.stringify(v.by)} is not an electorate`);
    if (v.pick !== 'A' && v.pick !== 'B') throw new CrowdFitError(`ballot ${v.id}: pick ${JSON.stringify(v.pick)} is not A or B`);
    if (!CrowdVoterId.safeParse(v.seat).success || !CrowdVoterId.safeParse(v.voter).success) throw new CrowdFitError(`ballot ${v.id}: its voter and seat are 64 lowercase hex or house`);
    const house = v.by === 'house';
    if ((v.seat === CROWD_HOUSE) !== house || (v.voter === CROWD_HOUSE) !== house) throw new CrowdFitError(`ballot ${v.id}: a house ballot's voter and seat are house, and only a house ballot's`);
    if (HOUSE_KINDS.includes(v.kind) !== house) throw new CrowdFitError(`ballot ${v.id}: a ${v.kind} ballot answered by ${v.by}`);
    const a = crowdSideOf(v.a);
    const b = crowdSideOf(v.b);
    if (a === null || b === null || v.a === v.b) throw new CrowdFitError(`ballot ${v.id}: its sides are two distinct stmt: or anchor: refs`);
    for (const [ref, side] of [[v.a, a], [v.b, b]] as const) {
      if (side.kind === 'anchor' && !anchorSet.has(ref)) throw new CrowdFitError(`ballot ${v.id}: ${ref} is no listed anchor`);
    }
    const goldKind = v.kind === 'catch' || v.kind === 'calibration' || v.kind === 'gold';
    if (v.gold !== goldKind) throw new CrowdFitError(`ballot ${v.id}: a ${v.kind} ballot is ${goldKind ? '' : 'not '}gold`);
    // A ballot read without the field (an older caller) has none: null.
    const goldPick = v.gold_pick ?? null;
    if (v.kind === 'gold' ? goldPick !== 'A' && goldPick !== 'B' : goldPick !== null) {
      throw new CrowdFitError(`ballot ${v.id}: ${v.kind === 'gold' ? 'a gold ballot carries its right answer, gold_pick A or B' : `only a gold ballot carries a gold_pick, not a ${v.kind} ballot`}`);
    }
    const key = rowKey(v.seat, v.by);
    let row = rowsSeen.get(key);
    if (row === undefined) rowsSeen.set(key, (row = { seat: v.seat, by: v.by, ballots: 0, catch_seen: 0, catch_missed: 0 }));
    row.ballots++;
    kinds[v.kind]++;
    // The gate (the header's seats): a catch ballot or statement gold, seen and missed.
    const seen = row;
    const gate = (right: boolean) => {
      seen.catch_seen++;
      if (!right) seen.catch_missed++;
      const sc = seatCatch.get(v.seat) ?? { seen: 0, missed: 0 };
      sc.seen++;
      if (!right) sc.missed++;
      seatCatch.set(v.seat, sc);
      catchBy[v.by].seen++;
      if (right) catchBy[v.by].right++;
    };
    if (v.kind === 'gold') {
      if (a.kind !== 'stmt' || b.kind !== 'stmt') throw new CrowdFitError(`ballot ${v.id}: a gold ballot weighs two statements`);
      gate(v.pick === goldPick);
      return;
    }
    if (goldKind) {
      if (a.kind !== 'anchor' || b.kind !== 'anchor' || a.tier === b.tier) throw new CrowdFitError(`ballot ${v.id}: a ${v.kind} ballot weighs anchors of two tiers`);
      // The right answer is the lower tier (tier 1 sounds the most human).
      const right = (v.pick === 'A') === (tierOf(a) < tierOf(b));
      if (v.kind === 'catch') {
        gate(right);
      } else {
        calibration[v.by].seen++;
        if (right) calibration[v.by].right++;
      }
      return;
    }
    if (!house && (a.kind !== 'stmt' || b.kind !== 'stmt')) throw new CrowdFitError(`ballot ${v.id}: a ${v.kind} ballot weighs two statements`);
    if (house && a.kind !== 'stmt' && b.kind !== 'stmt') throw new CrowdFitError(`ballot ${v.id}: a ${v.kind} ballot judges a statement`);
    const memberOf = (side: CrowdSideT): string | null => {
      if (side.kind === 'anchor') return `t:${side.tier}`;
      const e = byStatement.get(side.id);
      return e === undefined ? null : `e:${e.submission_id}`;
    };
    const ma = memberOf(a);
    const mb = memberOf(b);
    if (ma === null || mb === null) {
      setAside.unknown_statement++;
      return;
    }
    if (ma === mb) {
      setAside.same_entry++;
      return;
    }
    const [winner, loser] = v.pick === 'A' ? [ma, mb] : [mb, ma];
    counted.push({ ballot: v, winner, loser });
    for (const m of [ma, mb]) {
      if (m.startsWith('t:')) tierVotes.set(Number(m.slice(2)), (tierVotes.get(Number(m.slice(2))) ?? 0) + 1);
      else {
        const sid = m.slice(2);
        const by = votes.get(sid) ?? { human: 0, agent: 0, house: 0 };
        by[v.by]++;
        votes.set(sid, by);
      }
    }
    if (!house) seatBallots.set(v.seat, (seatBallots.get(v.seat) ?? 0) + 1);
  });

  // The gate: a crowd seat that missed more than catch_miss_max of its catch and statement gold ballots weighs 0.
  const missMax9 = parseFixed9(fit.catch_miss_max);
  const gated = new Set<string>();
  for (const [seat, c] of seatCatch) if (c.seen > 0 && BigInt(c.missed) * FIXED9_SCALE > missMax9 * BigInt(c.seen)) gated.add(seat);
  // kappa: the lower median of the passing crowd seats' counted ballots.
  const passing = [...seatBallots].filter(([s]) => !gated.has(s)).map(([, n]) => n).sort((x, y) => x - y);
  const kappa = passing.length === 0 ? 1 : passing[Math.floor((passing.length - 1) / 2)]!;

  // Stage 1: entries with votes and tiers with votes.
  const members = [...[...votes.keys()].map((s) => `e:${s}`), ...[...tierVotes.keys()].map((t) => `t:${t}`)].sort(compareCodeUnits);
  const at = new Map(members.map((m, i) => [m, i]));
  const rowOrder = [...rowsSeen.values()].sort((x, y) => (x.seat !== y.seat ? compareCodeUnits(x.seat, y.seat) : compareCodeUnits(x.by, y.by)));
  const stageRows = (pickBallot: (c: Counted) => boolean, index: ReadonlyMap<string, number>, n: number): StageRow[] => {
    const rows = new Map(rowOrder.map((r) => [rowKey(r.seat, r.by), { seat: r.seat, by: r.by, counted: 0, pairs: new Map<number, number>() } as StageRow]));
    for (const c of counted) {
      if (!pickBallot(c)) continue;
      const r = rows.get(rowKey(c.ballot.seat, c.ballot.by))!;
      r.counted++;
      const key = index.get(c.winner)! * n + index.get(c.loser)!;
      r.pairs.set(key, (r.pairs.get(key) ?? 0) + 1);
    }
    return [...rows.values()].filter((r) => r.counted > 0);
  };
  const rows1 = stageRows(() => true, at, members.length);
  const w1 = stageWeights(rows1, seatBallots, gated, kappa, fit, shareMax);
  const stage1 = new Map<string, Rating>();
  if (members.length >= 2) {
    const f1 = foldStage(members.length, rows1, w1, kappa);
    btFit(members.length, f1.wins, f1.pairs, fit.iterations).forEach((m, i) => stage1.set(members[i]!, ratingOf(m.e, m.se * seScale)));
  }

  // The band.
  const totalVotes = (sid: string) => {
    const v = votes.get(sid);
    return v === undefined ? 0 : v.human + v.agent + v.house;
  };
  const eligible = entries
    .filter((e) => stage1.has(`e:${e.submission_id}`) && totalVotes(e.submission_id) >= minVotes)
    .map((e) => ({ sid: e.submission_id, r: stage1.get(`e:${e.submission_id}`)! }))
    .sort((x, y) => (y.r.score_micro !== x.r.score_micro ? y.r.score_micro - x.r.score_micro : compareCodeUnits(x.sid, y.sid)));
  // The band's places (fit.band_places, else the last paid place) and its size rule, as every band reader reads them.
  const places = crowdBandPlaces(fit, paid);
  const { min_size: minSize, max_size: maxSize } = crowdBandSizes(places, fit.band_extra);
  let band: string[] = [];
  let line: number | null = null;
  if (eligible.length > 0) {
    line = eligible[Math.min(places, eligible.length) - 1]!.r.low_micro;
    band = eligible
      .filter((x, i) => i < minSize || x.r.high_micro >= line!)
      .slice(0, maxSize)
      .map((x) => x.sid)
      .sort(compareCodeUnits);
  }
  let why: string | null = null;
  const stage2 = new Map<string, Rating>();
  let bandModel: Record<string, JsonT> = {};
  if (!fit.band_refit) {
    // No stage 2 (the header's band): every entry at its stage-1 rating; the line and the size rule stay recorded.
    why = CROWD_BAND_REFIT_OFF;
    band = [];
  } else if (band.length < 2) {
    why = eligible.length < 2 ? `fewer than two entries hold ${minVotes} votes` : 'the band holds fewer than two entries';
    band = [];
  } else {
    const staked = new Set(band.map((s) => seatOf.get(s)!));
    const bandMembers = band.map((s) => `e:${s}`);
    const at2 = new Map(bandMembers.map((m, i) => [m, i]));
    const rows2 = stageRows((c) => at2.has(c.winner) && at2.has(c.loser) && (c.ballot.by === 'house' || !staked.has(c.ballot.seat)), at2, bandMembers.length);
    const w2 = stageWeights(rows2, seatBallots, gated, kappa, fit, shareMax);
    const f2 = foldStage(bandMembers.length, rows2, w2, kappa);
    // The crowd seats holding no band entry that weigh in stage 2 (a seat answering both ways counts once).
    const noStake = new Set(rows2.filter((r) => r.by !== 'house' && w2.units.get(rowKey(r.seat, r.by))! > 0).map((r) => r.seat)).size;
    bandModel = {
      caps: { ...w2.caps },
      seats: rows2.map((r) => ({ seat: r.seat, by: r.by, ballots: r.counted, weight_micro: w2.total > 0 ? micro(w2.units.get(rowKey(r.seat, r.by))! / w2.total) : 0 })),
      no_stake_seats: noStake,
    };
    if (noStake < CROWD_BAND_MIN_NO_STAKE_SEATS) {
      // No refit and no entry published in the band; model.band.members still lists the band drawn (with its seats and
      // caps), so a verifier re-running the fit tells the seats holding a band entry from those stage 2 weighed.
      why = CROWD_BAND_TOO_FEW_NO_STAKE;
    } else if (!(f2.weight > 0)) {
      why = 'no weight from seats holding no band entry, nor from the house';
      band = [];
    } else {
      btFit(bandMembers.length, f2.wins, f2.pairs, fit.iterations).forEach((m, i) => stage2.set(band[i]!, ratingOf(m.e, m.se * seScale)));
    }
  }
  // The band published: its entries refit in stage 2 (none where the band was not refit).
  const bandSet = new Set(band.filter((s) => stage2.has(s)));
  let base = 0;
  for (const e of entries) {
    const r = stage1.get(`e:${e.submission_id}`);
    if (r !== undefined && !bandSet.has(e.submission_id) && r.score_micro > base) base = r.score_micro;
  }

  // The record.
  const recordMembers: CrowdFitRecordT['members'] = entries.map((e) => {
    const v = votes.get(e.submission_id) ?? { human: 0, agent: 0, house: 0 };
    const r1 = stage1.get(`e:${e.submission_id}`);
    const r2 = stage2.get(e.submission_id);
    const r = r2 !== undefined ? mapped(r2, base) : r1;
    return {
      submission_id: e.submission_id,
      run_id: e.run_id,
      band: r2 !== undefined,
      score_micro: r?.score_micro ?? null,
      se_micro: r?.se_micro ?? null,
      low_micro: r?.low_micro ?? null,
      high_micro: r?.high_micro ?? null,
      votes: v.human + v.agent + v.house,
      human_votes: v.human,
      agent_votes: v.agent,
      house_votes: v.house,
    };
  });
  const seats: CrowdFitRecordT['seats'] = rowOrder.map((r) => {
    const u = w1.units.get(rowKey(r.seat, r.by));
    return { seat: r.seat, by: r.by, ballots: r.ballots, weight_micro: u === undefined || !(w1.total > 0) ? 0 : micro(u / w1.total), catch_seen: r.catch_seen, catch_missed: r.catch_missed };
  });
  const tiers = [...tierVotes.keys()].sort((x, y) => x - y).map((t) => ({ tier: t, votes: tierVotes.get(t)!, ...stage1.get(`t:${t}`)! }));
  const record: CrowdFitRecordT = {
    kind: CROWD_FIT_KIND,
    inputs: {
      ballots_sha256: canonicalSha256(ballots.map((v) => ({ id: v.id, kind: v.kind, voter: v.voter, seat: v.seat, by: v.by, a: v.a, b: v.b, gold: v.gold, gold_pick: v.gold_pick ?? null, pick: v.pick }))),
      members_sha256: canonicalSha256({
        entries: entries.map((e) => ({ submission_id: e.submission_id, run_id: e.run_id, seat: e.seat, statements: [...e.statements].sort(compareCodeUnits) })),
        anchors,
      }),
    },
    params: { fit, share_max: input.params.share_max, min_votes: minVotes },
    members: recordMembers,
    seats,
    model: {
      method: CROWD_FIT_METHOD,
      paid_places: paid,
      kappa,
      ballots: { ...kinds },
      set_aside: { ...setAside },
      gated: gated.size,
      tiers,
      entries: entries.map((e) => {
        const r1 = stage1.get(`e:${e.submission_id}`);
        const r2 = stage2.get(e.submission_id);
        return { submission_id: e.submission_id, stage1: r1 === undefined ? null : { ...r1 }, stage2: r2 === undefined ? null : { ...r2 } };
      }),
      stage1: { members: members.length, caps: { ...w1.caps } },
      band: { line_micro: line, min_size: minSize, max_size: maxSize, min_no_stake_seats: CROWD_BAND_MIN_NO_STAKE_SEATS, size: band.length, base_micro: base, members: [...band], why, ...bandModel },
      catch: catchBy,
      calibration,
    },
  };
  return CrowdFitRecord.parse(record);
}
