// The crowd's records: what a crowd-judged agent/v1 bundle (contracts/competition.ts CrowdHarness, AgentHarness.crowd)
// is ranked from. zod and contracts/primitives.ts only: contracts/competition.ts and contracts/score.ts import this
// module, so it imports neither, and nothing here reads node: (the web bundles competition.ts).
//
//   agent-fun/crowd-statements/v1  a trial's statements, as the env writes them to its state export
//                                  (harness.crowd.statements, statements.json): {kind, statements: [{id c<n>, turns:
//                                  [{from stranger|agent, text}]}]}, canonical JSON (sim/canonical.ts) followed by ONE
//                                  line feed. Only finished chats are listed, ids rising (c0, c2: a chat that did not
//                                  finish is left out). The extractor strips exactly that one line feed before parsing
//                                  (readCrowdStatements). An anchor (<dir>/anchors/<tier>/<name>.json) is one such
//                                  document holding one statement.
//   agent-fun/crowd-votes/v1       ballots: who answered (voter, the voter's hash or `house`; seat, the fit's weighting
//                                  unit: the voter's linked-account cluster's hash, or `house`), as whom (by human|agent|
//                                  house, and the model an agent or the house names), what the ballot was drawn as
//                                  (kind: band | field | catch | calibration | gold | extra | house_dev | house_top_up),
//                                  the two sides (a statement `stmt:<crowd_statement id>` or an anchor
//                                  `anchor:<tier>/<file>`) and their text digests, whether it is gold (catch and
//                                  calibration: two anchors; gold: two statements) and a gold statement pair's right
//                                  answer (gold_pick), the pick (A|B), when it was issued and answered and how long it
//                                  took, and on a house
//                                  ballot alone the call that answered it (request and response digests, margin,
//                                  reason, cost, attempts).
//   agent-fun/crowd-fit/v1         the fit (server/crowd/fit.ts): the digests of its input, its params (the bundle's
//                                  crowd.fit, house_judge.share_max and min_votes), per entry its rating (score, se and
//                                  the 90% interval in 10^-6, band membership, vote counts by electorate), per seat and
//                                  electorate its weight and catch record, and a `model` object the fit owns.
//   CrowdFitParams                 the fit's parameters a bundle names (harness.crowd.fit).
//
// Ballot kinds, the duty a submission owes (CrowdHarness.duty) and the house's own games:
//   band         two statements near the band's line (the band: the entries whose interval reaches the entry's at the
//                band's places, crowdBandPlaces: fit.band_places where the bundle names it, else the last paid place)
//   field        two statements drawn across the field
//   catch        an anchor of the top tier (1, the most human) against one of the bottom tier: a floor, never a weight;
//                a seat missing more than fit.catch_miss_max of its catch and statement gold ballots weighs 0
//   calibration  two anchors of adjacent tiers
//   gold         statement gold: a statement of an entry the house judge rates in its top quarter against one of an
//                entry it rates in its bottom quarter (a house-only Bradley-Terry over its own games, refitted with the
//                live board: server/crowd/refit.ts), never the voter's own cluster's; the side the house rates higher is
//                its right answer (gold_pick). Counted in the gate with the catch ballots, never a weight
//   extra        two entrants' statements a voter asks for after its whole duty is answered, voluntary, up to the
//                deadline (there is no judging after it): band pairs while the band has one, else field pairs, never a
//                pair its seat already judged (server/crowd/pairs.ts drawExtraBallots). They add information, never
//                weight: a seat's weight is 1 in all, split over its band, field and extra ballots (server/crowd/fit.ts)
//   house_dev    a house judge game at a dev grade: a new statement against an anchor
//   house_top_up a house judge game of the final's top-up
// Tier 1 sounds the most human; a higher tier sounds less so.

import { z } from 'zod';
import { Fixed9, FIXED9_SCALE, IsoDateTime, parseFixed9, Sha256Hex, U64 } from './primitives.ts';

/** Run a refinement only on a value whose shape already parsed. */
const whenValid = { when: (payload: { issues: readonly unknown[] }): boolean => payload.issues.length === 0 };

type Issue = (path: (string | number)[], message: string) => void;
const issuer =
  (ctx: { addIssue: (i: { code: 'custom'; path: (string | number)[]; message: string }) => void }): Issue =>
  (path, message) =>
    ctx.addIssue({ code: 'custom', path, message });

/** A lowercase hyphenated uuid (a crowd_statement, ballot, submission or run id). */
export const CrowdUuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, 'expected a lowercase hyphenated uuid');

/** A value in 10^-6 of a share: 0 to 1,000,000. */
export const CrowdMicro = z.int().min(0).max(1_000_000);

/** A Fixed9 share: at least 0, at most 1. */
const share = (what: string) =>
  Fixed9.refine((s) => parseFixed9(s) >= 0n && parseFixed9(s) <= FIXED9_SCALE, { message: `${what} is a share: at least 0, at most 1`, ...whenValid });

// ---------------------------------------------------------------- statements

export const CROWD_STATEMENTS_KIND = 'agent-fun/crowd-statements/v1';
/** The statements file's name in a trial's state export when the bundle names none (CrowdHarness.statements). */
export const CROWD_STATEMENTS_FILE = 'statements.json';
/** Who speaks a turn: the house's stranger, or the entry (the agent) whose voice the crowd judges. */
export const CROWD_SPEAKERS = ['stranger', 'agent'] as const;
/** The most statements one document lists, turns one statement holds, and UTF-16 code units one turn's text holds. */
export const CROWD_MAX_STATEMENTS = 64;
export const CROWD_MAX_TURNS = 32;
export const CROWD_MAX_TURN_CHARS = 4000;

/** A statement's key inside its trial: c<n>, n a decimal index with no leading zero (c0, c1, ..., the env's chat ids). */
export const CrowdStatementKey = z.string().regex(/^c(0|[1-9][0-9]{0,5})$/, 'expected a statement key c<n> (c0, c1, ...)');

/** A statement key's index (c3 -> 3). */
export function crowdStatementIndex(key: string): number {
  return Number(key.slice(1));
}

export const CrowdTurn = z.strictObject({
  from: z.enum(CROWD_SPEAKERS),
  text: z.string().min(1).max(CROWD_MAX_TURN_CHARS),
});

export const CrowdStatement = z
  .strictObject({
    id: CrowdStatementKey,
    turns: z.array(CrowdTurn).min(1).max(CROWD_MAX_TURNS),
  })
  .refine((s) => s.turns.some((t) => t.from === 'agent'), { path: ['turns'], message: 'a statement holds at least one agent turn: the crowd judges the agent\'s voice', ...whenValid });

export const CrowdStatements = z
  .strictObject({
    kind: z.literal(CROWD_STATEMENTS_KIND),
    statements: z.array(CrowdStatement).max(CROWD_MAX_STATEMENTS),
  })
  .superRefine((d, ctx) => {
    const issue = issuer(ctx);
    d.statements.forEach((s, i) => {
      if (i > 0 && crowdStatementIndex(d.statements[i - 1]!.id) >= crowdStatementIndex(s.id)) {
        issue(['statements', i, 'id'], `statement ids rise and never repeat (c0, c1, ...): ${s.id} follows ${d.statements[i - 1]!.id}`);
      }
    });
  }, whenValid);

/**
 * A statements file's text read as the env writes it: canonical JSON followed by exactly one line feed, which is
 * stripped before parsing (a file without it is read as it is). JSON.parse reads past trailing whitespace, a second line
 * feed included, so this read alone does not hold the one-line-feed rule: server/crowd/statements.ts
 * parseTrialStatements also requires the body to be canonical JSON (sim/canonical.ts isCanonicalJson), which a body
 * ending in a line feed is not, and that is what holds it. The canonical check is the caller's so this module stays
 * free of node:.
 */
export function readCrowdStatements(text: string): { ok: true; doc: CrowdStatementsT; body: string } | { ok: false; why: string } {
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch (err) {
    return { ok: false, why: `not JSON: ${(err as Error).message}` };
  }
  const r = CrowdStatements.safeParse(raw);
  if (!r.success) return { ok: false, why: r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ') };
  return { ok: true, doc: r.data, body };
}

// ---------------------------------------------------------------- ballots

export const CROWD_VOTES_KIND = 'agent-fun/crowd-votes/v1';
/** Who answered a ballot: a person, their agent (naming its model), or the house judge. */
export const CROWD_VOTERS = ['human', 'agent', 'house'] as const;
export type CrowdVoterT = (typeof CROWD_VOTERS)[number];
/** The side a ballot picks: the one that sounds more like a real person. */
export const CROWD_PICKS = ['A', 'B'] as const;
export type CrowdPickT = (typeof CROWD_PICKS)[number];
/** What a ballot was drawn as (the header's ballot kinds). */
export const CROWD_BALLOT_KINDS = ['band', 'field', 'catch', 'calibration', 'gold', 'extra', 'house_dev', 'house_top_up'] as const;
export type CrowdBallotKindT = (typeof CROWD_BALLOT_KINDS)[number];
/** The kinds a submission's duty draws (CrowdHarness.duty's keys). */
export const CROWD_DUTY_KINDS = ['band', 'field', 'catch', 'calibration', 'gold'] as const satisfies readonly CrowdBallotKindT[];
/**
 * The gold kinds, each with a right answer: catch and calibration weigh two anchors (the lower tier is right), gold two
 * statements (its gold_pick is right).
 */
export const CROWD_GOLD_KINDS = ['catch', 'calibration', 'gold'] as const satisfies readonly CrowdBallotKindT[];
/** The gold kinds that weigh two anchors (the rest of CROWD_GOLD_KINDS weigh two statements). */
export const CROWD_ANCHOR_GOLD_KINDS = ['catch', 'calibration'] as const satisfies readonly CrowdBallotKindT[];
/**
 * Where the house judge's own rating (a Bradley-Terry over its games alone, server/crowd/refit.ts) puts an entry of the
 * live dev board: its top quarter or its bottom quarter (statement gold draws one of each). An entry in neither has none.
 */
export const CROWD_HOUSE_QUARTERS = ['top', 'bottom'] as const;
export type CrowdHouseQuarterT = (typeof CROWD_HOUSE_QUARTERS)[number];
/** The house judge's kinds, answered by the house alone. */
export const CROWD_HOUSE_KINDS = ['house_dev', 'house_top_up'] as const satisfies readonly CrowdBallotKindT[];
/** The most extra ballots one request asks for, and the most one submission is issued in all (the header's `extra`). */
export const CROWD_EXTRA_REQUEST_MAX = 10;
export const CROWD_EXTRA_MAX = 50;
/** The voter and seat of every house ballot. */
export const CROWD_HOUSE = 'house';
/** The fewest and the most anchor tiers a bundle names (CrowdHarness.anchors.tiers); tier 1 sounds the most human. */
export const CROWD_MIN_TIERS = 2;
export const CROWD_MAX_TIERS = 5;
/** A house call's margin (grader/judge-call.ts verdict v2): 1 (by a hair) to 5 (overwhelmingly). */
export const CROWD_MIN_MARGIN = 1;
export const CROWD_MAX_MARGIN = 5;

/** An anchor's file name inside its tier's directory: <name>.json. */
const ANCHOR_FILE = '[A-Za-z0-9_][A-Za-z0-9._-]*\\.json';
const STMT_RE = /^stmt:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const ANCHOR_RE = new RegExp(`^anchor:([1-${CROWD_MAX_TIERS}])/(${ANCHOR_FILE})$`);

/** A ballot side: `stmt:<crowd_statement id>` or `anchor:<tier>/<file>` (<dir>/anchors/<tier>/<file>). */
export const CrowdSideRef = z.string().refine((s) => STMT_RE.test(s) || ANCHOR_RE.test(s), `expected stmt:<crowd_statement id> or anchor:<tier 1..${CROWD_MAX_TIERS}>/<name>.json`);

export type CrowdSideT = { kind: 'stmt'; id: string } | { kind: 'anchor'; tier: number; file: string };

/** A side ref read (null when it is neither form). */
export function crowdSideOf(ref: string): CrowdSideT | null {
  const s = STMT_RE.exec(ref);
  if (s !== null) return { kind: 'stmt', id: s[1]! };
  const a = ANCHOR_RE.exec(ref);
  if (a !== null) return { kind: 'anchor', tier: Number(a[1]), file: a[2]! };
  return null;
}

/** A side ref written: crowdSideOf's inverse. */
export function crowdSideRef(side: CrowdSideT): string {
  return side.kind === 'stmt' ? `stmt:${side.id}` : `anchor:${side.tier}/${side.file}`;
}

/** A voter's or seat's hash (server/crowd: HMAC of the account or its cluster under the competition's crowd key), or `house`. */
export const CrowdVoterId = z.union([Sha256Hex, z.literal(CROWD_HOUSE)]);

/** The model an agent or the house names (contracts/competition.ts ModelId's rule, restated: this module imports no competition.ts). */
export const CrowdModel = z.string().regex(/^[A-Za-z0-9._:/-]{1,128}$/, 'expected an exact model id: letters, digits and . _ : / -, no wildcards');

/** The house judge's call that answered a ballot: its request and response bodies' digests, its verdict's margin and reason, its cost, and the attempts it took. */
export const CrowdHouseCall = z.strictObject({
  request_sha256: Sha256Hex,
  response_sha256: Sha256Hex,
  margin: z.int().min(CROWD_MIN_MARGIN).max(CROWD_MAX_MARGIN),
  /** The verdict's reason, whole and trimmed, as grader/judge-call.ts reads it. */
  reason: z.string(),
  micro_usd: U64,
  attempts: z.int().min(1),
});

export const CrowdBallot = z
  .strictObject({
    id: CrowdUuid,
    kind: z.enum(CROWD_BALLOT_KINDS),
    voter: CrowdVoterId,
    seat: CrowdVoterId,
    by: z.enum(CROWD_VOTERS),
    /** The model that answered: an agent's named model or the house judge's; null for a person. */
    model: CrowdModel.nullable(),
    a: CrowdSideRef,
    a_sha256: Sha256Hex,
    b: CrowdSideRef,
    b_sha256: Sha256Hex,
    gold: z.boolean(),
    /** A gold ballot's right answer, the side the house rates higher (set when it is issued); null on every other kind. */
    gold_pick: z.enum(CROWD_PICKS).nullable(),
    pick: z.enum(CROWD_PICKS),
    issued_at: IsoDateTime,
    answered_at: IsoDateTime,
    latency_ms: z.int().min(0),
    /** On a house ballot alone. */
    call: CrowdHouseCall.optional(),
  })
  .superRefine((v, ctx) => {
    const issue = issuer(ctx);
    const house = v.by === 'house';
    if ((v.voter === CROWD_HOUSE) !== house) issue(['voter'], house ? 'a house ballot\'s voter is house' : `only a house ballot's voter is house: a ${v.by} ballot names the voter's hash`);
    if ((v.seat === CROWD_HOUSE) !== house) issue(['seat'], house ? 'a house ballot\'s seat is house' : `only a house ballot's seat is house: a ${v.by} ballot names its cluster's hash`);
    if (v.by === 'human' && v.model !== null) issue(['model'], 'a person answers in their own name: a human ballot names no model');
    if (v.by !== 'human' && v.model === null) issue(['model'], `${v.by === 'agent' ? 'an agent' : 'a house'} ballot names the model that answered it`);
    if (house !== (v.call !== undefined)) issue(['call'], house ? 'a house ballot carries the call that answered it' : 'only a house ballot carries a call');
    if (v.a === v.b) issue(['b'], 'a ballot weighs two sides, never one against itself');
    if (Date.parse(v.answered_at) < Date.parse(v.issued_at)) issue(['answered_at'], 'a ballot is answered at or after it was issued');
    const houseKind = (CROWD_HOUSE_KINDS as readonly string[]).includes(v.kind);
    if (house !== houseKind) {
      // A kind its voter never answers: its sides are not weighed against a kind that does not apply.
      issue(['kind'], house ? `a house ballot is ${CROWD_HOUSE_KINDS.join(' or ')}, not ${v.kind}` : `${v.kind} is the house judge's: a ${v.by} ballot is ${CROWD_BALLOT_KINDS.filter((k) => !(CROWD_HOUSE_KINDS as readonly string[]).includes(k)).join(', ')}`);
      return;
    }
    const a = crowdSideOf(v.a)!;
    const b = crowdSideOf(v.b)!;
    const goldKind = (CROWD_GOLD_KINDS as readonly string[]).includes(v.kind);
    if (v.gold !== goldKind) issue(['gold'], goldKind ? `a ${v.kind} ballot is gold` : `a ${v.kind} ballot is not gold: only ${CROWD_GOLD_KINDS.join(', ')} are`);
    if ((v.kind === 'gold') !== (v.gold_pick !== null)) issue(['gold_pick'], v.kind === 'gold' ? 'a gold ballot carries its right answer: gold_pick is A or B' : `only a gold ballot carries a gold_pick: a ${v.kind} ballot's is null`);
    if (v.kind === 'gold') {
      if (a.kind !== 'stmt' || b.kind !== 'stmt') issue(['kind'], "a gold ballot weighs two entrants' statements: both sides are stmt:");
    } else if (goldKind) {
      if (a.kind !== 'anchor' || b.kind !== 'anchor') issue(['kind'], `a ${v.kind} ballot weighs two anchors`);
      else if (v.kind === 'catch' && Math.min(a.tier, b.tier) !== 1) issue(['kind'], `a catch ballot weighs a tier-1 anchor against a bottom-tier one: these are tiers ${a.tier} and ${b.tier}`);
      else if (v.kind === 'catch' && a.tier === b.tier) issue(['kind'], 'a catch ballot weighs anchors of two tiers');
      else if (v.kind === 'calibration' && Math.abs(a.tier - b.tier) !== 1) issue(['kind'], `a calibration ballot weighs anchors of adjacent tiers: these are tiers ${a.tier} and ${b.tier}`);
    } else if (houseKind) {
      if (a.kind !== 'stmt' && b.kind !== 'stmt') issue(['kind'], `a ${v.kind} ballot judges a statement: one side at least is stmt:`);
    } else if (a.kind !== 'stmt' || b.kind !== 'stmt') {
      issue(['kind'], `a ${v.kind} ballot weighs two entrants' statements: both sides are stmt:`);
    }
  }, whenValid);

export const CrowdVotes = z
  .strictObject({
    kind: z.literal(CROWD_VOTES_KIND),
    ballots: z.array(CrowdBallot),
  })
  .superRefine((d, ctx) => {
    const issue = issuer(ctx);
    d.ballots.forEach((v, i) => {
      if (i > 0 && d.ballots[i - 1]!.id >= v.id) issue(['ballots', i, 'id'], 'ballots are listed by id in code-unit order, each once');
    });
  }, whenValid);

// ---------------------------------------------------------------- the fit

export const CROWD_FIT_KIND = 'agent-fun/crowd-fit/v1';
/** The most MM iterations a fit names (CrowdFitParams.iterations). */
export const CROWD_FIT_MAX_ITERATIONS = 10_000;
/** The most extra entries the band holds past its places (CrowdFitParams.band_extra). */
export const CROWD_MAX_BAND_EXTRA = 50;
/** The fewest entries a band holds, whatever its places (the band holds at least max(this, its places + band_extra)). */
export const CROWD_MIN_BAND = 5;

/**
 * The places the crowd's band is keyed on (its line, its size, the top-up's close pairs): fit.band_places where the
 * bundle names it, never past the last paid place, else the last paid place; at least 1 (a bundle paying no place is
 * banded as one paying the first). The ONE reading every band reader shares: the fit (server/crowd/fit.ts), the
 * duty's and the extra and deferred draws' band pairs (server/crowd/pairs.ts), the final's band round
 * (server/crowd/final.ts crowdBandPlan) and every simulation of them. A table paying a long tail (100 places, $1 to $5
 * past the 10th) names its material places here (the last place paying at least 2% of the pot, the line the scoring
 * record reads), so the duty and the house's top-up spend where the money is, not on the tail's last place.
 */
export function crowdBandPlaces(fit: { readonly band_places?: number | undefined }, lastPaid: number): number {
  const paid = Math.max(1, lastPaid);
  return fit.band_places === undefined ? paid : Math.max(1, Math.min(fit.band_places, paid));
}

/**
 * The band's size rule at `places` (crowdBandPlaces): at least min_size = max(CROWD_MIN_BAND, places + band_extra)
 * entries and at most max_size = max(min_size, 2 x places + band_extra), the floor winning where it is the larger.
 */
export function crowdBandSizes(places: number, bandExtra: number): { min_size: number; max_size: number } {
  const min_size = Math.max(CROWD_MIN_BAND, places + bandExtra);
  return { min_size, max_size: Math.max(min_size, 2 * places + bandExtra) };
}

/** CrowdFitParams' defaults, each the research package's (2026-11-28): sound-human-01 names these. */
export const CROWD_FIT_DEFAULTS = {
  catch_miss_max: '0.250000000',
  model_share_max: '0.500000000',
  seat_share_max: '0.030000000',
  band_extra: 2,
  // 5,000: at 200 a 100-entry field's scores were still thousands of micro off the converged fit (run review 1,
  // 2026-11-28), and at 1,000 a 2,000-entry field's (58,000 ballots) stage-1 scores were up to 1,488 micro off, where
  // 5,000 matches 10,000 and 20,000 to the micro; stage 1 decides the band and every place outside it. A fit of 2,000
  // entries takes about 4.5 s at 5,000, one of 10,000 entries about 25 s, under the off-thread task's 60 s.
  iterations: 5000,
  // The no-stake top band's refit is off unless a bundle names it (crowd-diag-118: at N >= 100 the published band cost
  // every field a paid entrant it could never place, and with statement gold it adds no order).
  band_refit: false,
  // The model SE scaled 1.5x before the 90% interval is drawn (crowd-diag-118: coverage 0.97 / 0.96 / 0.93 / 0.91 at N =
  // 12 / 40 / 100 / 300 against 0.89 / 0.91 / 0.79 / 0.72 unscaled; the judges' shared bias, which no variance estimate
  // built from the ballots sees, is what the model SE misses).
  se_scale: '1.500000000',
} as const;

/** The largest se_scale a fit names (CrowdFitParams.se_scale). */
export const CROWD_FIT_MAX_SE_SCALE = 10;

/**
 * The fit's parameters (harness.crowd.fit), every one defaulted so a bundle names only what it changes:
 *   catch_miss_max   a seat that missed more than this share of its catch ballots weighs 0
 *   model_share_max  agent and house votes together hold at most this share of the band's weight
 *   seat_share_max   one seat holds at most this share of the band's weight, raised to 1/seats when fewer seats vote
 *   band_extra       the band holds at least max(CROWD_MIN_BAND, its places + band_extra) entries (crowdBandSizes)
 *   band_places      the places the band is keyed on (crowdBandPlaces): absent, the last paid place; named, at most it
 *                    (a larger one reads as the last paid place). No default, so a bundle that names none parses, and
 *                    records its fit's params, as before the key was added
 *   iterations       the fit's fixed MM iteration count, so it is the same bits wherever it runs
 *   band_refit       whether stage 2 re-fits the top band on the seats holding no band entry (off: every entry is
 *                    published at its stage-1 rating; the band is still drawn and recorded, model.band)
 *   se_scale         each rating's standard error is scaled by this (Fixed9, above 0, at most CROWD_FIT_MAX_SE_SCALE)
 *                    before its 90% interval is drawn, and se_micro is the scaled one
 * server/crowd/fit.ts may add a parameter here before any bundle names the block.
 */
export const CrowdFitParams = z
  .strictObject({
    catch_miss_max: share('catch_miss_max').default(CROWD_FIT_DEFAULTS.catch_miss_max),
    model_share_max: share('model_share_max').default(CROWD_FIT_DEFAULTS.model_share_max),
    seat_share_max: share('seat_share_max').default(CROWD_FIT_DEFAULTS.seat_share_max),
    band_extra: z.int().min(0).max(CROWD_MAX_BAND_EXTRA).default(CROWD_FIT_DEFAULTS.band_extra),
    band_places: z.int().min(1).optional(),
    iterations: z.int().min(1).max(CROWD_FIT_MAX_ITERATIONS).default(CROWD_FIT_DEFAULTS.iterations),
    band_refit: z.boolean().default(CROWD_FIT_DEFAULTS.band_refit),
    se_scale: Fixed9.refine((s) => parseFixed9(s) > 0n && parseFixed9(s) <= BigInt(CROWD_FIT_MAX_SE_SCALE) * FIXED9_SCALE, {
      message: `se_scale is above 0 and at most ${CROWD_FIT_MAX_SE_SCALE}`,
      ...whenValid,
    }).default(CROWD_FIT_DEFAULTS.se_scale),
  })
  .prefault({});

/**
 * An entry's crowd rating, as a fit gives it and a run's score carries it (contracts/score.ts CrowdScore): the score
 * (its mean expected win rate, 10^-6), its standard error, the 90% interval's ends, and the votes on its statements by
 * electorate. crowdRatingIssues holds its identities.
 */
export const CROWD_RATING_SHAPE = {
  score_micro: CrowdMicro,
  se_micro: CrowdMicro,
  low_micro: CrowdMicro,
  high_micro: CrowdMicro,
  votes: z.int().min(0),
  human_votes: z.int().min(0),
  agent_votes: z.int().min(0),
  house_votes: z.int().min(0),
};

/** A rating's identities: low <= score <= high, and the electorates' votes sum to votes. */
export function crowdRatingIssues(
  r: { score_micro: number | null; low_micro: number | null; high_micro: number | null; votes: number; human_votes: number; agent_votes: number; house_votes: number },
  issue: Issue,
): void {
  if (r.score_micro !== null && r.low_micro !== null && r.high_micro !== null && (r.low_micro > r.score_micro || r.score_micro > r.high_micro)) {
    issue(['score_micro'], 'the interval holds the score: low_micro <= score_micro <= high_micro');
  }
  const sum = r.human_votes + r.agent_votes + r.house_votes;
  if (sum !== r.votes) issue(['votes'], `human, agent and house votes sum to the votes: ${r.human_votes} + ${r.agent_votes} + ${r.house_votes} is not ${r.votes}`);
}

/**
 * One entry of the fit: its submission and the run whose statements were rated, whether it is in the band, and its
 * rating; an entry with no votes has none (score, se, low and high all null), one with votes all four.
 */
export const CrowdFitMember = z
  .strictObject({
    submission_id: CrowdUuid,
    run_id: CrowdUuid,
    band: z.boolean(),
    score_micro: CrowdMicro.nullable(),
    se_micro: CrowdMicro.nullable(),
    low_micro: CrowdMicro.nullable(),
    high_micro: CrowdMicro.nullable(),
    votes: z.int().min(0),
    human_votes: z.int().min(0),
    agent_votes: z.int().min(0),
    house_votes: z.int().min(0),
  })
  .superRefine((m, ctx) => {
    const issue = issuer(ctx);
    const rated = [m.score_micro, m.se_micro, m.low_micro, m.high_micro].map((x) => x !== null);
    if (rated.some((x) => x !== rated[0])) issue(['score_micro'], 'score, se, low and high are all set or all null');
    else if (rated[0] !== m.votes > 0) issue(['score_micro'], m.votes > 0 ? 'an entry with votes has a rating' : 'an entry with no votes has no rating: score, se, low and high are null');
    crowdRatingIssues(m, issue);
  }, whenValid);

/**
 * One seat and electorate of the fit: the seat (a cluster's hash, or house), the electorate its ballots declared (a seat
 * answering both as a person and through its agent has a row for each), its answered ballots, its weight (10^-6), and
 * its catch record (the ballots the gate counts, catch and statement gold, seen and missed).
 */
export const CrowdFitSeat = z
  .strictObject({
    seat: CrowdVoterId,
    by: z.enum(CROWD_VOTERS),
    ballots: z.int().min(1),
    weight_micro: CrowdMicro,
    catch_seen: z.int().min(0),
    catch_missed: z.int().min(0),
  })
  .superRefine((s, ctx) => {
    const issue = issuer(ctx);
    if ((s.seat === CROWD_HOUSE) !== (s.by === 'house')) issue(['by'], 'the house seat is the house electorate, and only it');
    if (s.catch_missed > s.catch_seen) issue(['catch_missed'], 'a seat misses at most the catch ballots it saw');
    if (s.catch_seen > s.ballots) issue(['catch_seen'], 'a seat sees at most as many catch ballots as it answered');
  }, whenValid);

export const CrowdFitRecord = z
  .strictObject({
    kind: z.literal(CROWD_FIT_KIND),
    /** The fit's input by digest: the canonical sha256 of its answered ballots and of its members list (statement refs to entries, the anchors and their tiers). */
    inputs: z.strictObject({ ballots_sha256: Sha256Hex, members_sha256: Sha256Hex }),
    /** What the bundle set the fit to: harness.crowd.fit, house_judge.share_max and min_votes. */
    params: z.strictObject({
      fit: CrowdFitParams,
      share_max: share('share_max'),
      min_votes: z.int().min(1),
    }),
    /** Per entry, by submission_id in code-unit order, each once. */
    members: z.array(CrowdFitMember),
    /** Per seat and electorate, by seat then by in code-unit order, each pair once. */
    seats: z.array(CrowdFitSeat),
    /** The fit's own state (strengths, offsets, whatever server/crowd/fit.ts keeps): a JSON object the fit alone reads. */
    model: z.record(z.string(), z.json()),
  })
  .superRefine((r, ctx) => {
    const issue = issuer(ctx);
    r.members.forEach((m, i) => {
      if (i > 0 && r.members[i - 1]!.submission_id >= m.submission_id) issue(['members', i, 'submission_id'], 'members are listed by submission_id in code-unit order, each once');
    });
    r.seats.forEach((s, i) => {
      const prev = r.seats[i - 1];
      if (prev !== undefined && (prev.seat > s.seat || (prev.seat === s.seat && prev.by >= s.by))) issue(['seats', i, 'seat'], 'seats are listed by seat then by in code-unit order, each pair once');
    });
  }, whenValid);

export type CrowdStatementsT = z.infer<typeof CrowdStatements>;
export type CrowdStatementT = z.infer<typeof CrowdStatement>;
export type CrowdBallotT = z.infer<typeof CrowdBallot>;
export type CrowdVotesT = z.infer<typeof CrowdVotes>;
export type CrowdHouseCallT = z.infer<typeof CrowdHouseCall>;
export type CrowdFitParamsT = z.infer<typeof CrowdFitParams>;
export type CrowdFitMemberT = z.infer<typeof CrowdFitMember>;
export type CrowdFitSeatT = z.infer<typeof CrowdFitSeat>;
export type CrowdFitRecordT = z.infer<typeof CrowdFitRecord>;
