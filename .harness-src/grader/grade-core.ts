// The grading code the server's job worker (grader/worker.ts) and the kit's command line both run: the judge heat's
// send and play (sendJudgeHeat, playJudgeBar, scoreWithJudge, readJudgeDir, readJudgeBarDir and the judge state they
// keep), a phase's seed (phaseSeed, competitionSeedKey), an entry's runtime and sandbox isolation (entryRuntime,
// sandboxIsolation), an agent dataset's digest, a run's secret hits and the router target of a model. Moved here from
// grader/worker.ts unchanged, so `makefun check`, `grade-local`, `regrade`, `verify-result`, `eras` and `judge-rate`
// (cli/) take them without the worker itself: the worker loads the server's queue (server/jobs.ts), its routes and
// its lifecycle jobs, and the kit's one-file bundle (server/kit/cli-bundle.ts) inlines every module its command line
// reaches, so none of those, nor the farm, ban and payout screens behind them, ride in an entrant's kit
// (tests/unit/kit-cli-bundle-imports.test.ts, SUP-013906). This module imports nothing from the worker, the queue
// or a route; a type it names from them is a type-only import, erased. "The worker's header" in its comments is
// grader/worker.ts's.

import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readdirSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { judgeBarArtifactPath, JUDGE_NAMES_NO_MODEL, namedJudgeAgent, PROGRAM_JUDGE_ANCHORS_DIR, type HarnessT, type ProgramHarnessT, type ProgramJudgeT } from '../contracts/competition.ts';
import { IsoDateTime, U64 } from '../contracts/primitives.ts';
import type { AuthorshipSummaryT, ProgramJudgeScoreT, ScoreT } from '../contracts/score.ts';
import type { DatasetLoadOptions, MirrorHooks } from '../server/blob-tier/mirror.ts';
import { LocalObjectStore, OBJECT_NAMESPACES, objectKeyProblem, type ObjectEntry, type ObjectNamespace, type ObjectStore } from '../server/blob-tier/object-store.ts';
import type { BlobStore } from '../server/blobstore.ts';
import { COMPETITIONS_DIR, programCompetitionDir, treeSha256, treeSha256Async } from '../server/competitions/load.ts';
import { loadConfig, type SolanaCluster } from '../server/config.ts';
import { causeChainOf, type Db } from '../server/db/client.ts';
import type { dataset } from '../server/db/schema.ts';
import type { DossierViewPolicy } from '../server/judging/dossier-view-budget.ts';
import type { JobQueue } from '../server/jobs.ts';
import { PermanentJobError } from '../server/job-errors.ts';
import type { JudgeCallRole } from '../server/ops/metrics.ts';
import type { DrandChain } from '../server/repos/freshness.ts';
import type { SnapshotIndex } from '../server/repos/index-tar.ts';
import type { BarsDataset } from '../sim/bars/engine.ts';
import type { ClmmDataset } from '../sim/clmm/engine.ts';
import type { BtcLedgerDataset } from '../sim/btc-ledger/dataset.ts';
import type { ReplayDataset } from '../sim/engine.ts';
import { canonicalJson, canonicalSha256, compareCodeUnits, sha256Hex } from '../sim/canonical.ts';
import type { UniverseSampleT } from '../sim/universe.ts';
import type { SecretProvider } from '../contracts/entry-secrets.ts';
import type { entrySecretSealSettings } from '../server/secrets/seal.ts';
import type { FormIndex } from './gateway/secret-mask.ts';
import type { GatewayBundle } from './gateway/bundle.ts';
import { routerModel } from './dialect.ts';
import type { MasqBuildKeyBroker, MasqJudgeKeyBroker, RetiredTrialKey } from './gateway/masq.ts';
import type { EntryFacts } from './grade.ts';
import type { ClmmScorer } from './harnesses.ts';
import type { SecretHit } from './record.ts';
import type { regradeAgentL2 } from './regrade.ts';
import { buildScore, scoreDigest, type EligibilityRules } from './score.ts';
import type { StarterFile } from './size.ts';
import type { CodeHeatPartialStore, TimingSandbox } from './code-heat.ts';
import type { JudgeHeatCallT, JudgeHeatPartialT, JudgeHeatScheduleT, JudgeHeatSetupT, JudgeHeatSpareT, JudgePlannedCallT, JudgeSettledCallT, JudgeSpareEndT } from './judge-heat.ts';
import { JUDGE_HEAT_FORMAT_V6, judgeHeatPanelFormat, judgeHeatScheduleCeiling, judgeHeatShadowOf } from './judge-heat.ts';
import type { JudgeBackupRule, JudgeCallOutcome, JudgeSendState } from './judge-backup.ts';
import type { JudgeBarCallT, JudgeBarPlannedCallT, JudgeBarRecordT, JudgeBarSetupT } from './judge-bar.ts';
import type { JudgeCallResult, JudgeForms, JudgeHeat } from './judge-call.ts';
import type { JudgeOfHeatT } from '../server/judging/pool.ts';
import { JUDGE_PANEL_POOL_FILE, JudgePanelPoolError, judgePanelPoolRead, type JudgePanelMemberT, type JudgePanelPoolT } from '../server/judging/panel.ts';
import type { JudgePin, OpenRouterGenerationRead } from '../server/openrouter-judge.ts';
import type { IsolationCheck } from './sandbox/network.ts';
import type { ScrapeHeatClock, ScrapeHeatDeps, ScrapeHeatEvent, ScrapeHeatOptions, ScrapePacing } from './scrape/heat.ts';
import { ENTRY_SCRIPTS, type Door, type HostedServices, type Runtime, type Sandbox } from './sandbox/types.ts';

// ---------------------------------------------------------------- the sandbox layout (the worker's header's `layout`)

/** The lanes client a `pod` pass's forwarders and a `pod` heat's gateway run in (server/sandbox-host/services.ts LanesClient). */
export interface OnePodLanes {
  /** The lanes pod opened (idempotent): awaited before a `pod` pass or heat sets out; a NodeRoomError when the node has no room for it. */
  open(): Promise<unknown>;
  readonly hosted: HostedServices;
  readonly door: Door;
}

/** What hosts the `pod` layout in this process (the pipeline's: the k8s sandbox with a pod of its own). */
export interface OnePodHost {
  /** The sandbox's one-pod view (K8sSandbox.onePod): `pods`, and its plain spawn (the base's staged pod). */
  view(): Sandbox;
  /** The process's one lanes client, made on its first call (nothing before it: no lanes directory, no lanes pod). */
  lanes(): OnePodLanes;
}

/** The sandbox layout's inputs (the worker's header's `layout`): GradeWorkerDeps.onePod, AgentTrialDeps.onePod, HindsightAuditDeps.onePod. */
export interface OnePodDeps {
  /**
   * Go-live's instant as the one-pod-from site setting held it when this process booted (server/ops/one-pod-from.ts
   * readOnePodFrom, read once), or null while it held none: then every fresh job runs `split`, as before.
   */
  from: Date | null;
  /** This process's host of the `pod` layout, or null when it cannot host one (no k8s sandbox with a pod of its own). */
  host: OnePodHost | null;
}

// ---------------------------------------------------------------- the mirror (the worker's header's)

/** What a grader's sealed and frozen-dataset reads call of the tier mirror (server/blob-tier/mirror.ts MirrorHooks). */
export type GraderMirror = Pick<MirrorHooks, 'sealed' | 'datasetDir'>;

export interface GradeWorkerDeps {
  db: Db;
  blobs: BlobStore;
  sandbox: Sandbox;
  /**
   * The ObjectStore the judge state goes through (the worker's header's `judge state`: the `judge-keys`, `judge-pool`,
   * `heat-partials` and `judge-live` namespaces). Default judgeStateObjectsOf: the claim's own directories when `blobs`
   * is a BlobStore, else the process's (objectStoreFor: the makefun-blobs tier with MAKEFUN_BLOB_URL, its config
   * parsed once per store configuration: environmentJudgeObjectsOf).
   */
  objects?: ObjectStore;
  /**
   * The sandbox layout's inputs (the worker's header's `layout`): go-live's instant as read at boot and this process's host of
   * the `pod` layout. Absent: dormant, every job `split` as before, and a flagged run's job refused (onePodHostOf).
   */
  onePod?: OnePodDeps;
  /** Existing directory for the executions' scratch directories (named for the job when the handler is handed one: the worker's header's `scratch`). */
  workRoot: string;
  /**
   * A phase's frozen dataset (its chunks read and parsed) and its universe sample rule (default createDatasetLoader()).
   * Each loader is handed the grade attempt's `{ signal }` where there is one (DatasetLoadOptions): a loader that waits
   * (mirror.ts mirroredLoader, off the claim, on its directory's copy) ends that wait with the abort's reason; one that
   * takes no options (the defaults, reading a local directory) reads as ever.
   */
  loadDataset?(row: typeof dataset.$inferSelect, opts?: DatasetLoadOptions): Promise<{ dataset: ReplayDataset; sample: UniverseSampleT }>;
  /** A bars-replay/v1 phase's frozen bars window (its bars files read and parsed; default createBarsDatasetLoader()). */
  loadBarsDataset?(row: typeof dataset.$inferSelect, opts?: DatasetLoadOptions): Promise<{ dataset: BarsDataset }>;
  /** A clmm-replay/v1 phase's frozen pool window (its bars and rows files read and parsed; default createClmmDatasetLoader()). */
  loadClmmDataset?(row: typeof dataset.$inferSelect, opts?: DatasetLoadOptions): Promise<{ dataset: ClmmDataset }>;
  /**
   * A btc-ledger/v1 phase's frozen window of 15-minute candles (its series files read and verified; default
   * worker.ts btcLedgerLoaderOf(mirror): dataset.ts createBtcLedgerDatasetLoader under the tier mirror when there is one).
   * One given here is used as it is, the mirror its own concern, as the other loaders' are.
   */
  loadBtcLedgerDataset?(row: typeof dataset.$inferSelect, opts?: DatasetLoadOptions): Promise<{ dataset: BtcLedgerDataset }>;
  /**
   * What scores a clmm-replay/v1 action log (harnesses.ts ClmmPlanInput.scorer; default
   * sim/clmm/metrics.ts scoreClmmActionLog). Its LVR is held to LVR leg by leg whatever it is (the
   * header's `platform fault`); a test plants a fault in one.
   */
  clmmScorer?: ClmmScorer;
  /**
   * The submission's authorship summary (transcripts/authorship.ts ledger.summary) priced under
   * `pricingRev`: of algorithm `algoVersion` (a regrade's: the version its stored run was graded
   * with), else the newest; null when none was computed (default loadStoredAuthorship).
   */
  loadAuthorship?(submissionId: string, pricingRev: string, algoVersion?: number): Promise<AuthorshipSummaryT | null>;
  /**
   * A program/v1 competition's directory, and a sealed-window one's, holding its sealed-window.yaml (the worker's header's
   * `fail key`; default competitions/<slug>; a pack competition's server/competitions/load.ts programCompetitionDir,
   * competitions/code-tests-01 for a sponsored one: competitionDirOf, the worker's header's `pack`).
   */
  competitionDir?(slug: string): string;
  /**
   * A competition's starter as its kit hands it out, each file's path relative to starter/ with its size and sha256
   * (grader/size.ts StarterFile): what a program/v1 size count leaves out of an entry that kept it unchanged (the
   * header's `size`). Read only under a size count. Default: competitionStarter(COMPETITIONS_DIR, slug).
   */
  starter?(slug: string): Promise<readonly StarterFile[]>;
  /**
   * MAKEFUN_SEALED_DIR (config.sealedDir): where an instance-drawn competition's instances and draw
   * records are, <sealedDir>/<slug>/instance/ (the worker's header's `instance`), and a sealed-window
   * competition's draw record, <sealedDir>/<slug>/draw.json, which a phase-secret+beacon/v1 final
   * phase's fail key mixes the signature of (the worker's header's `fail key`). Default: the environment's, as
   * server/config.ts resolves it (load.ts sealedDirFromEnv).
   */
  sealedDir?: string;
  /**
   * The tier mirror's hooks (the worker's header's `mirror`; server/blob-tier/mirror.ts, server/pipeline/index.ts tierMirrorOf):
   * off the data claim, what copies `sealed/<slug>/` into sealedDir before a draw record, an instance or a trial's tree
   * is read, and a frozen dataset row's directory before it is read. Absent (or NO_MIRROR): the claim is the directory,
   * and nothing is copied.
   */
  mirror?: GraderMirror;
  /**
   * The drand chain an instance sidecar's beacon, or a sealed window's, may name besides quicknet
   * (config.drandChain: a dev-auth MAKEFUN_DRAND_CHAIN test chain; quicknet names none). Default:
   * MAKEFUN_DRAND_CHAIN from the environment under dev auth (MAKEFUN_DEV_AUTH with NODE_ENV development
   * or test), else quicknet alone.
   */
  drandChain?: DrandChain;
  /**
   * This process's cluster (config.solanaCluster), whose competition_escrow row a panel final's draw and a regrade's held
   * panel read the committed entries_deadline of (panelEntriesDeadlineOf: the escrow the final kit's verifier reads; one
   * on another cluster never). Default: SOLANA_CLUSTER from the environment (graderClusterOf; unset, mainnet).
   */
  cluster?: SolanaCluster;
  /**
   * The server secret a server-secret/v1 final phase's fail key is derived from (config.betterAuthSecret;
   * the pipeline passes it); never read for a phase-secret+beacon/v1 one. Default: BETTER_AUTH_SECRET
   * from the environment, else server/auth.ts's dev-only DEV_AUTH_SECRET (config.ts requires a real
   * secret in production).
   */
  failKeySecret?: string;
  /**
   * Where a grade job that died for good is paged, one line each (the worker's header's `dead grade job`), and a
   * fail key that cannot be derived (the worker's header's `fail key`; default console.error, as a dead hindsight
   * audit job is paged).
   */
  page?: (line: string) => void;
  /**
   * Where a dead grade job recorded without a page (its entry is out) is logged, what a grade or regrade
   * job's attempt removed of one that died (the worker's header's `scratch`), a fail key that cannot be
   * derived once it was paged within the hour, and a race's crosscheck on a landed grade that could not
   * compare a racer or failed (the worker's header's `crosscheck`; default console.log).
   */
  log?: (line: string) => void;
  /**
   * The clock a dead grade job's row is written at, an agent/v1 run starts at, fail-key pages are spaced by, a final
   * grade under a build meter waits for masq by (the worker's header's `metered`), and a code-heat job reads against its
   * attempt's expiry (the worker's header's `hand-on`; default the wall clock).
   */
  now?: () => Date;
  /**
   * Where an agent/v1 grade sends its trials' jobs and its fan-in's, a final grade under a build meter sends itself
   * again for when masq has settled (the worker's header's `metered`), and a code-heat job hands itself on (the worker's header's
   * `code heat`: a wait slot, and the rest of a heat its attempt cannot hold, `hand-on`): the pipeline's queue. Without
   * it an agent/v1 grade job fails (a retryable Error): nothing could run its trials; and so does a metered final grade
   * inside its settle window. Its `draining` (the pipeline's JobQueue: true once this process drains or stops, from its
   * drain's first step) ends a judge-contender job after the round in hand (grader/judge-contender-job.ts); absent, no
   * job reads a drain.
   */
  jobs?: Pick<JobQueue, 'send'> & Partial<Pick<JobQueue, 'draining'>>;
  /** The gateway forwarder an agent/v1 L2 regrade replays its trials through (default grader/gateway/bundle.ts gatewayBundle, cached under <workRoot>/gateway). */
  forwarder?: () => Promise<Pick<GatewayBundle, 'dir' | 'script'>>;
  /** The engine check an agent/v1 L2 regrade passes before it replays (the worker's header's `isolation`; default sandboxIsolation(sandbox), null: none). */
  isolation?: IsolationCheck | null;
  /** What runs an agent/v1 L2 regrade (default grader/regrade.ts regradeAgentL2): a test's stand-in reads the request it was handed. */
  regradeAgentL2?: typeof regradeAgentL2;
  /** A scrape/v1 heat's parts (the worker's header's `scrape/v1`): its lease, drand, gateway, launcher, pacing; tests replace the heat's own. */
  scrape?: ScrapeWorkerDeps;
  /**
   * The sandbox a code-fastest timing reads CPU time on (the worker's header's `code heat`): its openCpuClock is opened once for
   * the process (processCpuClock) and every timed run goes to the timed sandbox it hands back. Default: `sandbox` when it
   * is the docker or the k8s driver (timingSandboxOf); null, none (the process driver reads no CPU time): a dev grade is
   * recorded untimed and a heat is refused. A test hands in one whose clock it drives.
   */
  timingSandbox?: TimingSandbox | null;
  /**
   * The masq broker a fresh grade of an entry under a build meter syncs its entrant's build keys through first (the
   * header's `metered`: server/metering/sync.ts syncEntrantKeys reads its request pages): the pipeline hands in the one
   * its metering job runs on (server/pipeline/index.ts startWorkers). Default: the environment's (server/config.ts
   * loadConfig: MAKEFUN_LLM_GATEWAY=masq with MAKEFUN_LLM_GATEWAY_URL and MAKEFUN_LLM_GATEWAY_ADMIN_KEY, masq.ts
   * masqBrokerFromConfig), made when first needed. Null, or MAKEFUN_LLM_GATEWAY off: none, and a fresh grade of an
   * entrant holding a key still to sync fails as a retryable Error. A regrade never calls it.
   */
  meter?: Pick<MasqBuildKeyBroker, 'requests'> | null;
  /** A judged final's heat (the worker's header's `judge heat`): where its calls go. */
  judge?: JudgeWorkerDeps;
  /**
   * How a grade, a regrade and a code heat open an entrant's env-lane entry secrets (the worker's header's `entry secrets`): the
   * grader's seal settings, whose private keys open them (default the environment's, entrySecretSealSettings of
   * loadConfig(), read when an entrant's secrets are first opened).
   */
  entrySecrets?: Pick<AgentEntrySecretDeps, 'seal'>;
}

/** Where a judge heat's calls go (GradeWorkerDeps.judge; the worker's header's `judge heat`). */
export interface JudgeWorkerDeps {
  /**
   * The broker each attempt of a heat mints its judge key at, and retires it at (grader/judge-call.ts openJudgeHeat).
   * Default: the environment's, made when first needed from one loadConfig(): server/superbot-router.ts judgeKeyBroker over
   * masq's (masq.ts masqBrokerFromConfig, as GradeWorkerDeps.meter's) and, with MAKEFUN_SUPERBOT_ROUTER_URL and
   * MAKEFUN_SUPERBOT_ROUTER_KEY set, superbot-router's (routerJudgeBroker), which mints for the models it serves (a judge
   * on superbot, superbot-fast, superbot-flash or a DeepSeek-V4.1-Flash id then dials the router directly; every other
   * judge, Claude's included, stays on masq) and retires a router key id as the router's. Null, or MAKEFUN_LLM_GATEWAY off
   * with the router pair unset: none, and a heat due fails as a PermanentJobError.
   */
  broker?: MasqJudgeKeyBroker | null;
  /** The fetch the judge's calls go out on (default globalThis.fetch). */
  fetch?: typeof fetch;
  /** One call's bound, ms (default grader/judge-call.ts's). */
  timeoutMs?: number;
  /** The most of a heat's planned calls in flight at once (default JUDGE_HEAT_CONCURRENCY; 1 sends them one at a time). */
  concurrency?: number;
  /**
   * The rule a heat's calls still out near a batch's end are backed up by (the worker's header's `judge heat`;
   * grader/judge-backup.ts): undefined, the house's (judgeBackupRuleOf: JUDGE_BACKUP on a masq key; a plan's heat takes none);
   * null, none (each call sent once, as before backups).
   */
  backup?: JudgeBackupRule | null;
  /** The clock a heat's sends are aged and stamped by, and its backup wake sleeps on (default Date.now and a timer). */
  clock?: JudgeHeatClock;
  /**
   * The models this process has seen answer a forced form (sendJudgeHeatCalls: a heat's first call then goes out with
   * the rest). Default: with the environment's broker, a memo of the process's (6 h); with an injected broker, none.
   */
  formsSeen?: JudgeFormsSeen;
  /**
   * The platform's one budget of judge sends in flight that a heat takes a seat in while it sends (the worker's header's `judge
   * heat`; openJudgePoolSeat): its seats' directory (default judgePoolDir, under the blob store) and its size (default
   * JUDGE_POOL_BUDGET). Undefined: a seat only on the environment's broker (as `formsSeen`'s default; an injected broker
   * takes none); null: none, each heat bounded by its width alone, as before the pool.
   */
  pool?: { dir?: string; budget?: number } | null;
  /**
   * The judge planner (server/judging/plan.ts judgePlanner, typed here structurally): which judges a heat is played on,
   * since 2026-11-17 always OpenRouter's one judge (judging never dials superbot-router), and a heat fixed off OpenRouter
   * moved there before its next call (`resume`). Undefined, or `of` answering null (a planner of an older shape): the
   * bundle's one named judge on its own door, which grader/judge-call.ts openJudgeHeat refuses on superbot-router.
   */
  plan?: JudgeWorkerPlanner;
  /**
   * drand's signature of `round` on `chain`, which a panel final's playoff panel is drawn on (the worker's header's `judge heat`;
   * default server/routes/admin/sealed-window.ts fetchDrandRound over its default relays, as ScrapeWorkerDeps.drandRound's).
   * Whatever answers, the signature is verified against the chain's key before the panel is drawn on it.
   */
  drandRound?: (chain: DrandChain, round: number) => Promise<{ signature: string }>;
  /**
   * The release a provisional heat parked after PROVISIONAL_RESUME_FRUITLESS_MAX fruitless plays waits past (the worker's header's
   * `provisional resume`; judgeReleaseOf): default the image's commit (MAKEFUN_COMMIT), else this process's harness_version.
   */
  release?: string;
  /**
   * The least time between two writes of a blind round's progress counts (judgeBlindRound; blind-round-progress.ts
   * openBlindRoundProgress's minGapMs): default BLIND_ROUND_PROGRESS_MIN_GAP_MS (10 s); a test's 0 writes each count.
   */
  roundProgressGapMs?: number;
  /**
   * How a heat's end reads back what a send cut unread billed (judgeCutCostsOf): one generation's record. Default: on
   * the environment's broker, server/openrouter-judge.ts openRouterGenerationRead on MAKEFUN_OPENROUTER_JUDGE_KEY and
   * MAKEFUN_OPENROUTER_URL from one loadConfig() (none with the key unset); with an injected broker, none. Null: none,
   * every cut send left unpriced.
   */
  generations?: JudgeGenerationReader | null;
  /**
   * Whether a judged dev grade begins its provisional heat's anchor round while execution 2 and the gate run (the
   * header's `provisional overlap`). Undefined or true: it does; false: the heat begins once the grade has ended, as
   * before the overlap.
   */
  overlap?: boolean;
  /**
   * How long a provisional heat's router seat may stand at share 0 behind other heats (a live final's or practice
   * heats') before the heat waits no more and is played on its fallback (grader/worker.ts JUDGE_ROUTER_SEAT_WAIT_MS,
   * its default), ms; a test's own is short.
   */
  routerSeatWaitMs?: number;
}

/** A heat's judges as the planner answers them (server/judging/plan.ts JudgeHeatPlan): pins index for index, never recorded. */
export interface JudgeWorkerPlan {
  judges: JudgeOfHeatT[];
  pins: (JudgePin | null)[];
  /**
   * A provisional heat's replay: what a heat that ends on the platform's fault is played once more on (plan.ts: the same
   * OpenRouter judge). Null (the bundle's own judge, an older planner's answer) or a plan holding any judge off OpenRouter
   * is never played: the heat ends on its fault (judging never dials superbot-router, the owner's order of 2026-11-17).
   */
  fallback?: JudgeWorkerPlan | null;
  /** resume's judges re-fixed on other endpoints before any call, a heat that kept no judged call (plan.ts JudgeRefix, its header's `refix`). */
  refixed?: readonly { index: number; model: string; from: { order: readonly string[]; forms: string }; to: { order: readonly string[]; forms: string }; why: string }[];
}

/** The judge planner (server/judging/plan.ts JudgePlanner), structurally. */
export interface JudgeWorkerPlanner {
  /** `panel`: a panel final's drawn members, in drawn order, and its media (plan.ts JudgeHeatAsk.panel); a final's alone. */
  of(ask: { slug: string; stage: 'provisional' | 'final'; judge: ProgramJudgeT['agent']; seed: string; subject?: string; panel?: { members: readonly JudgePanelMemberT[]; media: ProgramJudgeT['media'] } }): Promise<JudgeWorkerPlan | null>;
  /**
   * `slug`: the heat's contest, so one the judge-overflow switch exempts stays off superbot-router (plan.ts
   * JudgeResumeOptions.slug). `unkept`: the heat kept no judged call, so a judge whose endpoints no longer fit is re-fixed
   * under `key`, the heat's draw key (plan.ts JudgeResumeOptions.unkept).
   */
  resume(judges: readonly JudgeOfHeatT[], options?: { slug?: string; unkept?: { key: string } }): Promise<JudgeWorkerPlan>;
  broker(base: MasqJudgeKeyBroker | null): MasqJudgeKeyBroker;
}

/** The phase seed: the first 8 bytes of sha256("agent-fun/seed/v1\0<competition>\0<phase>\0<dataset sha256>"), as a u64 decimal. */
export function phaseSeed(competitionKey: string, phaseKey: string, datasetSha256: string | null): string {
  const h = createHash('sha256').update(`agent-fun/seed/v1\0${competitionKey}\0${phaseKey}\0${datasetSha256 ?? ''}`).digest('hex');
  return BigInt(`0x${h.slice(0, 16)}`).toString();
}

/** The competition key phaseSeed takes: competition.seed_key (pinned when the row was first seeded), else its bundle_sha256, else its slug. */
export function competitionSeedKey(comp: { seedKey: string | null; bundleSha256: string | null; slug: string }): string {
  return comp.seedKey ?? comp.bundleSha256 ?? comp.slug;
}

/**
 * The runtime a snapshot's root entrypoint selects, or why it selects none. A competition accepting exactly one runtime
 * runs that runtime's entrypoint when the root holds it, whatever else sits beside it: the other runtime's file is never
 * run, as the thinking gate and the published thresholds read only that entrypoint (server/entries/policy.ts
 * entrypointsFor). One accepting both refuses a root holding both, as ambiguous. A root holding only a runtime the
 * competition does not accept is refused naming the entrypoint that it would run (the entrant's fix), as well as the
 * runtimes it accepts.
 */
export function entryRuntime(index: SnapshotIndex, accepted: readonly Runtime[]): { runtime: Runtime } | { error: string } {
  const roots = new Set(index.files.filter((f) => f.kind === 'file').map((f) => f.path));
  const found = (Object.entries(ENTRY_SCRIPTS) as [Runtime, string][]).filter(([, script]) => roots.has(script)).map(([r]) => r);
  if (found.length === 0) return { error: `the snapshot has no ${Object.values(ENTRY_SCRIPTS).join(' or ')} at its root` };
  const only = accepted.length === 1 ? accepted[0]! : null;
  if (only !== null && found.includes(only)) return { runtime: only };
  if (found.length > 1) return { error: `the snapshot has both ${found.map((r) => ENTRY_SCRIPTS[r]).join(' and ')} at its root: keep one entrypoint` };
  const runtime = found[0]!;
  if (!accepted.includes(runtime)) {
    const wanted = accepted.map((r) => ENTRY_SCRIPTS[r]).join(' or ');
    return { error: `${ENTRY_SCRIPTS[runtime]} selects ${runtime}, which this competition does not accept (${accepted.join(', ')})${wanted === '' ? '' : `: put ${wanted} at the snapshot's root instead`}` };
  }
  return { runtime };
}

/**
 * The directory a competition's programs are read from: GradeWorkerDeps.competitionDir's, else
 * competitions/<slug>, or for a pack program/v1 harness server/competitions/load.ts programCompetitionDir's
 * (the worker's header's `pack`: the house tests competition's for a sponsored code bounty; likewise its medium's pilot's for a
 * sponsored judged-artifact competition, whose own trees judgedTreesOf finds).
 */
export function competitionDirOf(deps: Pick<GradeWorkerDeps, 'competitionDir'>, slug: string, harness: HarnessT): string {
  return deps.competitionDir?.(slug) ?? programCompetitionDir(slug, harness, COMPETITIONS_DIR);
}

/** A bundle directory (its path in the bundle, '.' the root) under the competition directory `compDir`. */
export function bundleDirOf(compDir: string, rel: string): string {
  return rel === '.' ? compDir : join(compDir, ...rel.split('/'));
}

/** The file a scan names a run's action log by (record.ts SecretHit.file); an output is `output/<path>`. */
export const ACTION_LOG_SCAN_FILE = 'action-log.json';

/** The NAMEs whose forms occur in a byte stream, read chunk by chunk with the last (longest pattern − 1) bytes carried over, so no occurrence is cut. */
async function secretNamesIn(stream: AsyncIterable<Uint8Array>, index: FormIndex): Promise<Set<string>> {
  const { findForms } = await import('./gateway/secret-mask.ts');
  let longest = 0;
  for (const p of index.patterns) longest = Math.max(longest, Buffer.byteLength(p, 'utf8'));
  const names = new Set<string>();
  let carry = Buffer.alloc(0);
  for await (const chunk of stream) {
    const buf = carry.length === 0 ? Buffer.from(chunk) : Buffer.concat([carry, chunk]);
    for (const hit of findForms(buf, index, { limit: 1 })) names.add(hit.name);
    carry = Buffer.from(buf.subarray(Math.max(0, buf.length - Math.max(0, longest - 1))));
  }
  return names;
}

/**
 * Where a run graded as one execution holds a form of the entry secrets it ran with (the worker's header's `entry secrets`), by
 * NAME and file, never the value, and never masked (they are scored byte for byte): its canonical action log
 * (ACTION_LOG_SCAN_FILE: `log.json` when the caller holds it, else blob `log.sha256`) and, on program/v1, every output
 * file the log lists (`output/<path>`), read from the blob store as stored. `prefix` goes before each file (an eras
 * window's key). Hits in file order, then name order; none with no secret or no log.
 */
export async function secretHitsOfRun(
  blobs: Pick<BlobStore, 'get' | 'openRead'>,
  kind: HarnessT['kind'],
  log: { json?: string | null; sha256: string | null },
  env: Readonly<Record<string, string>>,
  prefix = '',
): Promise<SecretHit[]> {
  const held = log.json === undefined || log.json === null ? null : log.json;
  if (Object.keys(env).length === 0 || (held === null && log.sha256 === null)) return [];
  const { secretScanIndex } = await import('./agent.ts');
  const index = secretScanIndex(env);
  if (index.patterns.length === 0) return [];
  let json = held;
  if (json === null) {
    const bytes = await blobs.get(log.sha256!, { verify: true });
    if (bytes === null) throw new Error(`action log ${log.sha256} is missing from the blob store, so its outputs cannot be scanned for the entry's secrets`);
    json = Buffer.from(bytes).toString('utf8');
  }
  const sorted = (names: Iterable<string>) => [...names].sort(compareCodeUnits);
  const { findForms } = await import('./gateway/secret-mask.ts');
  const hits: SecretHit[] = [];
  for (const name of sorted(new Set(findForms(json, index, { limit: 1 }).map((h) => h.name)))) hits.push({ name, file: `${prefix}${ACTION_LOG_SCAN_FILE}` });
  if (kind === 'program/v1') {
    const { ProgramOutputs } = await import('./program.ts');
    const outputs = ProgramOutputs.parse(JSON.parse(json));
    for (const f of outputs.files) {
      for (const name of sorted(await secretNamesIn(await blobs.openRead(f.sha256), index))) hits.push({ name, file: `${prefix}output/${f.path}` });
    }
  }
  return hits;
}

/**
 * A win rate's millionths as the 0..1 fraction they are, at every digit they hold: 868330 is '0.868330', 1000000
 * '1.000000' (six fraction digits, fixed, so an exact 870000 never reads as rounded). Integer arithmetic only. Every
 * printed win rate (the worker's log, grade-local's summary, verify-result's re-derivation) goes through it.
 */
export function winRateFraction(micro: number): string {
  const n = Math.round(micro);
  const abs = Math.abs(n);
  return `${n < 0 ? '-' : ''}${Math.floor(abs / 1_000_000)}.${String(abs % 1_000_000).padStart(6, '0')}`;
}

/** The writes a provisional partial's file has had in this process: each one's temporary file named apart, so two plays of an entry never share one. */
let provisionalPartialWrites = 0;

/** A provisional heat's kept partial file at `path` (judgeProvisionalPartialPath): each write to a temporary file of its own, renamed into place. */
export function provisionalPartialFile(path: string): CodeHeatPartialStore {
  return {
    where: path,
    async read() {
      try {
        return await readFile(path, 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw err;
      }
    },
    async write(text) {
      await mkdir(join(path, '..'), { recursive: true });
      const tmp = `${path}.${process.pid}-${++provisionalPartialWrites}.tmp`;
      await writeFile(tmp, text, 'utf8');
      await rename(tmp, path);
    },
    async remove() {
      try {
        await unlink(path);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    },
  };
}

// ---------------------------------------------------------------- the bar games (the worker's header's `bar games`)

/** The format of what a final's bar heat keeps between its attempts (JudgeBarPartialT; the worker's header's `bar games`). */
export const JUDGE_BAR_PARTIAL_FORMAT = 'agent-fun/judge-bar-partial/v1';

/** The directory a final phase's bar heats keep their settled calls in between attempts, on the data claim every grader mounts: one file a resume key. */
export function judgeBarPartialDir(workRoot: string, phaseId: string): string {
  return join(workRoot, 'judge-bar-partial', phaseId.toLowerCase());
}

const RESUME_KEY_RE = /^[0-9a-f]{64}$/;

/** Where a bar heat under resume key `key` keeps its settled calls on the claim (judgeBarPartialDir): `<work>/judge-bar-partial/<phase>/<key>.json`. */
export function judgeBarPartialPath(workRoot: string, phaseId: string, key: string): string {
  if (!RESUME_KEY_RE.test(key)) throw new RangeError(`a bar heat's resume key is a lowercase sha256, not ${JSON.stringify(key)}`);
  return join(judgeBarPartialDir(workRoot, phaseId), `${key}.json`);
}

/**
 * A bar heat's partial as a `heat-partials` key (off the claim): the namespace's keys are one name at the work root
 * (object-store.ts HEAT_PARTIAL_KEY), so the phase and the resume key are joined in a judge heat partial's name as
 * `<phase>_bar-<key>`, which no entry's provisional partial (`<phase>_<entry uuid>`) and no final's (`<phase>` alone)
 * ever names. RangeError on a phase id or key no such name is made of.
 */
export function judgeBarPartialKey(phaseId: string, key: string): string {
  if (!RESUME_KEY_RE.test(key)) throw new RangeError(`a bar heat's resume key is a lowercase sha256, not ${JSON.stringify(key)}`);
  const name = `judge-heat-partial-${phaseId.toLowerCase()}_bar-${key}.json`;
  const problem = objectKeyProblem(HEAT_PARTIALS_NS, name);
  if (problem !== undefined) throw new RangeError(`the bar partial of phase ${phaseId} has no heat-partials key: ${problem}`);
  return name;
}

/**
 * Where a bar heat under resume key `key` keeps its settled calls (the worker's header's `bar games`): on the data claim (no
 * `objects` handed in, its blobs a BlobStore) the work-root file every grader mounts (judgeBarPartialPath); else the
 * judge state's `heat-partials` object judgeBarPartialKey names (off the claim the tier's, so an attempt on another
 * grader resumes it), each write pushed at once.
 */
export async function judgeBarPartialOf(deps: Pick<GradeWorkerDeps, 'objects' | 'blobs' | 'workRoot' | 'log'>, phaseId: string, key: string): Promise<CodeHeatPartialStore> {
  const root = (deps.blobs as { root?: unknown }).root;
  if (deps.objects === undefined && typeof root === 'string') return provisionalPartialFile(judgeBarPartialPath(deps.workRoot, phaseId, key));
  return heatPartialObjectOf(await judgeStateObjectsOf(deps), judgeBarPartialKey(phaseId, key), { pushMs: 0, ...(deps.log === undefined ? {} : { log: deps.log }) });
}

/**
 * What a bar heat keeps as it goes (judgeBarPartialOf): its resume key, its bar calls settled and taken in plan order
 * (grader/judge-bar.ts JudgeBarCall) and their spares (absent, never empty, when none), its spend, its one fault
 * re-sent, the keys it minted and the key it holds open: a judge heat's partial (JudgeHeatPartial) but for its calls,
 * which a heat's would refuse (their stage is `bar`).
 */
export interface JudgeBarPartialT {
  format: typeof JUDGE_BAR_PARTIAL_FORMAT;
  key: string;
  calls: JudgeBarCallT[];
  spares?: JudgeHeatSpareT[];
  spent_micro_usd: string;
  resent: number;
  keys: number;
  open_key: { id: string; label: string; meter_micro_usd: string } | null;
}

/** JudgeBarPartialT's schema, made once (both modules loaded on first use). */
let judgeBarPartialSchema: Promise<z.ZodType<JudgeBarPartialT>> | undefined;

function judgeBarPartialSchemaOf(): Promise<z.ZodType<JudgeBarPartialT>> {
  return (judgeBarPartialSchema ??= (async () => {
    const [jh, jb] = await Promise.all([import('./judge-heat.ts'), import('./judge-bar.ts')]);
    const s = jh.JudgeHeatPartial.shape;
    return z.strictObject({
      format: z.literal(JUDGE_BAR_PARTIAL_FORMAT),
      key: s.key,
      calls: z.array(jb.JudgeBarCall),
      spares: s.spares,
      spent_micro_usd: s.spent_micro_usd,
      resent: s.resent,
      keys: s.keys,
      open_key: s.open_key,
    }) as unknown as z.ZodType<JudgeBarPartialT>;
  })());
}

/** `partial` with `spares` in place of its own: absent, never empty, when there are none. */
function judgeBarPartialSpares(partial: JudgeBarPartialT, spares: readonly JudgeHeatSpareT[]): JudgeBarPartialT {
  const { spares: _spares, ...rest } = partial;
  return spares.length === 0 ? rest : { ...rest, spares: [...spares] };
}

/**
 * The calls an earlier attempt kept for this bar heat (playJudgeBar), when they are its own (its resume key) and a prefix
 * of its plan, each call and spare holding (grader/judge-bar.ts judgeBarKeptIssue); else none, said under `say`. One
 * that does not read, or another heat's, passes on only its key count and its open key (the next attempt retires it).
 */
async function keptJudgeBar(store: CodeHeatPartialStore, key: string, setup: JudgeBarSetupT, say: (line: string) => void): Promise<JudgeBarPartialT> {
  const fresh: JudgeBarPartialT = { format: JUDGE_BAR_PARTIAL_FORMAT, key, calls: [], spent_micro_usd: '0', resent: 0, keys: 0, open_key: null };
  const text = await store.read();
  if (text === null) return fresh;
  let parsed: JudgeBarPartialT;
  try {
    parsed = (await judgeBarPartialSchemaOf()).parse(JSON.parse(text));
  } catch (err) {
    say(`the bar calls kept do not read (${err instanceof Error ? err.message : String(err)}): the games are judged from their first call`);
    return fresh;
  }
  if (parsed.key !== key) {
    if (parsed.calls.length > 0) say(`the ${parsed.calls.length} bar calls kept are another heat's: the games are judged from their first call`);
    return { ...fresh, keys: parsed.keys, open_key: parsed.open_key };
  }
  const { judgeBarKeptIssue } = await import('./judge-bar.ts');
  const issue = judgeBarKeptIssue(setup, parsed.calls, parsed.spares ?? []);
  if (issue !== null) {
    say(`the ${parsed.calls.length} bar calls kept are dropped (${issue}): the games are judged from their first call`);
    return judgeBarPartialSpares({ ...parsed, calls: [], resent: 0 }, []);
  }
  return parsed;
}

/** The first settled call that is not the bar heat's call at its place (its pair, slot order, round and judge), or one past its last; null when none. */
function judgeBarSendIssue(planned: readonly JudgePlannedCallT[], settled: readonly Pick<JudgeSettledCallT, 'stage' | 'round' | 'a' | 'b' | 'slot_order'>[]): string | null {
  if (settled.length > planned.length) return `call ${planned.length + 1}: the bar heat makes ${planned.length} calls`;
  for (let i = 0; i < settled.length; i++) {
    const c = settled[i]! as Pick<JudgeSettledCallT, 'stage' | 'round' | 'a' | 'b' | 'slot_order'> & { judge?: number };
    const p = planned[i]!;
    if (c.stage !== p.stage || c.round !== p.round || c.a !== p.a || c.b !== p.b || c.slot_order !== p.slot_order || c.judge !== p.judge) return `call ${i + 1} is not the bar heat's call at its place`;
  }
  return null;
}

/** A text a bar heat says (its log lines and its errors) with every sha256 in it masked: the games are sealed until the results are posted. */
export function judgeBarSealed(text: string): string {
  return text.replace(/[0-9a-f]{64}/gi, '(sha256)');
}

/**
 * The bar's sealed directory read and held (the worker's header's `bar games`): harness.judge.bar.dir under the competition's
 * directory (competitionDirOf), its tree digest (load.ts treeSha256Async, which refuses a link) held to the block's
 * bar_sha256 as readJudgeTreeAsync holds the judge directory to judge_sha256, and the bar artifact
 * (contracts/competition.ts judgeBarArtifactPath: the judge artifact's basename in it) read, with its sha256. `refused`
 * when the judge names no bar, the directory does not read or is another one, or its artifact does not read: the
 * bundle's fault, which no retry mends.
 */
export async function readJudgeBarDir(deps: Pick<GradeWorkerDeps, 'competitionDir'>, slug: string, harness: ProgramHarnessT, judge: ProgramJudgeT): Promise<{ sha256: string; bytes: Uint8Array } | { refused: string }> {
  const bar = judge.bar;
  const rel = judgeBarArtifactPath(judge);
  if (bar === undefined || rel === null) return { refused: 'the bundle\'s judge names no bar (harness.judge.bar)' };
  const compDir = competitionDirOf(deps, slug, harness);
  let sha: string;
  try {
    sha = await treeSha256Async(bundleDirOf(compDir, bar.dir));
  } catch (err) {
    return { refused: `the bar directory ${bar.dir} does not read (${err instanceof Error ? err.message : String(err)}): the image holds no bar for this bundle` };
  }
  if (sha !== bar.bar_sha256) return { refused: `the bar directory ${bar.dir} hashes to ${sha}, and the bundle seals ${bar.bar_sha256}: the image holds another bar than the bundle's` };
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await readFile(bundleDirOf(compDir, rel)));
  } catch (err) {
    return { refused: `the bar artifact ${rel} does not read (${err instanceof Error ? err.message : String(err)})` };
  }
  return { sha256: sha256Hex(bytes), bytes };
}

/**
 * A bar heat's judge view (grader/judge-bar.ts JudgeBarSetup.judge_view) when its final was judged on views (`finalView`,
 * the settled final record's judge_view), under that view's policy at the contest's entry budget (`entryTokens`): each
 * subject's view the one the final sent (`finalView.views`), else the one indexed for it at that spec
 * (server/judging/judge-view-index.ts judgeViewsIndexed, given `db`), else made now (judgeViewOf); the bar's made now
 * (judgeViewOf, made once a process), and each one made stored as a blob, held to its sha256. `unmade` when a view
 * cannot be made: the bar's (`bar` true) is the bundle's fault; a subject's (whose view its final made) its own words.
 */
export async function judgeBarViewOf(
  deps: { blobs: Pick<BlobStore, 'put'>; db?: Pick<Db, 'select'> },
  o: { finalView: import('./judge-heat.ts').JudgeHeatJudgeViewT; entryTokens: number; subjects: ReadonlyMap<string, Uint8Array>; bar: { sha256: string; bytes: Uint8Array } },
): Promise<{ view: import('./judge-heat.ts').JudgeHeatJudgeViewT } | { unmade: string; bar: boolean }> {
  const spec: JudgeViewSpec = { entryTokens: o.entryTokens, policy: o.finalView.policy };
  const views: Record<string, string> = {};
  const missing = [...o.subjects.keys()].filter((sha) => o.finalView.views[sha] === undefined);
  for (const sha of o.subjects.keys()) {
    const sent = o.finalView.views[sha];
    if (sent !== undefined) views[sha] = sent;
  }
  if (missing.length > 0 && deps.db !== undefined) {
    const { judgeViewsIndexed } = await import('../server/judging/judge-view-index.ts');
    for (const [sha, view] of await judgeViewsIndexed(deps.db, spec, missing)) views[sha] = view;
  }
  const make = async (sha: string, bytes: Uint8Array): Promise<string | { unmade: string }> => {
    let made: MadeJudgeView;
    try {
      made = await judgeViewOf(sha, bytes, spec);
    } catch (err) {
      if (err instanceof JudgeViewUnmade) return { unmade: err.message };
      throw err;
    }
    await judgeViewKept(deps.blobs, sha, made, spec, undefined);
    return made.sha256;
  };
  for (const sha of missing) {
    if (views[sha] !== undefined) continue;
    const made = await make(sha, o.subjects.get(sha)!);
    if (typeof made !== 'string') return { unmade: made.unmade, bar: false };
    views[sha] = made;
  }
  const bar = await make(o.bar.sha256, o.bar.bytes);
  if (typeof bar !== 'string') return { unmade: bar.unmade, bar: true };
  views[o.bar.sha256] = bar;
  return { view: { policy: o.finalView.policy, views } };
}

/** What a final's bar heat plays (playJudgeBar; the worker's header's `bar games`). */
export interface JudgeBarHeatInput {
  /** The competition: its judge key's label. */
  slug: string;
  /** The final phase: where its judge keys are kept (judgeKeysOf) and its calls (judgeBarPartialOf). */
  phaseId: string;
  /** The bar setup (grader/judge-bar.ts JudgeBarSetup): its judges and panel the final's, verbatim. */
  setup: JudgeBarSetupT;
  /** The settled final heat record (its setup's fields): the judge block its requests are built from (its agent, media and house text) and the share of calls it may leave with no verdict. */
  final: Pick<JudgeHeatSetupT, 'agent' | 'media' | 'house_text' | 'invalid_share_max'>;
  /** The judge prompt file's text (its sha256 the setup's prompt_sha256). */
  prompt: string;
  /** Every subject's and the bar's artifact bytes by sha256. */
  artifacts: ReadonlyMap<string, Uint8Array>;
  /** The key its calls are kept under (grader/judge-bar.ts judgeBarResumeKey of the setup, the bundle and the prompt). */
  resumeKey: string;
  /** The judge key label's phase: 'final' on the graders (default), 'local' for a local run. */
  keyPhase?: 'final' | 'local';
  /** The most calls in flight at once, fixed (off production: 1); absent, the deps' (JudgeWorkerDeps.concurrency), else a final's adaptive width (judgeFinalWidenOf). */
  concurrency?: number;
  signal?: AbortSignal;
}

/** A bar heat's end (playJudgeBar): its record, stored as a blob under its sha256, and how many of its calls an earlier attempt kept. */
export interface JudgeBarHeatEnd {
  record: JudgeBarRecordT;
  sha256: string;
  kept_calls: number;
}

/**
 * Play a final's bar games (the worker's header's `bar games`; grader/judge-bar.ts) and store their record, every call judged as
 * the final's playoff is: on the final's own judges (the setup's), each on the pin the judge planner's resume reads for
 * it now (never another judge: an answer naming any other refuses the attempt, a member never substituted), through a
 * pool heat on OpenRouter (openJudgePoolHeat: a judge on a router model is grader/judge-call.ts's JudgeRouterRefusal, the
 * platform's fault); a judge of the setup off OpenRouter refuses it before anything is minted. Its calls are the bar
 * plan's (judgeBarPlan), sent as a heat's at the final's adaptive width (none in the judge pool: wholly on OpenRouter) or
 * at a fixed `concurrency`, each answer that ended unread sent again by the sender, each other send kept as a spare, one
 * faulted call sent once again.
 *
 * Each call is kept as it settles in the partial under `resumeKey` (judgeBarPartialOf), so an attempt that ends on the
 * platform's fault (a call that faulted again, one OpenRouter answered finally, an abort) is tried again from them, and a
 * heat whose every call is kept sends nothing and opens no key. More calls with no verdict than the final's
 * invalid_share_max allows fails the attempt (a plain Error: the queue tries again, and its last death is paged): the
 * platform's fault, never a verdict. Its calls are kept, and the next attempt, finding them over the share, takes those
 * before the first with no verdict, takes each later one with a verdict up in its place unsent, and asks again only the
 * calls with none (the worker's header's `invalid share`). The setup, the prompt, an artifact or a judge view that does
 * not hold is a PermanentJobError: no retry mends it. The key is retired whatever happens. The record is stored before it
 * is returned. Every log line and error carries counts only, every sha256 masked (judgeBarSealed).
 */
export async function playJudgeBar(deps: Pick<GradeWorkerDeps, 'blobs' | 'objects' | 'workRoot' | 'judge' | 'log' | 'now'>, j: JudgeBarHeatInput): Promise<JudgeBarHeatEnd> {
  const kept: { store: CodeHeatPartialStore | null } = { store: null };
  try {
    return await playJudgeBarKept(deps, j, kept);
  } finally {
    await kept.store?.flush?.().catch((err: unknown) => (deps.log ?? ((line: string) => console.log(line)))(judgeBarSealed(`[judge-bar] the bar calls held for ${kept.store?.where} could not be pushed (${err instanceof Error ? err.message : String(err)}): the next attempt asks them again`)));
  }
}

/** playJudgeBar, its partial handed out in `kept` once opened. */
async function playJudgeBarKept(deps: Pick<GradeWorkerDeps, 'blobs' | 'objects' | 'workRoot' | 'judge' | 'log' | 'now'>, j: JudgeBarHeatInput, kept: { store: CodeHeatPartialStore | null }): Promise<JudgeBarHeatEnd> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const now = deps.now ?? (() => new Date());
  const what = `the bar games of ${j.slug}'s final phase ${j.phaseId}`;
  const say = (line: string): void => log(judgeBarSealed(`[judge-bar] ${j.slug} final phase ${j.phaseId}: ${line}`));
  const refuse = (why: string): PermanentJobError => new PermanentJobError(judgeBarSealed(`${what}: ${why}`));
  const fail = (why: string): Error => new Error(judgeBarSealed(`${what}: ${why}`));
  const jh = await import('./judge-heat.ts');
  const jb = await import('./judge-bar.ts');
  let setup: JudgeBarSetupT;
  let barPlan: JudgeBarPlannedCallT[];
  try {
    barPlan = jb.judgeBarPlan(j.setup);
    setup = jb.JudgeBarSetup.parse(j.setup);
  } catch (err) {
    if (err instanceof jh.JudgeHeatError) throw refuse(err.message);
    throw err;
  }
  if (sha256Hex(j.prompt) !== setup.prompt_sha256) throw refuse("the judge prompt read is not the one its setup names (prompt_sha256)");
  // Judged as its final was, on OpenRouter alone: judging never dials superbot-router or masq.
  const offRouter = setup.judges.filter((x) => x.door !== 'openrouter');
  if (offRouter.length > 0) throw refuse(`its final's judges ${offRouter.map((x) => `${x.model} on ${x.door}`).join(', ')} are off OpenRouter, and the bar is judged like its final on OpenRouter alone (judging never dials superbot-router or masq)`);
  // Every artifact its calls carry, by its bytes, one the judge reads.
  const bytesOf = new Map<string, number>([...setup.subjects.map((s) => [s.artifact_sha256, s.artifact_bytes] as const), [setup.bar.artifact_sha256, setup.bar.artifact_bytes]]);
  let list: import('./judge-call.ts').JudgeArtifact[] = [];
  for (const [sha256, size] of bytesOf) {
    const whose = sha256 === setup.bar.artifact_sha256 ? "the bar's artifact" : "a subject's artifact";
    const bytes = j.artifacts.get(sha256);
    if (bytes === undefined) throw refuse(`${whose} was not handed in`);
    if (sha256Hex(bytes) !== sha256 || bytes.byteLength !== size) throw refuse(`${whose} bytes are not the ones its setup names`);
    const refused = await judgeArtifactRefusal(j.final.media, { sha256, bytes });
    if (refused !== null) throw refuse(`the judge cannot read ${whose} (${refused})`);
    list.push({ sha256, bytes });
  }
  const { JUDGE_CALL_ATTEMPTS, JudgeArtifactRefused, JudgeCallFault, judgeArtifactsViewed } = await import('./judge-call.ts');
  // A dossier final judged on views: each artifact sent as the view its setup names, read back and held to its name.
  if (setup.judge_view !== undefined) {
    try {
      list = await judgeArtifactsViewed(list, setup.judge_view.views, (sha256) => deps.blobs.get(sha256));
    } catch (err) {
      if (err instanceof JudgeArtifactRefused) throw refuse(`a judge view does not read: ${err.message}`);
      throw err;
    }
  }
  const planner = deps.judge?.plan;
  if (planner === undefined) throw fail("this process has no judge planner to dial its final's judges on OpenRouter: the job tries again");
  const max = j.final.invalid_share_max;
  const invalidOver = (invalid: number): boolean => jh.judgeHeatInvalidShareOver(invalid, barPlan.length, max);
  // The calls an earlier attempt kept, never asked again.
  const store = await judgeBarPartialOf(deps, j.phaseId, j.resumeKey);
  kept.store = store;
  let p = await keptJudgeBar(store, j.resumeKey, setup, say);
  // Calls kept over the final's invalid share (an attempt failed on it, keeping them: the worker's header's `invalid share`): those
  // before the first with no verdict are taken as kept, each later one with a verdict is taken up in its place unsent
  // (`earlier`), and only the calls with none are asked again. Until the attempt's calls reach past them, every partial it
  // writes keeps the rest of those kept calls behind its own (withRest), so one cut short loses none of them; a partial
  // dropped drops them too.
  const rest: { calls: JudgeBarCallT[]; spares: JudgeHeatSpareT[] } = { calls: [], spares: [] };
  const setAside = new Map<number, JudgeHeatAheadT>();
  const invalidKept = p.calls.filter((c) => c.verdict === null).length;
  if (invalidOver(invalidKept)) {
    // The sender's stand-in stage on every call (as heatCalls below), so each set-aside call is planned as the sender plans it.
    const kept = judgeHeatShareKept(
      p.calls.map((c) => ({ ...c, stage: 'playoff' }) as unknown as JudgeHeatCallT),
      p.spares ?? [],
    );
    rest.calls = p.calls;
    rest.spares = p.spares ?? [];
    for (const x of kept.ahead) setAside.set(x.index, x);
    say(`the ${p.calls.length} bar calls kept are over its final's invalid_share_max ${max} (${invalidKept} with no verdict): the ${kept.calls.length} before the first with none are taken as kept, the ${kept.ahead.length} with a verdict after it taken up in their places, and only the calls with none asked again`);
    p = judgeBarPartialSpares({ ...p, calls: p.calls.slice(0, kept.calls.length) }, kept.spares);
  }
  const withRest = (next: JudgeBarPartialT): JudgeBarPartialT => {
    const n = next.calls.length;
    if (n >= rest.calls.length) return next;
    return judgeBarPartialSpares({ ...next, calls: [...next.calls, ...rest.calls.slice(n)] }, [...(next.spares ?? []), ...rest.spares.filter((s) => s.call >= n)]);
  };
  const save = async (next: JudgeBarPartialT): Promise<void> => {
    p = next;
    await store.write(canonicalJson(withRest(next)));
  };
  const dropped = (): JudgeBarPartialT => {
    rest.calls = [];
    rest.spares = [];
    return judgeBarPartialSpares({ ...p, calls: [], resent: 0 }, []);
  };
  const calls: JudgeBarCallT[] = [...p.calls];
  const keptCalls = calls.length;
  // The set-aside calls taken up unsent so far, and the place of each taken up and not yet kept.
  let tookUp = 0;
  const fromEarlier = new Set<number>();
  const owed = barPlan.length - calls.length;
  if (owed > 0 || p.open_key !== null) {
    // Its judges on their pins, read now: the final's, never another (judge-panel.mdc: a member is never substituted).
    let plan: JudgeWorkerPlan | null = null;
    if (owed > 0) {
      plan = await planner.resume(setup.judges, { slug: j.slug });
      if (canonicalJson(plan.judges) !== canonicalJson(setup.judges) || plan.pins.length !== plan.judges.length) {
        throw fail(`the judge planner answered other judges (${plan.judges.map((x) => `${x.model} on ${x.door}`).join(', ')}) than its final's (${setup.judges.map((x) => x.model).join(', ')}): a bar is judged by its final's judges alone, never substituted, so nothing is sent and the job tries again`);
      }
    }
    // The planner's broker over the house's (plan.ts broker): every key minted and retired through it, OpenRouter's here.
    let base: MasqJudgeKeyBroker | null;
    try {
      base = await judgeBrokerOf(deps);
    } catch {
      base = null;
    }
    const broker = planner.broker(base);
    const { retireTrialKey } = await import('./gateway/masq.ts');
    const phaseKeys = await judgeKeysOf(deps, j.phaseId);
    // A key an earlier attempt left open (it stopped mid-heat): retired first, against what it metered.
    if (p.open_key !== null) {
      const open = p.open_key;
      const retired = await retireTrialKey(broker, open.id, BigInt(open.meter_micro_usd));
      say(`retired key ${open.label}, which an earlier attempt left open${retired.flags.length === 0 ? '' : ` (${retired.flags.join('; ')})`}`);
      const k = (await readJudgeKeys(phaseKeys, now())).find((x) => x.key_id === open.id);
      if (k !== undefined) await writeJudgeKey(phaseKeys, retiredJudgeKey(k, BigInt(open.meter_micro_usd), retired));
      await save({ ...p, open_key: null });
    }
    if (owed > 0) {
      const mine = await claimJudgeKey(
        phaseKeys,
        { format: JUDGE_KEY_FORMAT, phase_id: j.phaseId.toLowerCase(), stage: 'final', at: now().toISOString(), key_id: null, label: null, reserved_micro_usd: '0', meter_micro_usd: '0', masq_micro_usd: null, open: true },
        p.keys + 1,
      );
      // The calls still to come, and room for the one a fault sends again while the heat has not spent it.
      const callsCap = owed + (p.resent === 0 ? 1 : 0);
      let opening: import('./judge-call.ts').JudgeHeatOpening;
      try {
        const seen = judgeFormsSeenOf(deps);
        opening = await (await import('../server/judging/pool-heat.ts')).openJudgePoolHeat(
          {
            broker,
            key: { slug: j.slug, phase: j.keyPhase ?? 'final', attempt: mine.attempt },
            prompt: j.prompt,
            media: j.final.media,
            house: j.final.house_text,
            artifacts: list,
            calls: callsCap,
            blobs: deps.blobs,
            ...(deps.judge?.fetch === undefined ? {} : { fetch: deps.judge.fetch }),
            ...(deps.judge?.timeoutMs === undefined ? {} : { timeoutMs: deps.judge.timeoutMs }),
            now: () => now().getTime(),
            ...(j.signal === undefined ? {} : { signal: j.signal }),
            ...(seen === undefined ? {} : { formsSeen: seen }),
          },
          plan!,
        );
      } catch (err) {
        await dropJudgeKey(phaseKeys, mine);
        if (j.signal?.aborted === true) throw err;
        if (err instanceof JudgeArtifactRefused) throw refuse(`the judge refuses an artifact its calls carry: ${err.message}`);
        // A JudgeRouterRefusal, a JudgeCallFault, a broker's or a planner's fault: the platform's, which the queue retries.
        throw err;
      }
      if (opening.held !== null) {
        if (opening.retired === null) await dropJudgeKey(phaseKeys, mine);
        else await writeJudgeKey(phaseKeys, retiredJudgeKey({ ...mine, key_id: opening.retired.id }, 0n, opening.retired));
        if (opening.retired !== null) await save({ ...p, keys: mine.attempt });
        throw fail(`its heat is held at its opening (${opening.held.why}): the job tries again`);
      }
      const heat = opening.heat;
      const minted = await writeJudgeKey(phaseKeys, { ...mine, key_id: heat.key.id, label: heat.key.label });
      const spentBase = BigInt(p.spent_micro_usd);
      const spentNow = (): string => String(spentBase + heat.meterMicroUsd());
      const openKey = (): JudgeBarPartialT['open_key'] => ({ id: heat.key.id, label: heat.key.label, meter_micro_usd: String(heat.meterMicroUsd()) });
      await save({ ...p, keys: mine.attempt, open_key: openKey() });
      say(`judging ${barPlan.length / 2} seat games in ${barPlan.length} calls on ${setup.judges.length} judges, ${keptCalls} kept from an earlier attempt${setAside.size === 0 ? '' : ` and ${setAside.size} set aside to take up`}, on key ${heat.key.label}`);
      // The bar plan as the sender plans a heat's calls: a heat stage stands in for the bar's (the sender compares the
      // stage, never reads it), which each kept call gets back (judgeBarCallOf).
      const planned: JudgePlannedCallT[] = barPlan.map((b) => ({ stage: 'playoff', round: b.round, a: b.a, b: b.b, slot_order: b.slot_order, judge: b.judge }));
      const heatCalls: JudgeHeatCallT[] = calls.map((c) => ({ ...c, stage: 'playoff' }) as unknown as JudgeHeatCallT);
      const roleSetup = { format: setup.final_heat.format, ...(setup.panel === undefined ? {} : { panel: setup.panel }) };
      const fault = (s: JudgeSentT): boolean => !s.ok && s.err instanceof JudgeCallFault;
      const finalFault = (s: JudgeSentT): boolean => !s.ok && s.err instanceof JudgeCallFault && s.err.final;
      const stopped: { failed: string | null; keep: boolean; share: boolean } = { failed: null, keep: true, share: false };
      let spares: JudgeHeatSpareT[] = [...(p.spares ?? [])];
      // Its width: a caller's fixed one (off production one call in flight), else the final's adaptive width from 64.
      const fixed = j.concurrency ?? deps.judge?.concurrency;
      const widen = judgeFinalWidenOf({ offHouse: true, concurrency: fixed });
      try {
        await sendJudgeHeatCalls({
          heat,
          setup: { format: setup.final_heat.format, agent: j.final.agent, judges: setup.judges },
          calls: heatCalls,
          concurrency: fixed ?? JUDGE_HEAT_CONCURRENCY,
          widen,
          ...(j.signal === undefined ? {} : { signal: j.signal }),
          // A pool heat takes no backup: each call sent once, again only after an answer never read or a fault.
          backup: null,
          ...(deps.judge?.clock === undefined ? {} : { clock: deps.judge.clock }),
          // The heat's calls, all known at once (one batch): its plan never moves with its results.
          schedule: (_setup, settled) => ({ planned: [...planned], complete: true, finalists: null, issue: judgeBarSendIssue(planned, settled) }),
          callsTotal: planned.length,
          reserveRequests: () => (p.resent === 0 ? JUDGE_CALL_ATTEMPTS : 0),
          // Counted as the final's playoff calls are: a panel seat's, the shadow's, or the one judge's.
          role: (q) => judgeFinalCallRoleOf(roleSetup, q),
          log: say,
          // A call an earlier attempt kept past its first with no verdict (the worker's header's `invalid share`): taken up in its
          // place unsent while it is the bar's call there.
          ...(setAside.size === 0
            ? {}
            : {
                earlier: (i: number, q: JudgePlannedCallT): { sent: JudgeSentT; spares: JudgeHeatSpareT[] } | null => {
                  const x = setAside.get(i);
                  if (x === undefined) return null;
                  setAside.delete(i);
                  const e = x.planned;
                  if (e.stage !== q.stage || e.round !== q.round || e.a !== q.a || e.b !== q.b || e.slot_order !== q.slot_order || e.judge !== q.judge) return null;
                  fromEarlier.add(i);
                  return { sent: { ok: true, answer: x.answer }, spares: [...x.spares] };
                },
              }),
          doomed: (ahead) =>
            ahead.some((s) => !s.ok && !fault(s)) ||
            ahead.some(finalFault) ||
            p.resent + ahead.filter(fault).length > 1 ||
            invalidOver(calls.filter((c) => c.verdict === null).length + ahead.filter((s) => s.ok && s.answer.verdict === null).length),
          take: async (_next, sent, callSpares) => {
            const at = calls.length;
            if (!sent.ok) {
              const err = sent.err;
              if (!(err instanceof JudgeCallFault)) throw err;
              if (j.signal?.aborted === true) throw j.signal.reason instanceof Error ? j.signal.reason : err;
              // Ended unsent by the sender's own re-send gate: nothing faulted, so the one re-send is not spent on it.
              if (err.gated) {
                stopped.failed = `call ${at + 1} of ${planned.length} was not sent again (${err.message}), so this attempt stops with its calls kept`;
                return 'stop';
              }
              if (err.final) {
                stopped.failed = `call ${at + 1} of ${planned.length} faulted (${err.message}): ${judgeFaultUpstreamWords(err)} answered it finally, so it is not sent again in this attempt`;
                return 'stop';
              }
              if (p.resent === 0) {
                say(`call ${at + 1} of ${planned.length} faulted (${err.message}): it is sent again, the heat's one`);
                await save({ ...p, resent: 1, spent_micro_usd: spentNow(), open_key: openKey() });
                return 'again';
              }
              stopped.failed = `call ${at + 1} of ${planned.length} faulted (${err.message}) after the heat had sent one faulted call again`;
              return 'stop';
            }
            let call: JudgeBarCallT;
            try {
              call = jb.judgeBarCallOf(barPlan[at]!, sent.answer);
            } catch (err) {
              if (!(err instanceof jh.JudgeHeatError)) throw err;
              // One an earlier attempt kept that does not hold as a call here: sent now, as if never kept.
              if (fromEarlier.delete(at)) {
                say(`call ${at + 1}, kept by an earlier attempt, does not hold as the bar's call (${err.message}): it is sent`);
                return 'again';
              }
              stopped.failed = err.message;
              stopped.keep = false;
              return 'stop';
            }
            if (fromEarlier.delete(at)) tookUp++;
            calls.push(call);
            heatCalls.push({ ...call, stage: 'playoff' } as unknown as JudgeHeatCallT);
            spares = [...spares, ...callSpares];
            // The call and its spares in one save: a partial's spares name only the calls it keeps.
            await save(judgeBarPartialSpares({ ...p, calls: [...calls], spent_micro_usd: spentNow(), open_key: openKey() }, spares));
            const invalid = calls.filter((c) => c.verdict === null).length;
            if (invalidOver(invalid)) {
              // Its calls kept all the same: the next attempt asks again only the calls with no verdict (the worker's header's `invalid share`).
              stopped.failed = `${invalid} of its ${planned.length} calls came back with no verdict, over its final's invalid_share_max ${max}: the platform's fault, never a verdict`;
              stopped.share = true;
              return 'stop';
            }
            return 'kept';
          },
        });
      } finally {
        // Its key retired whatever came of the heat, once every call in flight settled: what it spent kept in its key's
        // file and on the partial, the key left on the partial only when it did not retire.
        const retired = await heat.retire().catch((err: unknown) => {
          say(`its judge key ${heat.key.label} could not be retired (${err instanceof Error ? err.message : String(err)}): the next attempt retires it`);
          return null;
        });
        await writeJudgeKey(phaseKeys, retired === null ? { ...minted, meter_micro_usd: String(heat.meterMicroUsd()) } : retiredJudgeKey(minted, heat.meterMicroUsd(), retired));
        await save({ ...p, spent_micro_usd: spentNow(), open_key: retired === null ? openKey() : null });
      }
      if (stopped.failed !== null) {
        // The calls kept for the retry (its re-send its own again), unless one does not hold as a call.
        await save(stopped.keep ? { ...p, resent: 0 } : dropped());
        say(`nothing recorded: ${stopped.failed}`);
        throw fail(`${stopped.failed}; the job tries again${!stopped.keep ? ', its calls dropped' : stopped.share ? `, its ${calls.length} calls kept and only those with no verdict asked again` : ` from the ${calls.length} calls kept`}`);
      }
    }
  }
  let record: JudgeBarRecordT;
  try {
    record = jb.judgeBarRecordOf(setup, calls, p.spares ?? []);
  } catch (err) {
    if (!(err instanceof jh.JudgeHeatError)) throw err;
    await save(dropped());
    throw fail(`its record does not hold (${err.message}): its calls are dropped, and the job plays the games again`);
  }
  const digest = jb.judgeBarRecordDigest(record);
  const put = await deps.blobs.put(digest.json);
  if (put.sha256 !== digest.sha256) throw fail(`its record stored as ${put.sha256}, not ${digest.sha256}`);
  say(`recorded ${record.games.length} seat games in ${record.calls.length} calls (${keptCalls + tookUp} kept from an earlier attempt, ${record.invalid_calls} with no verdict, ${record.totals.micro_usd} µUSD)`);
  return { record, sha256: digest.sha256, kept_calls: keptCalls + tookUp };
}

/** The environment's masq broker for a judge heat's keys (JudgeWorkerDeps.broker's default), once made; undefined until then. */
let environmentJudgeBroker: MasqJudgeKeyBroker | null | undefined;

/**
 * The broker a judge heat mints its keys at (JudgeWorkerDeps.broker, else the environment's, made once); null: none. The
 * environment's is server/superbot-router.ts judgeKeyBroker over masq's (masqBrokerFromConfig) and, with
 * MAKEFUN_SUPERBOT_ROUTER_URL and _KEY set, the router's (routerJudgeBroker), from one loadConfig().
 */
export async function judgeBrokerOf(deps: Pick<GradeWorkerDeps, 'judge'>): Promise<MasqJudgeKeyBroker | null> {
  if (deps.judge?.broker !== undefined) return deps.judge.broker;
  if (environmentJudgeBroker === undefined) {
    const { masqBrokerFromConfig } = await import('./gateway/masq.ts');
    const { judgeKeyBroker, routerJudgeBroker, routerRouteFromConfig } = await import('../server/superbot-router.ts');
    const config = loadConfig();
    const route = routerRouteFromConfig(config);
    environmentJudgeBroker = judgeKeyBroker(masqBrokerFromConfig(config), route === null ? null : routerJudgeBroker(route));
  }
  return environmentJudgeBroker;
}

/** How long a model seen answering a forced form is taken to answer one still (environmentFormsSeen). */
const JUDGE_FORMS_SEEN_MS = 6 * 3_600_000;

/**
 * The models this process saw answer a forced form (`answer` or `tool`, HTTP 200) on the environment's broker, each
 * with when it last did: JudgeWorkerDeps.formsSeen's default beside environmentJudgeBroker, true for 6 h after a note.
 */
const environmentFormsSeen: JudgeFormsSeen = (() => {
  const seen = new Map<string, number>();
  return {
    has: (model) => {
      const at = seen.get(model);
      return at !== undefined && Date.now() - at < JUDGE_FORMS_SEEN_MS;
    },
    note: (model) => {
      seen.set(model, Date.now());
    },
  };
})();

/** The forms memo a heat reads (JudgeWorkerDeps.formsSeen, else the process's own only on the environment's broker). */
export function judgeFormsSeenOf(deps: Pick<GradeWorkerDeps, 'judge'>): JudgeFormsSeen | undefined {
  if (deps.judge?.formsSeen !== undefined) return deps.judge.formsSeen;
  return deps.judge?.broker === undefined ? environmentFormsSeen : undefined;
}

// ---------------------------------------------------------------- the judge state (the worker's header's `judge state`)

/** The namespaces the judge state goes through (server/blob-tier/object-store.ts THE NAMESPACE MAP). */
const JUDGE_KEYS_NS: ObjectNamespace = 'judge-keys';

export const JUDGE_POOL_NS: ObjectNamespace = 'judge-pool';

export const HEAT_PARTIALS_NS: ObjectNamespace = 'heat-partials';

const JUDGE_LIVE_NS: ObjectNamespace = 'judge-live';

/** The judge state's namespaces whose puts skip the fsync, as the files a grader rewrote each second always did. */
const JUDGE_STATE_FAST: ReadonlySet<ObjectNamespace> = new Set([JUDGE_POOL_NS, JUDGE_LIVE_NS]);

/**
 * The judge state over a grader's own directories (the worker's header's `judge state`), as the data claim holds them: the blob
 * store's `judge-keys`, `judge-pool` and `judge-live` under `blobRoot`, and the heats' partial files right in
 * `workRoot` (`heat-partials`), every other namespace unconfigured; either root absent leaves its namespaces so.
 * Two LocalObjectStores over the same roots: the keys and the partials durable, the pool and the live document not
 * (JUDGE_STATE_FAST). `pathOf` names a key's file, so a log names it as before.
 */
class JudgeStateLocalObjects implements ObjectStore {
  private readonly durable: LocalObjectStore;
  private readonly fast: LocalObjectStore;

  constructor(roots: { blobRoot?: string; workRoot?: string }) {
    const map = Object.fromEntries(OBJECT_NAMESPACES.map((ns) => [ns, ''])) as Record<ObjectNamespace, string>;
    if (roots.blobRoot !== undefined) {
      map[JUDGE_KEYS_NS] = join(roots.blobRoot, 'judge-keys');
      map[JUDGE_POOL_NS] = join(roots.blobRoot, 'judge-pool');
      map[JUDGE_LIVE_NS] = join(roots.blobRoot, 'judge-live');
      // The blob store's own directory, for a heat record's sends sidecar beside it (judgeHeatSendsKey) alone.
      map.blobs = roots.blobRoot;
    }
    if (roots.workRoot !== undefined) map[HEAT_PARTIALS_NS] = roots.workRoot;
    this.durable = new LocalObjectStore(map);
    this.fast = new LocalObjectStore(map, { durable: false });
  }

  private of(ns: ObjectNamespace): LocalObjectStore {
    return JUDGE_STATE_FAST.has(ns) ? this.fast : this.durable;
  }

  pathOf(ns: ObjectNamespace, key: string): string | undefined {
    return this.durable.pathOf(ns, key);
  }

  put(...a: Parameters<ObjectStore['put']>): ReturnType<ObjectStore['put']> {
    return this.of(a[0]).put(...a);
  }

  get(...a: Parameters<ObjectStore['get']>): ReturnType<ObjectStore['get']> {
    return this.of(a[0]).get(...a);
  }

  head(...a: Parameters<ObjectStore['head']>): ReturnType<ObjectStore['head']> {
    return this.of(a[0]).head(...a);
  }

  delete(...a: Parameters<ObjectStore['delete']>): ReturnType<ObjectStore['delete']> {
    return this.of(a[0]).delete(...a);
  }

  list(...a: Parameters<ObjectStore['list']>): ReturnType<ObjectStore['list']> {
    return this.of(a[0]).list(...a);
  }

  move(...a: Parameters<ObjectStore['move']>): ReturnType<ObjectStore['move']> {
    return this.of(a[0]).move(...a);
  }

  touchIf(...a: Parameters<ObjectStore['touchIf']>): ReturnType<ObjectStore['touchIf']> {
    return this.of(a[0]).touchIf(...a);
  }

  moveIf(...a: Parameters<ObjectStore['moveIf']>): ReturnType<ObjectStore['moveIf']> {
    return this.of(a[0]).moveIf(...a);
  }
}

const judgeStateLocals = new Map<string, JudgeStateLocalObjects>();

/** The judge state over `roots` (JudgeStateLocalObjects), one per pair of roots in the process (its list walks and its pool reader shared). */
export function judgeStateLocalObjects(roots: { blobRoot?: string; workRoot?: string }): ObjectStore {
  const id = `${roots.blobRoot ?? ''}\n${roots.workRoot ?? ''}`;
  let store = judgeStateLocals.get(id);
  if (store === undefined) {
    store = new JudgeStateLocalObjects(roots);
    judgeStateLocals.set(id, store);
  }
  return store;
}

/**
 * The environment's judge-state store (judgeStateObjectsOf off the claim) as last made: objectStoreFor of one
 * loadConfig() of the environment then, and the variables it was made of (judgeObjectsEnvKey). Undefined until first
 * asked.
 */
let environmentJudgeObjects: { env: string; store: ObjectStore } | undefined;

/**
 * The variables objectStoreFor's configuration comes from (server/blob-tier/http-object-store.ts ObjectStoreConfig:
 * blobUrl, blobToken, blobGradingToken, and objectRoots' blobDir, kitDir, webAssetsDir and sealedDir), each parsed by
 * server/config.ts loadConfig from that variable alone (its default a constant, a relative path resolved against the
 * fixed project root): no other variable changes which store objectStoreFor answers.
 */
const JUDGE_OBJECTS_ENV = [
  'MAKEFUN_BLOB_URL',
  'MAKEFUN_BLOB_TOKEN',
  'MAKEFUN_BLOB_GRADING_TOKEN',
  'BLOB_DIR',
  'MAKEFUN_KIT_DIR',
  'MAKEFUN_WEB_ASSETS_DIR',
  'MAKEFUN_SEALED_DIR',
] as const;

/**
 * The environment as objectStoreFor's configuration reads it: each of JUDGE_OBJECTS_ENV's values in order (unset
 * apart from empty), so a change to one of them (set, changed or removed) reads as another configuration, and a change
 * to any other variable as the same. A few string reads per access. Holds the tier's bearers: kept in memory only,
 * never logged.
 */
function judgeObjectsEnvKey(): string {
  return JSON.stringify(JUDGE_OBJECTS_ENV.map((name) => process.env[name] ?? null));
}

/**
 * The process's ObjectStore off the claim: server/blob-tier/http-object-store.ts objectStoreFor of loadConfig(), made
 * once per configuration of the store (judgeObjectsEnvKey). loadConfig() parses every variable and checks the sealed
 * directory against the served ones (server/config.ts sealedDirIssue, lstat-ing BLOB_DIR, MAKEFUN_KIT_DIR,
 * MAKEFUN_GIT_DIR and their ancestors: on a grader off the claim, paths it never mounts), so each key, seat, partial or
 * live access takes the store made under the same configuration, as objectStoreFor would answer it again (one store
 * per configuration, never dropped). One of its variables set or changed since (a test pointing MAKEFUN_BLOB_URL at its
 * tier) is parsed afresh; a change to any other variable parses nothing (the store it would make is the same one); a
 * parse that throws is not kept, so the next access parses again, as before.
 */
async function environmentJudgeObjectsOf(): Promise<ObjectStore> {
  const env = judgeObjectsEnvKey();
  if (environmentJudgeObjects?.env === env) return environmentJudgeObjects.store;
  const { objectStoreFor } = await import('../server/blob-tier/http-object-store.ts');
  const store = objectStoreFor(loadConfig());
  environmentJudgeObjects = { env, store };
  return store;
}

/**
 * The process's ObjectStore the judge state goes through (the worker's header's `judge state`): the deps' own (`objects`); else,
 * on a grader whose blobs are a BlobStore (the data claim, `makefun grade-local`), the claim's own directories
 * (judgeStateLocalObjects of its blob root and work root); else (a grader off the claim, its blobs the makefun-blobs
 * tier's: MAKEFUN_BLOB_URL) the process's (environmentJudgeObjectsOf: objectStoreFor of loadConfig(), parsed once per store
 * configuration, never again at each access).
 */
export async function judgeStateObjectsOf(deps: Pick<GradeWorkerDeps, 'objects' | 'blobs' | 'workRoot'>): Promise<ObjectStore> {
  if (deps.objects !== undefined) return deps.objects;
  const root = (deps.blobs as { root?: unknown }).root;
  if (typeof root === 'string') return judgeStateLocalObjects({ blobRoot: root, workRoot: deps.workRoot });
  return environmentJudgeObjectsOf();
}

/** Where `key` of `ns` is, as a log names it: its file over the claim's directories, else the tier's namespace and key. */
export function judgeStateWhere(objects: ObjectStore, ns: ObjectNamespace, key: string): string {
  const path = (objects as { pathOf?: (n: ObjectNamespace, k: string) => string | undefined }).pathOf?.(ns, key);
  return path ?? `${ns}/${key} (the blob tier)`;
}

/** An object's bytes as text (UTF-8), or null when no object holds the key. */
async function objectText(objects: ObjectStore, ns: ObjectNamespace, key: string): Promise<string | null> {
  const got = await objects.get(ns, key);
  return got === undefined ? null : new Response(got.stream).text();
}

/** Every object under `prefix` of `ns`, page by page. */
export async function listAllObjects(objects: ObjectStore, ns: ObjectNamespace, prefix: string): Promise<ObjectEntry[]> {
  const out: ObjectEntry[] = [];
  let after: string | undefined;
  do {
    const page = await objects.list(ns, prefix, after === undefined ? {} : { after });
    out.push(...page.entries);
    after = page.next;
  } while (after !== undefined);
  return out;
}

/**
 * A phase's partial kept in the `heat-partials` objects under `name` (one of codeHeatPartialPath's, judgeHeatPartialPath's,
 * judgeHeatScreenPath's or judgeContenderPartialPath's file names: the same name on the claim's work root), held and
 * pushed every `pushMs` at most (code-heat.ts codeHeatPartialObject; 0: each write pushed at once).
 */
export async function heatPartialObjectOf(objects: ObjectStore, name: string, o: { pushMs?: number; log?: (line: string) => void } = {}): Promise<CodeHeatPartialStore> {
  const { codeHeatPartialObject } = await import('./code-heat.ts');
  return codeHeatPartialObject(objects, HEAT_PARTIALS_NS, name, { where: judgeStateWhere(objects, HEAT_PARTIALS_NS, name), ...o });
}

/** A kept judge key's format (JudgeKeyFile). */
export const JUDGE_KEY_FORMAT = 'makefun/judge-key/v1';

/**
 * One judge key a phase's heats minted, or the attempt about to mint it (the worker's header's `judge keys`): a file of its own
 * under the blob store (judgeKeysDir, `<attempt>.json`), so what it spent is known on whichever host runs the next heat,
 * and the attempt number its label carries (grader/gateway/masq.ts judgeKeyLabel) is no other heat's.
 */
const JudgeKeyFile = z.strictObject({
  format: z.literal(JUDGE_KEY_FORMAT),
  phase_id: z.string().min(1),
  stage: z.enum(['final', 'provisional']),
  attempt: z.int().min(1),
  /** When the attempt was claimed (a claim that never minted expires by it: JUDGE_KEY_CLAIM_EXPIRE_MS). */
  at: IsoDateTime,
  /** The key as minted; null before the mint. */
  key_id: z.string().min(1).nullable(),
  label: z.string().min(1).nullable(),
  /** 0 on every key written now; a provisional key an earlier release wrote may hold its heat's worst case, which nothing reads. */
  reserved_micro_usd: U64,
  /** The heat's meter when the key was last written, and masq's spend on it once retired (null before). */
  meter_micro_usd: U64,
  masq_micro_usd: U64.nullable(),
  /** Whether the key may still spend: not yet retired. */
  open: z.boolean(),
});

export type JudgeKeyFileT = z.infer<typeof JudgeKeyFile>;

/** A phase's judge keys as the heats read and write them (the worker's header's `judge keys`): the `judge-keys` objects under `prefix`. */
export interface JudgeKeysAt {
  objects: ObjectStore;
  /** `<phase id, lowercase>/`: judgeKeysDir's directory on the claim. */
  prefix: string;
}

/** Phase `phaseId`'s judge keys in the process's judge state (judgeStateObjectsOf). */
export async function judgeKeysOf(deps: Pick<GradeWorkerDeps, 'objects' | 'blobs' | 'workRoot'>, phaseId: string): Promise<JudgeKeysAt> {
  return { objects: await judgeStateObjectsOf(deps), prefix: `${phaseId.toLowerCase()}/` };
}

/** The names a kept judge key's file takes: `<attempt>.json`. */
const JUDGE_KEY_FILE_RE = /^([1-9][0-9]*)\.json$/;

/**
 * How old a claim that never minted (open, key_id null; by its `at`) is removed by whoever reads the phase's keys (a
 * final heat), and counts nothing: a claim lives the seconds from its claim to its mint, so one older was left by a heat
 * that stopped between them (a crash, a SIGTERM, an abort).
 */
const JUDGE_KEY_CLAIM_EXPIRE_MS = 10 * 60_000;

/**
 * A phase's kept judge keys (judgeKeysDir), in attempt order; none before its first. A file that does not read is
 * thrown: what its key spent cannot be counted. One gone between the listing and its read is none: another heat dropped
 * a claim that minted nothing (dropJudgeKey), and it spent nothing. A claim that never minted, older at `now` than
 * JUDGE_KEY_CLAIM_EXPIRE_MS, is none too, and its file removed; a minted key counts however old.
 */
export async function readJudgeKeys(keys: JudgeKeysAt, now: Date): Promise<JudgeKeyFileT[]> {
  const kept: JudgeKeyFileT[] = [];
  for (const e of await listAllObjects(keys.objects, JUDGE_KEYS_NS, keys.prefix)) {
    if (!JUDGE_KEY_FILE_RE.test(e.key.slice(keys.prefix.length))) continue;
    let key: JudgeKeyFileT;
    try {
      const text = await objectText(keys.objects, JUDGE_KEYS_NS, e.key);
      if (text === null) continue;
      key = JudgeKeyFile.parse(JSON.parse(text));
    } catch (err) {
      throw new Error(`the judge key kept at ${judgeStateWhere(keys.objects, JUDGE_KEYS_NS, e.key)} does not read (${err instanceof Error ? err.message : String(err)}): what it spent cannot be counted`);
    }
    if (key.open && key.key_id === null && now.getTime() - Date.parse(key.at) > JUDGE_KEY_CLAIM_EXPIRE_MS) {
      await dropJudgeKey(keys, key);
      continue;
    }
    kept.push(key);
  }
  return kept.sort((a, b) => a.attempt - b.attempt);
}

/**
 * Claim a phase's next judge key attempt (the worker's header's `judge keys`), from `from` on and past every attempt kept: a
 * put-once of `<phase>/<attempt>.json` whole, which a name held refuses (an earlier release's claim links its file into
 * that same name, which fails on a name held), so two claims never take one number: a refused one takes the next.
 */
export async function claimJudgeKey(keys: JudgeKeysAt, key: Omit<JudgeKeyFileT, 'attempt'>, from: number): Promise<JudgeKeyFileT> {
  let attempt = from;
  for (const e of await listAllObjects(keys.objects, JUDGE_KEYS_NS, keys.prefix)) {
    const m = JUDGE_KEY_FILE_RE.exec(e.key.slice(keys.prefix.length));
    if (m !== null) attempt = Math.max(attempt, Number(m[1]) + 1);
  }
  for (; ; attempt++) {
    const claimed: JudgeKeyFileT = { ...key, attempt };
    const put = await keys.objects.put(JUDGE_KEYS_NS, `${keys.prefix}${attempt}.json`, canonicalJson(claimed), { ifAbsent: true, contentType: 'application/json' });
    if (put.created) return claimed;
  }
}

/** Write a kept judge key over its object, whole. */
export async function writeJudgeKey(keys: JudgeKeysAt, key: JudgeKeyFileT): Promise<JudgeKeyFileT> {
  await keys.objects.put(JUDGE_KEYS_NS, `${keys.prefix}${key.attempt}.json`, canonicalJson(key), { contentType: 'application/json' });
  return key;
}

/** Drop a claimed attempt that minted nothing (a heat held before its mint): its number goes to the next heat. */
export async function dropJudgeKey(keys: JudgeKeysAt, key: JudgeKeyFileT): Promise<void> {
  await keys.objects.delete(JUDGE_KEYS_NS, `${keys.prefix}${key.attempt}.json`);
}

/** A kept key retired: what masq says it spent beside the heat's meter, and nothing more reserved. */
export function retiredJudgeKey(key: JudgeKeyFileT, meterMicroUsd: bigint, retired: RetiredTrialKey): JudgeKeyFileT {
  return { ...key, reserved_micro_usd: '0', meter_micro_usd: String(meterMicroUsd), masq_micro_usd: String(retired.spend.microUsd), open: false };
}

/** A live heat's seat in the judge pool (openJudgePoolSeat): what the sender reads and tells each turn, and its end. */
export interface JudgePoolSeat {
  /** Its id: its file's name stem, and its place in the shares' remainder order. */
  readonly id: string;
  /**
   * The sends in flight this heat may hold now: its allowance as last computed (judgePoolAllowance: its share less what
   * the others hold past theirs), never under min(want, its tier's floor); once the pool's I/O failed, the whole budget,
   * or 0 for a 'contender' seat (it never takes budget it cannot see is left: its sender's one send in flight alone).
   */
  share(): number;
  /** The sends the heat could use right now (a whole number, held to the budget): its share recomputed against the seats last read, and written at the next refresh. */
  want(n: number): void;
  /** The sends the heat holds in flight now (a whole number), backups counted: written to its `<id>.seat` at the next refresh, for the others' bound (judgePoolAllowance). */
  flying(n: number): void;
  /**
   * Start one refresh (never awaited, never two at once) once the last began JUDGE_POOL_REFRESH_MS ago or the beat is
   * due (JUDGE_POOL_BEAT_MS since the last write): the file written when its want moved or the beat is due, the
   * directory read, the share recomputed.
   */
  tick(): void;
  /** Remove its file (once its refresh in hand ends); again, the same promise. Never rejects. */
  close(): Promise<void>;
  /**
   * Its share is a hard ceiling (a router seat: grader/worker.ts openJudgeRouterSeat, the router seats it holds across
   * graders): read afresh as each send starts, told each send as it starts, and 0 sends none, the heat waiting for a
   * seat (bounded by its signal) rather than keeping one send in flight. Absent: a pool seat, never under one send.
   */
  readonly hard?: boolean;
  /**
   * A router seat's (grader/worker.ts openJudgeRouterSeat): how long, ms on its clock, its share has stood at 0 with a
   * want while it waits behind other seats (judgeRouterSeatWaits: a live final, or any other for a provisional heat's
   * seat), as of its last tick; 0 when it does not. Absent: never.
   */
  yieldWaitMs?(): number;
}

/**
 * A program/v1 score that passed, built again with its entry's judge heat verdict (performance.judge): grade.ts
 * scoreWithTiming's twin, the score's own facts and inputs as they were, the entry's facts and the rules given. A
 * verdict moves no eligibility, so only performance.judge is new (the entry's launch, performance.entry_link, rides the
 * rebuilt performance as it was); grader/regrade.ts builds the same from the heat's record (judgeVerdictOf). A TypeError
 * for a score that is no program/v1 one, or did not pass. What createProgramHeatHandler
 * writes on a judged run; with null, the score built again with no verdict, what it writes on a run the heat left out
 * whose score carried one.
 */
export function scoreWithJudge(score: ScoreT, judge: ProgramJudgeScoreT | null, entry: EntryFacts, rules: EligibilityRules): { result: ScoreT; result_sha256: string } {
  const perf = score.performance;
  if (perf.kind !== 'program/v1') throw new TypeError(`a judge verdict is a program/v1 score's, and this score is ${perf.kind}`);
  if (perf.passed !== true) throw new TypeError('a judge verdict is the verdict of an entry that passed the gate, and this score did not pass');
  const result = buildScore(
    {
      harness: score.harness,
      image_digest: score.image_digest,
      dataset_sha256: score.dataset_sha256,
      seed: score.seed,
      deterministic: !score.flags.includes('nondeterministic'),
      execution_flags: score.flags.filter((f) => f !== 'nondeterministic'),
      house: entry.house,
      baseline: entry.baseline,
    },
    {
      action_log_sha256: score.action_log_sha256,
      // The entry's launch is the run's own fact, never the heat's: it rides the rebuilt performance as it was.
      performance: { kind: 'program/v1', scores: perf.scores, ...(perf.entry_link === undefined ? {} : { entry_link: perf.entry_link }), ...(judge === null ? {} : { judge }) },
      performance_flags: [],
      cost: score.cost,
      authorship: score.authorship,
      size: score.size,
    },
    rules,
    score.scorer_version,
  );
  return { result, result_sha256: scoreDigest(result).sha256 };
}

/**
 * The judge directory a bundle seals, read (readJudgeDir): the judge's prompt, and its house anchors (each file's sha256
 * and size) with their bytes by sha256; on a panel bundle (harness.judge.panel) also its sealed pool
 * (`<judge.dir>/panel.json`, server/judging/panel.ts judgePanelPoolRead) and that file's sha256, the block's.
 */
export interface JudgeDirInputs {
  prompt: string;
  anchors: { file: string; artifact_sha256: string; artifact_bytes: number }[];
  artifacts: Map<string, Uint8Array>;
  panel?: { pool: JudgePanelPoolT; pool_sha256: string };
}

/**
 * Read the judge directory a bundle seals under the competition's directory (cli/grade-local.ts's local heat):
 * readJudgeTree of judge.dir there.
 */
export function readJudgeDir(compDir: string, judge: ProgramJudgeT): JudgeDirInputs | { refused: string } {
  return readJudgeTree(join(compDir, ...judge.dir.split('/')), judge);
}

/**
 * Read the judge directory a bundle seals at `judgeDir` (judgeHeatInputs, withProvisionalJudge: where judgedTreesOf
 * finds it, the competition's directory or a sponsored judged-artifact competition's materialized one; readJudgeDir),
 * held to its tree digest judge_sha256 (treeSha256): its prompt and its anchors, and a panel bundle's sealed pool
 * (judgeTreePanel). `refused` when no such directory is there or another one is, or its pool file does not read or
 * hold: no retry mends that.
 */
export function readJudgeTree(judgeDir: string, judge: ProgramJudgeT): JudgeDirInputs | { refused: string } {
  let judgeSha: string;
  try {
    judgeSha = treeSha256(judgeDir);
  } catch (err) {
    return judgeTreeUnread(judge, err);
  }
  const other = judgeTreeOther(judge, judgeSha);
  if (other !== null) return other;
  let panel: JudgeDirInputs['panel'];
  if (judge.panel !== undefined) {
    let read: { bytes: Uint8Array } | { err: unknown };
    try {
      read = { bytes: new Uint8Array(readFileSync(join(judgeDir, JUDGE_PANEL_POOL_FILE))) };
    } catch (err) {
      read = { err };
    }
    const held = judgeTreePanel(judge, read);
    if ('refused' in held) return held;
    panel = held;
  }
  const prompt = readFileSync(join(judgeDir, ...judge.agent.prompt.split('/')), 'utf8');
  // The anchors: regular files flat under anchors/ (server/competitions/load.ts held them so at load, and the digest just matched).
  const anchorsDir = join(judgeDir, PROGRAM_JUDGE_ANCHORS_DIR);
  const files = readdirSync(anchorsDir).sort(compareCodeUnits);
  return judgeTreeInputs(
    prompt,
    files.map((file) => ({ file, bytes: new Uint8Array(readFileSync(join(anchorsDir, file))) })),
    panel,
  );
}

/**
 * A panel bundle's sealed pool file as readJudgeTree read it (`read`: its bytes, or why they did not read): the pool
 * (server/judging/panel.ts judgePanelPoolRead: its own canonical JSON, a JudgePanelPool) and its sha256, which must be
 * the judge block's pool_sha256. `refused` otherwise: the directory matched its sealed digest, so the bundle itself is
 * broken (the loader's judgeDirIssues refuses such a bundle), and no retry mends it. Whether its members may be drawn
 * from (judgePanelPoolIssues: families, doors) is the final's setup's to hold (judge-heat.ts), never a dev heat's,
 * which reads this directory too and never draws.
 */
export function judgeTreePanel(judge: ProgramJudgeT, read: { bytes: Uint8Array } | { err: unknown }): NonNullable<JudgeDirInputs['panel']> | { refused: string } {
  const where = `the judge directory ${judge.dir}'s ${JUDGE_PANEL_POOL_FILE}, the panel's sealed pool`;
  if ('err' in read) return { refused: `${where}, does not read (${read.err instanceof Error ? read.err.message : String(read.err)}): the bundle's judge block names a panel, and its judge directory holds no pool` };
  const sha = sha256Hex(read.bytes);
  if (sha !== judge.panel!.pool_sha256) return { refused: `${where}, hashes to ${sha}, and the judge block's panel names ${judge.panel!.pool_sha256}: the bundle is broken` };
  let pool: JudgePanelPoolT;
  try {
    pool = judgePanelPoolRead(read.bytes);
  } catch (err) {
    if (!(err instanceof JudgePanelPoolError)) throw err;
    return { refused: `${where}, does not read as a pool: ${err.message}` };
  }
  return { pool, pool_sha256: sha };
}

/** readJudgeTree's refusal of a judge directory whose digest cannot be taken (`err`, why). */
export function judgeTreeUnread(judge: ProgramJudgeT, err: unknown): { refused: string } {
  return { refused: `the judge directory ${judge.dir} does not read (${err instanceof Error ? err.message : String(err)}): the image holds no judge for this bundle` };
}

/** readJudgeTree's refusal of a judge directory digesting to `judgeSha`, another than the bundle seals; null when it is the sealed one. */
export function judgeTreeOther(judge: ProgramJudgeT, judgeSha: string): { refused: string } | null {
  if (judgeSha === judge.judge_sha256) return null;
  return { refused: `the judge directory ${judge.dir} hashes to ${judgeSha}, and the bundle seals ${judge.judge_sha256}: the image holds another judge than the bundle's` };
}

/** readJudgeTree's answer from its prompt and its anchors' bytes (in code-unit order of their names), each anchor by its sha256, and a panel bundle's pool. */
export function judgeTreeInputs(prompt: string, files: readonly { file: string; bytes: Uint8Array }[], panel?: JudgeDirInputs['panel']): JudgeDirInputs {
  const artifacts = new Map<string, Uint8Array>();
  const anchors = files.map(({ file, bytes }) => {
    const sha256 = sha256Hex(bytes);
    artifacts.set(sha256, bytes);
    return { file, artifact_sha256: sha256, artifact_bytes: bytes.byteLength };
  });
  return { prompt, anchors, artifacts, ...(panel === undefined ? {} : { panel }) };
}

/**
 * Why the judge cannot read an artifact (grader/judge-call.ts judgeUserContent: JudgeArtifactRefused, a text not UTF-8,
 * an unknown image type, or a dossier contracts/dossier.ts parseDossier refuses, its DossierRefused message quoted), or
 * null when it can.
 */
export async function judgeArtifactRefusal(media: ProgramJudgeT['media'], art: { sha256: string; bytes: Uint8Array }): Promise<string | null> {
  const { JudgeArtifactRefused, judgeUserContent } = await import('./judge-call.ts');
  try {
    judgeUserContent(media, art, art);
    return null;
  } catch (err) {
    if (err instanceof JudgeArtifactRefused) return err.message;
    throw err;
  }
}

// ---------------------------------------------------------------- the judge view
//
// A dossier heat planned now sends each member as its judge view (server/judging/dossier-view.ts dossierJudgeViewAt:
// its screenshots and an outline of the source, at most its contest's budget a member), the owner's call ("need like
// 90% or so reduction"), at the budget dossierViewBudgetOf names for the heat's contest
// (server/judging/dossier-view-budget.ts: DOSSIER_VIEW_ENTRY_TOKENS for one not listed) and under the policy
// dossierViewPolicyOf names (dossier-view/v1 but for a DOSSIER_VIEW_POLICIES row), which the
// setup's judge_view.policy records; a contest it names no budget for (null) plans no view: its heats send their
// dossiers whole and their setups name no judge_view. A dossier judge's key (provisionalJudgeKey,
// provisionalJudgeKeyOf) is the same either way, and whatever the policy, so turning views on or off, or moving a
// contest's policy, judges no entry again. Each view is made once an artifact, budget and policy in a process
// (judgeViewMemo, by judgeViewMemoKey: a v1 and a v2 view of one artifact never share a slot), stored as a blob before
// the heat's first call, and named in its setup (judge-heat.ts judge_view);
// a heat resumed or topped up reads the views its setup or partial names from the blob store (judge-call.ts
// judgeArtifactsViewed), never makes them again: sharp's JPEG bytes may move with its build, a stored view does not.
// A final names every member's view (judge-heat.ts judge_view: every member, a screened final's screened-out ones too,
// and its resume key holds them), so each is made before its first call; but it holds none of them: each is stored and
// dropped as it is made, and each call reads back the views it carries (judgeHeatInputs' stream, judgeHeatArtifactPages:
// a screened final's shortlist's alone).
// A heat whose setup or partial names none (planned before the view) sends its dossiers whole to its end. An entry
// whose view cannot be made (an image sharp cannot decode, in a dossier parseDossier reads) is one the judge cannot
// read: a final (screened or not) leaves it out with why, as it leaves out an unreadable artifact (judgeHeatInputs),
// and a dev entry's provisional heat judges nothing, as for an unreadable one (provisionalJudgeHeat). A house anchor's
// or rung's view that cannot be made is the bundle's fault: the final fails, the provisional heat judges nothing.

/** A view made from its artifact's bytes: its own sha256 and bytes (a dossier). */
export interface MadeJudgeView {
  sha256: string;
  bytes: Uint8Array;
}

/** Each artifact's view made in this process (judgeViewOf), by its policy, budget and artifact's sha256 (judgeViewMemoKey), the oldest dropped past JUDGE_VIEW_MEMO. */
const judgeViewMemo = new Map<string, Promise<MadeJudgeView>>();

/** The most views judgeViewMemo keeps: every anchor and rung of the live bundles, and the entries judged lately. */
const JUDGE_VIEW_MEMO = 256;

/** Why an artifact's judge view could not be made (an image sharp cannot decode): the artifact is one the judge cannot be sent. */
export class JudgeViewUnmade extends Error {
  readonly sha256: string;
  constructor(sha256: string, message: string) {
    super(message);
    this.name = 'JudgeViewUnmade';
    this.sha256 = sha256;
  }
}

/** How a heat's views are made: its contest's entry budget (dossierViewBudgetOf) and view policy (dossierViewPolicyOf). */
export interface JudgeViewSpec {
  entryTokens: number;
  policy: DossierViewPolicy;
}

/** judgeViewMemo's key of the view of artifact `sha256` made to `spec`: its policy, budget and sha256, so a v1 and a v2 view of one artifact never collide. */
export const judgeViewMemoKey = (sha256: string, spec: JudgeViewSpec): string => `${spec.policy}:${spec.entryTokens}:${sha256}`;

/**
 * The judge view of the dossier `bytes` (artifact `sha256`) made to `spec` (its contest's budget and policy), made
 * once a process; JudgeViewUnmade when it cannot be.
 */
export function judgeViewOf(sha256: string, bytes: Uint8Array, spec: JudgeViewSpec): Promise<MadeJudgeView> {
  const memoKey = judgeViewMemoKey(sha256, spec);
  const known = judgeViewMemo.get(memoKey);
  if (known !== undefined) {
    judgeViewMemo.delete(memoKey);
    judgeViewMemo.set(memoKey, known);
    return known;
  }
  const made = (async (): Promise<MadeJudgeView> => {
    const { dossierJudgeViewAt } = await import('../server/judging/dossier-view.ts');
    try {
      const v = await dossierJudgeViewAt(bytes, spec.entryTokens, spec.policy);
      return { sha256: v.sha256, bytes: v.view };
    } catch (err) {
      throw new JudgeViewUnmade(sha256, `the judge view of artifact ${sha256} could not be made: ${err instanceof Error ? err.message : String(err)}`);
    }
  })();
  judgeViewMemo.set(memoKey, made);
  // A view that could not be made is not kept: the next heat tries again.
  made.catch(() => {
    if (judgeViewMemo.get(memoKey) === made) judgeViewMemo.delete(memoKey);
  });
  while (judgeViewMemo.size > JUDGE_VIEW_MEMO) judgeViewMemo.delete(judgeViewMemo.keys().next().value!);
  return made;
}

/**
 * Store `made`, the judge view of artifact `sha256` made to `spec`, its put held to its sha256 (a put that fails, or
 * stores other bytes, throws: the grade's or heat's to retry), then, given `db`, index it (judgeViewIndexed). A row that
 * fails to write (a database fault, a bad spec) is dropped, never the heat's fault, since a heat that finds no row makes
 * that view again: why, in the driver's words, is answered for the caller to say; null when the row is written, stood
 * already, or no `db` was given. The writers' invariant (judge-view-index.ts's header) is the caller's: given `db`,
 * `sha256` is an artifact that passed judgeArtifactRefusal (never a house anchor's or rung's), and the row follows its blob.
 */
export async function judgeViewKept(blobs: Pick<BlobStore, 'put'>, sha256: string, made: MadeJudgeView, spec: JudgeViewSpec, db: Pick<Db, 'insert'> | undefined): Promise<string | null> {
  const put = await blobs.put(made.bytes);
  if (put.sha256 !== made.sha256) throw new Error(`artifact ${sha256}'s judge view stored as ${put.sha256}, not ${made.sha256}`);
  if (db === undefined) return null;
  try {
    const { judgeViewIndexed } = await import('../server/judging/judge-view-index.ts');
    await judgeViewIndexed(db, spec, sha256, made);
    return null;
  } catch (err) {
    // The driver's own words where drizzle wraps them (its message names the whole statement and its parameters).
    const why = causeChainOf(err).at(-1);
    return why instanceof Error ? why.message : String(why);
  }
}

/**
 * The most judge sends in flight at once in one heat (the worker's header's `judge heat`): a heat's width
 * (JudgeWorkerDeps.concurrency), inside the wider budget every live heat shares (JUDGE_POOL_BUDGET). A judge call on
 * superbot/high takes ~10-50 s, so a final heat of a few hundred calls sent one at a time would run for hours, past its
 * grade job's expiry. Only the calls already planned can go out together: Swiss rounds are sequential (a 14-member
 * field's round is 14 calls) and the playoff's calls are all known at once (an 11-finalist playoff's 110). At 64 a round
 * goes out in one wave and that playoff in two, so a final heat takes a few minutes: at 8, ai-joke-01's final heat (194
 * calls, p50 8.5 s, p95 26 s) took 6 min 17 s. Wider buys nothing: a ramp on live masq on 2026-11-11 (02:13-02:18Z;
 * superbot at high, max_tokens 12100, 30 ordered pairs of makefun-tagline-01's house texts, W requests held in flight
 * 90 s a stage, no judged heat live) had the pool answer all 708 requests at 64 in flight (p50 5.7 s, p90 19.4, p95
 * 25.3, max 59.8; 101.7 tokens/s a call p50) and all 806 at 96 (p50 7.3 s, p90 25.0, p95 34.6, max 104.5; 81.0
 * tokens/s, 79.6% of the speed at 64), none shed: 96 bought 14% more requests only by slowing every call 20%, so 128
 * was never run and 64 is a heat's most (on that pool: a final wholly on OpenRouter widens from it, JUDGE_FINAL_WIDTH_CEILING). The model pool is one, though, and two finals closing together would put 128
 * in flight before any backup: so the platform's budget is JUDGE_POOL_BUDGET (96), not 64 a heat. Every live heat (a
 * final's, a dev grade's provisional one) holds a seat in the judge pool (openJudgePoolSeat, a file under the blob
 * store every grader process reads) and takes its share of the 96 (judgePoolShares: max-min fair over what each could
 * use right now, backups counted; a dead grader's seat stops counting JUDGE_POOL_STALE_MS on), and never more than its
 * width: a heat alone still tops at 64 in flight, backups counted, the sender capping both its want and its sends at
 * min(its width in force, its share). A pool that pushes back (a rate-limited re-send, grader/judge-call.ts
 * JudgeHeat.pushbacks) narrows a heat below its share for a while (JUDGE_PUSHBACK_FLOOR and the rest).
 */
export const JUDGE_HEAT_CONCURRENCY = 64;

/** How often a seat's file is rewritten when its want moved, and the directory read, at most, ms (openJudgePoolSeat); a heat holding a seat turns at least this often. */
export const JUDGE_POOL_REFRESH_MS = 1_000;

/**
 * A heat masq's pool pushes back on (a rate-limited request re-sent: grader/judge-call.ts JudgeHeat.pushbacks; on
 * superbot-router each wait the router names, waited out and sent again; the worker's header's `judge heat`): each sender turn that sees the count risen halves the width in force, never under this (nor
 * under a narrower `concurrency`, which it never raises), sends no backup for JUDGE_PUSHBACK_HOLD_MS, and each
 * JUDGE_PUSHBACK_QUIET_MS with no new pushback gives JUDGE_PUSHBACK_STEP back, up to the `concurrency` it started from.
 * Calls in flight are never cancelled for it.
 */
export const JUDGE_PUSHBACK_FLOOR = 16;

/** How long after a pushback no backup is sent, ms (JUDGE_PUSHBACK_FLOOR). */
export const JUDGE_PUSHBACK_HOLD_MS = 30_000;

/** The quiet a heat's width waits for before it widens again after a pushback, ms (JUDGE_PUSHBACK_FLOOR). */
export const JUDGE_PUSHBACK_QUIET_MS = 15_000;

/** The calls each quiet JUDGE_PUSHBACK_QUIET_MS gives back to a width a pushback narrowed (JUDGE_PUSHBACK_FLOOR). */
export const JUDGE_PUSHBACK_STEP = 8;

/**
 * A final heat wholly on OpenRouter (judgeCodeHeat; it takes no seat in the judge pool): its width adapts
 * (JudgeHeatWiden, judgeFinalWidenOf) rather than holding JUDGE_HEAT_CONCURRENCY. A heat's pace is its width over its
 * per-call latency, and OpenRouter's latency does not rise with width: on makefun-prod 2026-11-17 (threejs-fps-02, 63 in
 * flight, ~43 s a call) as the key's completions went from ~1.0k to ~4.2k per 5 minutes, and on 2026-11-22
 * (best-heist-game-20261122-0559's round 1, 12,498 calls on GLM) a call's p50 stayed 5.7-8.1 s from 16 to 96 in flight,
 * with no 429, 503 or in-flight-budget 402 and about one hung answer in 1,000. So width is the lever: it starts at
 * JUDGE_HEAT_CONCURRENCY and, until its first pushback, doubles each quiet JUDGE_FINAL_WIDTH_STEP_MS up to its ceiling
 * (64, 128 after 10 s, 256 after 20 s, then 384 after 30 s: the last doubling, to 512, is clipped to the ceiling);
 * on a pushback it halves (never under JUDGE_FINAL_WIDTH_FLOOR, and once a step: the
 * refusals of the sends made at the old width halve no further), holds JUDGE_FINAL_WIDTH_HOLD_MS, and from then grows
 * JUDGE_FINAL_WIDTH_STEP each quiet step. A refusal (a 429, 503 or 529, an in-flight-budget 402) is a pushback at once;
 * stalled answers only past JUDGE_FINAL_WIDTH_STALL_SHARE and JUDGE_FINAL_WIDTH_STALL_LEAST, runaway answers (cut at the
 * answer bound while streaming) only past JUDGE_FINAL_WIDTH_RUNAWAY_SHARE and that least. A halving narrows only
 * the sends to come: a refused call waits in place, keeping its place in the width, so after a halving the calls already
 * waiting still re-send as each wait ends, and no new call goes out until fewer calls are open than the width in force.
 *
 * Its ceiling, 384 (or the lower MAKEFUN_JUDGE_FINAL_WIDTH_MAX), 1.5 times the 256 that ran clean on 2026-11-23
 * (news-image-20261121's final: 64,290 calls in 81 minutes at 256 in flight, no refusal, no halving; 256 was itself twice
 * the 128 that ran clean on 2026-11-22). 512 waits until a heat has run clean at 384. A refusal costs a wait, not the
 * attempt (OpenRouter's transient refusals, judge-call.ts openRouterTransientRefusal, are waited in place and sent
 * again, the width halved), so a width past what OpenRouter takes narrows instead of ending a live round or final. A
 * call is small
 * (at most JUDGE_CALL_INPUT_TOKENS_MAX, 5,120 input tokens), and OpenRouter has no per-key request cap on paid models.
 * Its in-flight budget (an account under its balance threshold) holds each running request at input + max_tokens at
 * the endpoint's prices: on GLM-5.3-Flash's list prices ($0.15 / $0.50 a million), best-heist-game's 5,120 + 17,200 is
 * ~$0.0094 a request, ~$3.60 at 384 (~$2.00 on the $0.084 / $0.28 4-bit endpoints); a balance whose budget is smaller
 * refuses it as a transient 402, so the width settles where it fits. The grader's side at 384: at most 480 sends in
 * flight (the send cap, width + ceil(width / 4): primaries fill the width, the quarter past it is a backup's room, and
 * a plan's heat sends no backup; 2026-11-23's send records at 256 peaked at 261-303), each its own socket and request
 * body (p50 ~157 KB, p99 ~353 KB on a dossier call) and its answer buffered whole; a paged final's calls pin at most 768 members' artifacts (~411 KB each on a
 * dossier field, ~316 MB), its pager's JUDGE_ARTIFACT_PAGES_KEPT beside them. At 384 and ~7 s a call a heat settles ~55
 * calls a second: 12,500 calls in under 4 minutes of flow.
 */
export const JUDGE_FINAL_WIDTH_CEILING = 384;

/** The calls each quiet JUDGE_FINAL_WIDTH_STEP_MS adds to an adaptive final's width once it has been pushed back (JUDGE_FINAL_WIDTH_CEILING). */
export const JUDGE_FINAL_WIDTH_STEP = 16;

/**
 * How long an adaptive final's width goes with no pushback before it doubles (before its first pushback) or takes a step
 * (after), ms (JUDGE_FINAL_WIDTH_CEILING): a little longer than a call's p50 (5.7-8.1 s), so each step has seen the
 * calls the last one sent answer.
 */
export const JUDGE_FINAL_WIDTH_STEP_MS = 10_000;

/** The least an adaptive final's width halves to on a pushback (JUDGE_FINAL_WIDTH_CEILING); never above the width it halves. */
export const JUDGE_FINAL_WIDTH_FLOOR = 16;

/**
 * How long an adaptive final's width holds after a pushback before it widens again, ms (JUDGE_FINAL_WIDTH_CEILING): about
 * four calls' p50, so the calls sent at the old width have answered (a further refusal among them halves again) before it
 * grows. It was 120 s while one hung answer counted as a pushback; a hung answer no longer does on its own.
 */
export const JUDGE_FINAL_WIDTH_HOLD_MS = 30_000;

/**
 * The share of the last JUDGE_FINAL_WIDTH_STALL_WINDOW settled answers that stalled answers (left unread, timed out:
 * judgeSendPushbackOf's `stalled`) must pass, with at least JUDGE_FINAL_WIDTH_STALL_LEAST of them, to halve an adaptive
 * width, and only once JUDGE_FINAL_WIDTH_STALL_SAMPLE_MIN answers have settled. On best-heist-game-20261122-0559's
 * round 1 (2026-11-22, 12,498 calls on OpenRouter GLM) about one answer in 1,000 hung whatever the width, and each one
 * halving it (6 times in 17 minutes) held the heat near 50 in flight of its 128; 1% is ten times that background, and a
 * real brownout stalls many at once. Answers cut at the answer bound while still streaming are counted apart, at
 * JUDGE_FINAL_WIDTH_RUNAWAY_SHARE.
 */
export const JUDGE_FINAL_WIDTH_STALL_SHARE = 0.01;

/**
 * The share of the last JUDGE_FINAL_WIDTH_STALL_WINDOW settled answers that runaway answers (cut at the heat's answer
 * bound while their data still came: judge-call.ts JudgeCallFault.runaway, judgeSendPushbackOf's `runaway`) must pass,
 * with at least JUDGE_FINAL_WIDTH_STALL_LEAST of them, to halve an adaptive width, once JUDGE_FINAL_WIDTH_STALL_SAMPLE_MIN
 * have settled; counted once, as stalls are. A runaway is the model generating, not the upstream pushing back, and
 * its rate does not rise with width. On 2026-11-22:
 *   - cut rate by width: card game round 1 by batch 0.44% (12 of 2,726) at 256 in flight, then 0.66% (18) and 0.62% (17) while the width was narrowed to 96-192; over the day 0.32-0.58% at 256 and 0.44% at 128 (round 2, a 90 s bound); the text round of 22:24Z, 26 of 5,010 (0.52%).
 *   - what a cut stream looked like: HTTP 200, headers in 0.4-1.3 s, data the whole time (94 KB to 3.1 MB read, no gap past 0.7 s), cut at the answer bound; one cut in about 90 that day was a silent stall (a stall, at 1%).
 *   - where the 1% rule fired on them: at 6 of the last 500 settled, four times in the card game's 695 s and twice in the text round's five minutes, mostly at batch ends, where the last 500 settled hold the cuts of the last 45 s of sends (3-8 against a background of about 3).
 * A halving costs about 42 s of flow at 384 (192 for 30 s, then 16 more each 10 s: 16,320 call-seconds); 5% is ten times
 * the day's cut rate, so a batch end's cluster passes neither it nor the background, while a bound that cuts a slowed
 * heat's every answer still does.
 */
export const JUDGE_FINAL_WIDTH_RUNAWAY_SHARE = 0.05;

/** The fewest stalled answers, or runaway ones, among those counted that halve an adaptive width (JUDGE_FINAL_WIDTH_STALL_SHARE, JUDGE_FINAL_WIDTH_RUNAWAY_SHARE). */
export const JUDGE_FINAL_WIDTH_STALL_LEAST = 3;

/**
 * The settled answers stalled answers are counted over, the newest (all so far when fewer; JUDGE_FINAL_WIDTH_STALL_SHARE).
 * A count, not a spell: the share was over the last 60 s, and at a Swiss round's tail few answers settle, so its round 2
 * (2026-11-22, 3,816 calls at width 128, 0.44% of requests stalled over the whole heat) halved on 3 stalled answers of
 * 69 in 60 s, 4 of 202 and 3 of 10, and its next batches began at 64 or 32 in flight instead of 128. Over 500 the
 * background's ~2 stay under the 1% and the 3, and a brownout's dozens pass both within its batch.
 */
export const JUDGE_FINAL_WIDTH_STALL_WINDOW = 500;

/** The settled answers a heat needs before stalled answers can halve its width (JUDGE_FINAL_WIDTH_STALL_WINDOW): 3 of a first 10 is no share. */
export const JUDGE_FINAL_WIDTH_STALL_SAMPLE_MIN = 100;

/** The least between two lines counting stalled answers that halved nothing, ms (JUDGE_FINAL_WIDTH_STALL_SHARE). */
export const JUDGE_FINAL_WIDTH_STALL_SAID_MS = 60_000;

/**
 * The environment variable that lowers an adaptive final's ceiling (JUDGE_FINAL_WIDTH_CEILING) without a release: a
 * whole number from 1 up; past the ceiling, or unreadable, the ceiling stands. Set in no manifest.
 */
export const JUDGE_FINAL_WIDTH_MAX_ENV = 'MAKEFUN_JUDGE_FINAL_WIDTH_MAX';

/**
 * A heat's adaptive width (sendJudgeHeatCalls' `widen`; JUDGE_FINAL_WIDTH_CEILING): from the run's `concurrency` (never
 * past `ceiling`), doubled each `stepMs` with no pushback up to `ceiling` until its first pushback, then `step` more each
 * quiet `stepMs`; on a pushback halved, never under `floor` (nor above the width it halves), at most once a `stepMs`, and
 * held `holdMs` before it widens again. A halving narrows the sends to come; the calls already waiting out a refusal in
 * place re-send when their waits end. Stalled answers are a pushback only past JUDGE_FINAL_WIDTH_STALL_SHARE of the last
 * JUDGE_FINAL_WIDTH_STALL_WINDOW answers settled and JUDGE_FINAL_WIDTH_STALL_LEAST, once JUDGE_FINAL_WIDTH_STALL_SAMPLE_MIN have;
 * runaway answers the same, past JUDGE_FINAL_WIDTH_RUNAWAY_SHARE.
 */
export interface JudgeHeatWiden {
  ceiling: number;
  step: number;
  stepMs: number;
  floor: number;
  holdMs: number;
}

/**
 * The adaptive width a final's heat runs (judgeCodeHeat), or null for today's fixed width: only a heat wholly on
 * OpenRouter (`offHouse`: it takes no seat in the judge pool) whose width no caller fixed (`concurrency` undefined: a
 * test's or a local run's stays as given). Its ceiling is JUDGE_FINAL_WIDTH_CEILING, or `env`'s
 * JUDGE_FINAL_WIDTH_MAX_ENV when that is a whole number from 1 below it. A dev heat, a contender round and a heat that
 * takes a seat are never handed one.
 */
export function judgeFinalWidenOf(o: { offHouse: boolean; concurrency: number | undefined; env?: Record<string, string | undefined> }): JudgeHeatWiden | null {
  if (!o.offHouse || o.concurrency !== undefined) return null;
  const raw = (o.env ?? process.env)[JUDGE_FINAL_WIDTH_MAX_ENV]?.trim();
  const asked = raw === undefined || !/^[0-9]+$/.test(raw) ? null : Number(raw);
  const ceiling = asked !== null && Number.isSafeInteger(asked) && asked >= 1 ? Math.min(asked, JUDGE_FINAL_WIDTH_CEILING) : JUDGE_FINAL_WIDTH_CEILING;
  return { ceiling, step: JUDGE_FINAL_WIDTH_STEP, stepMs: JUDGE_FINAL_WIDTH_STEP_MS, floor: JUDGE_FINAL_WIDTH_FLOOR, holdMs: JUDGE_FINAL_WIDTH_HOLD_MS };
}

/**
 * A width rule as sendJudgeHeatCalls holds it: each number a whole one (ceiling, step and floor at least 1, the two
 * spells at least 1 ms), a step that is no positive whole number its default, and the floor never past the ceiling.
 */
function judgeHeatWidenRead(w: JudgeHeatWiden): JudgeHeatWiden {
  const whole = (n: number, least: number, fallback: number): number => (Number.isSafeInteger(n) && n >= least ? n : fallback);
  const ceiling = whole(w.ceiling, 1, JUDGE_FINAL_WIDTH_CEILING);
  return {
    ceiling,
    step: whole(w.step, 1, JUDGE_FINAL_WIDTH_STEP),
    stepMs: whole(w.stepMs, 1, JUDGE_FINAL_WIDTH_STEP_MS),
    floor: Math.min(ceiling, whole(w.floor, 1, JUDGE_FINAL_WIDTH_FLOOR)),
    holdMs: whole(w.holdMs, 1, JUDGE_FINAL_WIDTH_HOLD_MS),
  };
}

/**
 * What pushback a judge send's fault is, in words, for an adaptive width (JudgeHeatWiden), or null when it is none: a
 * JudgeCallFault (`fault`) whose upstream refused with 429, 503 or 529, or 402 naming OpenRouter's in-flight budget
 * (`budget`: server/openrouter-judge.ts OPENROUTER_IN_FLIGHT_BUDGET, in the fault's quoted body), which halves at once;
 * or, `stalled`, an answer begun and left unread (a stall bound's abort among them) or a request its bound timed out (a
 * TimeoutError in its causes), which halves only as a share (JUDGE_FINAL_WIDTH_STALL_SHARE); or, `runaway`, an answer
 * cut at the heat's answer bound while it streamed (judge-call.ts JudgeCallFault.runaway), no stalled answer, which
 * halves only as its own share (JUDGE_FINAL_WIDTH_RUNAWAY_SHARE). A rate-limited re-send that answered is counted apart
 * (judge-call.ts JudgeHeat.pushbacks).
 */
export function judgeSendPushbackOf(
  err: unknown,
  fault: { new (...args: never[]): { status: number | null; unread: boolean; runaway: boolean; message: string } },
  budget: string,
): { words: string; stalled: boolean; runaway: boolean } | null {
  if (!(err instanceof fault)) return null;
  if (err.status === 429 || err.status === 503 || err.status === 529) return { words: `a ${err.status}`, stalled: false, runaway: false };
  if (err.status === 402 && err.message.includes(budget)) return { words: 'an in-flight-budget 402', stalled: false, runaway: false };
  if (err.unread && err.runaway) return { words: 'an answer cut at its bound while streaming', stalled: false, runaway: true };
  if (err.unread) return { words: 'an answer left unread', stalled: true, runaway: false };
  let cause: unknown = err;
  for (let depth = 0; depth < 4 && cause !== null && typeof cause === 'object'; depth++) {
    if ((cause as { name?: unknown }).name === 'TimeoutError') return { words: 'a request timed out', stalled: true, runaway: false };
    cause = (cause as { cause?: unknown }).cause;
  }
  return null;
}

/** What one call of a heat came to: its answer, or what JudgeHeat.call threw. */
export type JudgeSentT = { ok: true; answer: JudgeCallResult } | { ok: false; err: unknown };

/**
 * What a heat makes of a call that settled, taken in planned order: kept (pushed onto its calls), sent again, the heat
 * stopped, or `hold`: the call left unkept in this attempt (an answer that ended unread: sendJudgeHeat's `aside`), the
 * rest of the planned calls sent and settled, none of them taken, and the run ended as a stop.
 */
export type JudgeTakenT = 'kept' | 'again' | 'stop' | 'hold';

/**
 * A call settled with an answer past the calls a heat kept (sendJudgeHeatCalls' `unkept`, `earlier`): its planned place
 * and call, the answer as its send settled it, and its other sends (each spare's `call` its place).
 */
export interface JudgeHeatAheadT {
  index: number;
  planned: JudgePlannedCallT;
  answer: JudgeCallResult;
  spares: JudgeHeatSpareT[];
}

/**
 * The answer a kept call was built from, judgeHeatCallOf's inverse (grader/judge-bar.ts judgeBarCallOf's too): its slots'
 * artifacts, verdict, margin and winner, reason and why it gave none, its last request's digests and model, its usage,
 * price and attempts, so a call set aside is taken up as the very call it was (the worker's header's `invalid share`). Null for
 * a call that carries no margin (a v1 call): no answer builds it again, so it is asked again.
 */
export function judgeAnswerOfCall(
  c: Pick<JudgeHeatCallT, 'a' | 'b' | 'slot_order' | 'verdict' | 'margin' | 'reason' | 'invalid' | 'request_sha256' | 'response_body_sha256' | 'model_answered' | 'usage' | 'micro_usd' | 'attempts'>,
): JudgeCallResult | null {
  if (c.margin === undefined) return null;
  const [slotA, slotB] = c.slot_order === 'ab' ? [c.a, c.b] : [c.b, c.a];
  return {
    a_sha256: slotA,
    b_sha256: slotB,
    verdict: c.verdict,
    margin: c.margin,
    winner_sha256: c.verdict === null ? null : c.verdict === 'A' ? slotA : slotB,
    reason: c.reason,
    invalid: c.invalid,
    request_sha256: c.request_sha256,
    response_body_sha256: c.response_body_sha256,
    model_answered: c.model_answered,
    usage: c.usage,
    micro_usd: c.micro_usd,
    attempts: c.attempts.map((t) => ({ ...t })) as unknown as JudgeCallResult['attempts'],
  };
}

/**
 * What a heat that failed its invalid share (judge.invalid_share_max) keeps for its next attempt (the worker's header's `invalid
 * share`): `calls`, those before its first call with no verdict, in order, with their `spares`; and `ahead`, each later
 * call that carries a verdict, by its planned place with its spares and the answer it was built from
 * (judgeAnswerOfCall), and each answer with a verdict settled past the calls taken (`past`: the sender's `unkept`, an
 * aside not taken up). The next attempt asks again only the calls with no verdict, takes each set-aside call up in its
 * place unsent while it is still the call planned there (sendJudgeHeatCalls' `earlier`: a call the re-asked verdicts
 * move off its place is asked afresh), and so records what a heat run clean on the same answers records. The calls with
 * no verdict and their spares are dropped: the platform's fault, asked again.
 */
export function judgeHeatShareKept(calls: readonly JudgeHeatCallT[], spares: readonly JudgeHeatSpareT[], past: Iterable<JudgeHeatAheadT> = []): { calls: JudgeHeatCallT[]; spares: JudgeHeatSpareT[]; ahead: JudgeHeatAheadT[] } {
  const found = calls.findIndex((c) => c.verdict === null);
  const first = found < 0 ? calls.length : found;
  const out = new Map<number, JudgeHeatAheadT>();
  for (let i = first + 1; i < calls.length; i++) {
    const c = calls[i]!;
    if (c.verdict === null) continue;
    const answer = judgeAnswerOfCall(c);
    if (answer === null) continue;
    const planned: JudgePlannedCallT = { stage: c.stage, round: c.round, a: c.a, b: c.b, slot_order: c.slot_order, ...(c.judge === undefined ? {} : { judge: c.judge }) };
    out.set(i, { index: i, planned, answer, spares: spares.filter((s) => s.call === i) });
  }
  for (const x of past) if (x.index >= calls.length && x.answer.verdict !== null && !out.has(x.index)) out.set(x.index, x);
  return { calls: calls.slice(0, first), spares: spares.filter((s) => s.call < first), ahead: [...out.values()].sort((x, y) => x.index - y.index) };
}

/** The clock a heat's sends are aged and stamped by (epoch ms), and the sleep its backup wake waits on (rejecting once `signal` aborts). */
export interface JudgeHeatClock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

/** The models seen answering a forced form (JudgeHeatCallsRun.formsSeen): a heat on one of them sends its first call with the rest. */
export interface JudgeFormsSeen {
  has(model: string): boolean;
  note(model: string): void;
}

/** An answer settled past a heat's calls taken (JudgeHeatProgressT.ahead): its planned index and call. */
export type JudgeHeatAheadItemT = { index: number; planned: JudgePlannedCallT; answer: JudgeCallResult };

/**
 * A heat's progress as its calls settle (JudgeHeatCallsRun.progress): the calls taken (kept), the answers settled past
 * them in planned order (each with its planned index and call; a fault ahead is not listed), the calls with a send in
 * flight, and the batch (the calls one planning added: a Swiss round, the playoff, an adaptive round) last planned.
 * `ahead` is a copy of the run's own list, kept in place order as calls settle and are taken (never sorted or mapped
 * whole); `moved` is what changed in it since the hook was last told (the first report: all of it), which a consumer
 * that keeps its own list (judgeCodeHeat's live feed: JudgeLiveFeedMoves.advance) applies at the cost of what moved:
 * `added`, the answers listed since, each the object `ahead` holds, in the order they were listed; `left`, the places
 * listed before that are listed no more (taken into the prefix, sent again, held, or planned afresh), each taken out
 * before `added` goes in.
 */
export type JudgeHeatProgressT = {
  taken: number;
  ahead: JudgeHeatAheadItemT[];
  moved: { added: JudgeHeatAheadItemT[]; left: number[] };
  flying: number;
  batch: { start: number; size: number };
};

/**
 * What sendJudgeHeatCalls reads of a setup itself: its judge (`agent`, and a pool heat's `judges`) and its `format`
 * (whether a kept call carries a margin: none on v1). Everything else of it is its planner's (`schedule`): a judge
 * heat's setup, or a contender round's (grader/judge-contender.ts JudgeContenderSetup), which brings its own planner.
 */
export type JudgeHeatSendSetupT = Pick<JudgeHeatSetupT, 'agent' | 'judges'> & { format: string };

/**
 * A heat's calls to send concurrently and take in order (sendJudgeHeatCalls). `S` the setup its planner reads: a judge
 * heat's (the default planner and call count read it), or any other with its own `schedule` and `callsTotal`.
 */
export interface JudgeHeatCallsRun<S extends JudgeHeatSendSetupT = JudgeHeatSetupT> {
  /**
   * The heat's calls and, where it keeps them, its ledger and its pushback count (an opened heat keeps both): with
   * `requestsLeft` absent (a hand-made heat) no backup is held back for the ledger; with `pushbacks` absent the pool
   * never pushes back (JUDGE_PUSHBACK_FLOOR).
   */
  heat: Pick<JudgeHeat, 'call' | 'forms' | 'requestsLeft' | 'pushbacks'>;
  setup: S;
  /** The calls kept so far, in the heat's order: `take` pushes each call it keeps onto it. */
  calls: JudgeHeatCallT[];
  /** The most calls in flight at once (1 or more; anything else sends one at a time); a pushback narrows it for a while. */
  concurrency: number;
  /**
   * An adaptive width (JudgeHeatWiden; a final's heat wholly on OpenRouter: judgeFinalWidenOf): `concurrency` is then
   * where it starts, and it grows past it up to the rule's ceiling, halving on any pushback. Absent or null: the width
   * is `concurrency`, narrowed only by the pool's pushback (JUDGE_PUSHBACK_FLOOR), as before.
   */
  widen?: JudgeHeatWiden | null;
  /** Aborts the calls in flight: the heat's own (openJudgeHeat's), which each backed-up send's signal joins. */
  signal?: AbortSignal;
  /**
   * Each call as it settles, strictly in planned order (its place is calls.length): 'kept' once pushed onto the calls,
   * 'again' to send it again, 'stop' to stop the heat. `spares` are the call's other sends (grader/judge-heat.ts
   * JudgeHeatSpare, its `call` the planned index), every one ended by then; none for a call that faulted. What it throws
   * stops the heat and propagates.
   */
  take: (planned: JudgePlannedCallT, sent: JudgeSentT, spares: readonly JudgeHeatSpareT[]) => Promise<JudgeTakenT>;
  /**
   * Whether the calls settled but not yet taken (each behind a call still in flight) already fail the heat, whatever the
   * calls before them come to: no more planned calls are sent (a resend `take` asks for still is), and no backup.
   */
  doomed: (ahead: readonly JudgeSentT[]) => boolean;
  /** The backup rule (grader/judge-backup.ts); absent or null: each call is sent once. */
  backup?: JudgeBackupRule | null;
  /** The clock (default Date.now and node:timers/promises). */
  clock?: JudgeHeatClock;
  /**
   * The heat's planned calls, kept ones included (default judgeHeatPlannedCalls(setup): a screened final's an upper bound,
   * its race's calls decided by its results): what the ledger holds back for.
   */
  callsTotal?: number;
  /** The requests held back for the heat's one fault re-send: JUDGE_CALL_ATTEMPTS while it is unspent, else 0 (default 0). */
  reserveRequests?: () => number;
  /** After each settle and each take: the heat's progress (JudgeHeatProgressT). What it throws is swallowed. */
  progress?: (p: JudgeHeatProgressT) => void;
  /** The models seen answering a forced form: noted as a call's first request in one answers HTTP 200. */
  formsSeen?: JudgeFormsSeen;
  /** Where a backup's odd throw, a spare that does not hold or a rule that throws is said (default console.log). */
  log?: (line: string) => void;
  /**
   * The heat's seat in the platform's one budget of judge sends in flight (openJudgePoolSeat; the worker's header's `judge
   * heat`): told each turn what the heat could use and (with `flying`) what it holds in flight, its share caps the sends
   * in flight, backups counted. Absent: the width alone bounds the heat, as before the pool.
   */
  seat?: Pick<JudgePoolSeat, 'share' | 'want' | 'tick'> & Partial<Pick<JudgePoolSeat, 'flying'>>;
  /**
   * Its grader's drain (server/jobs.ts JobContext.drain): once aborted, a turn on a hard seat (a router seat) that finds
   * no seat free and nothing in flight ends the run there rather than wait for one: false, as a stop, `unkept` told the
   * calls settled past those kept, the seat told a want of 0, and `drained` told once. A run with a send in flight, a
   * seat that is not hard, or no seat goes on as before; so does every run while the signal stands.
   */
  drain?: AbortSignal;
  /** Told once, as a run ends for its grader's drain (`drain`); what it throws is dropped. */
  drained?: () => void;
  /**
   * Its bound on a router seat's wait (a provisional heat's: grader/worker.ts JUDGE_ROUTER_SEAT_WAIT_MS of share 0
   * behind other heats): once aborted, a turn on a hard seat that finds no seat free and nothing in flight ends the run
   * there, as `drain` does: false, as a stop, `unkept` told, the seat told a want of 0, and `seatWaited` told once.
   */
  seatWait?: AbortSignal;
  /** Told once, as a run ends for its seat wait's bound (`seatWait`); what it throws is dropped. */
  seatWaited?: () => void;
  /**
   * Reporting only (a final heat's live document: judgeCodeHeat's JudgeLiveFeed.flying): the calls in flight (sent, not
   * yet settled), in planned order, each with when it last went out (`now`), told after each batch sent, each call
   * settled and each call sent again, whenever the list moved; [] once the last one settles. It changes nothing the heat
   * does, and must not throw: what it throws is dropped.
   */
  flying?: (out: { planned: JudgePlannedCallT; at: Date }[]) => void;
  /** The clock `flying` stamps a call sent with (default the wall clock, as `clock` reads it). */
  now?: () => Date;
  /**
   * The planner (default: a screened final's grader/judge-heat.ts judgeHeatSchedule on a memo of this run's, its Swiss
   * rounds, racing epochs and playoff each one batch, planned once, in this thread; any other heat's
   * grader/judge-heat-tasks.ts judgeHeatScheduleFor, judgeHeatSchedule off this thread past a small heat's size): run
   * once at the start, then once a batch, as its last call is kept (tests/unit/judge-heat-replan.test.ts counts its
   * runs), and awaited. It must answer as judgeHeatSchedule does.
   */
  schedule?(setup: S, settled: readonly JudgeSettledCallT[]): JudgeHeatScheduleT | Promise<JudgeHeatScheduleT>;
  /**
   * A call an earlier attempt settled at planned place `i` (sendJudgeHeat's `aside`: past an answer that ended unread),
   * or null: given, the call is settled with it as it comes up to send, never sent, no send, request or room spent.
   */
  earlier?: (i: number, planned: JudgePlannedCallT) => { sent: JudgeSentT; spares: JudgeHeatSpareT[] } | null;
  /**
   * Told once as the run ends (returned, stopped or thrown, every send settled): the calls settled with an answer past
   * the calls kept, in planned order, none of them taken. What it throws is logged.
   */
  unkept?: (ahead: JudgeHeatAheadT[]) => void;
  /**
   * The part of judging each planned call serves (server/ops/metrics.ts JUDGE_CALL_ROLES), handed to its send
   * (JudgeHeat.call's `role`), which counts it in makefun_judge_role_*: a dev heat's 'dev', a final's
   * judgeFinalCallRoleOf. Counted only: no request byte, call or record moves. Absent, or a throw: the count's 'other'.
   */
  role?: (planned: JudgePlannedCallT) => JudgeCallRole;
  /**
   * Reporting only: each spare made of a send whose answer was cut unread (judge-call.ts JudgeCallFault.unread) naming
   * its generation (the fault's timing.generation), as the spare is made: what a heat's end reads that send's billed
   * cost by (judgeCutCostsOf). What it throws is dropped.
   */
  cut?: (spare: JudgeHeatSpareT, generation: string) => void;
  /**
   * Reporting only: each send this run made, as it ends (JudgeSendTimedT: its call and send, its time, its timed
   * requests, its outcome), for a finished heat's sends sidecar (judgeHeatSendsEnd). What it throws is dropped.
   */
  sent?: (send: JudgeSendTimedT) => void;
}

/**
 * The role of a final heat's planned call (makefun_judge_role_*'s `role`): on a panel final (v5 or v6) a playoff call
 * is its seat's, 'panel' (seats 0 to 2), or the GLM shadow's, 'shadow' (judgeHeatShadowOf), and its Swiss and race
 * calls 'swiss' on v5 (the Swiss judge's) and 'dealt' on v6 (dealt over the pool); every call of any other final (v1,
 * v2, v4) is 'swiss'. A panel playoff call that names no judge (no schedule plans one) is 'other'.
 */
export function judgeFinalCallRoleOf(setup: Pick<JudgeHeatSetupT, 'format' | 'panel'>, planned: Pick<JudgePlannedCallT, 'stage' | 'judge'>): JudgeCallRole {
  if (!judgeHeatPanelFormat(setup.format)) return 'swiss';
  if (planned.stage !== 'playoff') return setup.format === JUDGE_HEAT_FORMAT_V6 ? 'dealt' : 'swiss';
  if (planned.judge === undefined) return 'other';
  return planned.judge === judgeHeatShadowOf(setup) ? 'shadow' : 'panel';
}

/** Forms that ask the forced verdict tool: a model that always thinks refuses them, and the heat learns so from a call. */
const forcedForms = (forms: JudgeForms): boolean => forms.some((f) => f === 'answer' || f === 'tool');

/** How many calls taken up from an earlier attempt (sendJudgeHeatCalls' `earlier`) are taken back to back before the event loop gets a turn. */
const JUDGE_EARLIER_YIELD_EVERY = 32;

/**
 * The longest run of turns sendJudgeHeatCalls makes without the event loop getting one, ms of wall time (performance.now,
 * never the heat's clock). A backlog of settled calls is taken back to back as microtasks (a take whose save the throttle
 * holds never leaves the turn), so without it a final's backlog held a home grader's loop for seconds: its pg-boss lease
 * renewals, the case sessions' relay reads and the sandbox cases' clocks with it (#285).
 */
export const JUDGE_TAKE_SLICE_MS = 50;

/** The backup wake's bounds, ms: never sooner (a send coming due now waits this long at most), never later. */
const JUDGE_BACKUP_WAKE_MIN_MS = 50;

const JUDGE_BACKUP_WAKE_MAX_MS = 1_000;

/**
 * What a cancelled send's spare says (its `invalid`), and the reason its send is aborted with: it was cancelled, nothing
 * failed, and send `decided` of its call (numbered as the record's `send`, from 0) decided it; null: another send did.
 * It names no call number: the spare's own `call` (from 0) does.
 */
export function judgeSendCancelledText(send: number, decided: number | null): string {
  if (decided === null || decided === send) return 'cancelled: another send of this call decided it first';
  return `cancelled: send ${decided} of this call (${decided < send ? 'an earlier' : 'a later'} send) decided it first`;
}

/**
 * Send a heat's calls still to come (sendJudgeHeat; the provisional heat): the calls grader/judge-heat.ts
 * judgeHeatSchedule has already planned past the kept ones (a Swiss round's, the playoff's, a provisional heat's anchors)
 * go out in planned order, up to `concurrency` at once, and each is handed to `take` strictly in planned order, a call that
 * settles early held until every call before it is taken: the calls kept are a serial run's, byte for byte. A backlog
 * settled ahead of the kept calls is taken with the width kept full: after each take that kept a call, the planned calls
 * not yet sent fill the room before the next is taken (not while a settled fault waits for its take, nor once `doomed`
 * says the attempt is lost, until the next turn that waits on the sends), so taking it does not empty the sends in
 * flight while planned calls are still to send; which calls fly changes, never which are kept. Each call kept is
 * checked against its planned place (as judgeHeatNextCall does), and the schedule is planned again (every call kept
 * checked against it) once a batch's last call is kept: before then it would plan the same calls, each planning a fit of
 * every round so far (O(n^2) a fit), which a call-by-call planning paid on every call of a large field. While the heat's forms are
 * forced, no call of this run has been taken and `formsSeen` has not seen its model answer one, one call goes alone: a
 * forced form masq refuses its model (grader/judge-call.ts `no force`) moves the heat's later calls to the unforced forms,
 * as a serial run's second call would be.
 *
 * With a `backup` rule (grader/judge-backup.ts), a call still out may get a backup, a second (or third) send of the same
 * request: after each settle and on a wake (the soonest a send could come due, 50 ms to 1 s on), every call with no
 * verdict yet is weighed by judgeBackupDue over its batch's counts and its newest send's age, and backed up when due, the
 * heat's forms are known, the run is not aborted or doomed, the heat's ledger keeps room for every call still to send and
 * the fault re-send (heat.requestsLeft() >= 2 + 2 x (callsTotal - calls sent, kept ones included) + reserveRequests()),
 * and fewer than width + ceil(width / 4) sends fly (primaries go out only below the width). Each send has its own
 * AbortController, joined to the heat's signal. judgeCallOutcome decides: the first send to answer with a verdict; the
 * call's other sends are then aborted and awaited, and only then is the call settled (for `take`, `doomed` and
 * `progress`), its spares final and its requests back. A send that faults while another flies waits for it: a call faults
 * only when every send faulted (`take` gets its newest send's error, and its faulted sends are no spares), and is invalid
 * only when every send is done and none gave a verdict. A backup's throw that is no JudgeCallFault is logged and ends
 * that send faulted; the rule's own throw is logged once and read as no backup. Without a rule each call is sent once,
 * as before backups.
 *
 * The pool's pushback, at every width: each turn (a settle, a take, a wake) reads the heat's count of rate-limited
 * re-sends (grader/judge-call.ts JudgeHeat.pushbacks); risen, the width in force halves, never under
 * min(JUDGE_PUSHBACK_FLOOR, concurrency), the line is logged when it narrows, and no backup goes out for
 * JUDGE_PUSHBACK_HOLD_MS (a call due meanwhile waits for the hold's end); each JUDGE_PUSHBACK_QUIET_MS with no new one
 * gives JUDGE_PUSHBACK_STEP back up to `concurrency`, taken at the next turn (no timer of its own). A call in flight is
 * never cancelled for it, and the re-sends stay what they are (no attempt, no request of the ledger): it only ever
 * lowers what goes out. With no pushback the sends are as before.
 *
 * A rate-limited send (on OpenRouter a transient refusal) waits out its wait inside its call (judge-call.ts, the
 * header's `rate limit`), in flight to the run the while: it keeps its place in the width and the sends' cap, so the
 * calls open never pass the width, and a halving on the pushback it counted narrows only what goes out next. Each send
 * carries the run's gate on its re-sends (judge-call.ts JudgeResendGate): once the run is over (`over`, set as its end
 * begins) the gate's signal aborts, and a call waiting then ends at once, unsent (a non-final fault no `take` sees), so
 * the end's drain never waits out a wait and nothing is sent after it; and a call whose wait ends after the calls
 * settled ahead of it, planned before it, already doom the attempt (`doomed` over them alone: its answer would never be
 * taken) ends there unsent too. A call ended so holds one request of the heat's ledger, as an unanswered fault does
 * (openJudgeHeat), and was billed nothing.
 *
 * With a `widen` rule (JudgeHeatWiden: a final's heat wholly on OpenRouter) the width in force starts at `concurrency`
 * (never past the rule's ceiling) and replaces the pushback steps above: each rule.stepMs with no pushback doubles it
 * until the first pushback and gives rule.step more after, up to rule.ceiling, taken at the next turn; a turn that finds a pushback (the heat's count of
 * rate-limited re-sends risen, or a send not cancelled by this run that faulted as judgeSendPushbackOf names one: a 429,
 * 503 or 529, an in-flight-budget 402; or stalled answers, left unread or timed out, once they are more than
 * JUDGE_FINAL_WIDTH_STALL_SHARE of the last JUDGE_FINAL_WIDTH_STALL_WINDOW sends settled and at least
 * JUDGE_FINAL_WIDTH_STALL_LEAST, JUDGE_FINAL_WIDTH_STALL_SAMPLE_MIN having settled; or runaway answers, cut at the answer
 * bound while streaming, the same past JUDGE_FINAL_WIDTH_RUNAWAY_SHARE)
 * halves it, never under rule.floor nor
 * above the width it halves, nor again within rule.stepMs of its last halving (a burst's later refusals answer sends made
 * at the old width), holds backups JUDGE_PUSHBACK_HOLD_MS, and holds the width rule.holdMs before it widens
 * again. Each change is logged with the width it came from, and stalled and runaway answers that halved nothing are
 * counted, each kind in its own words, in a line at most once a JUDGE_FINAL_WIDTH_STALL_SAID_MS. It bounds only how many calls fly, never which: at every
 * width the calls go out in planned order and are taken in planned order, so a heat whose calls all answer sends and
 * keeps the same calls, byte for byte, at 64 as at 128.
 *
 * With a `seat` (the platform's one budget of judge sends, the worker's header's `judge heat`): each turn tells it the heat's
 * want and ticks it (a throw of it logged once, its share then the width), the want being the sends the heat could
 * have in flight now: with U its planned calls in hand not yet settled (sent or not; one settled ahead of the kept
 * prefix is settled), min(width in force, U + min(U x (maxSends - 1), the backups the rule's budget still allows)) (U
 * with no rule, 1 while the first call goes alone, 0 at the end), so a round's tail keeps room for its backups and the
 * rest of the budget goes to the other heats. The sends in flight, primaries and backups together, then never pass
 * max(1, min(width in force, the seat's share)) as a send starts (a hard seat's, JudgePoolSeat.hard: min(width in force,
 * its share read then), 0 sending none and the heat waiting a JUDGE_POOL_REFRESH_MS beat at a time, its signal ending
 * the wait, or, on a draining grader (`drain`), the run ending there as a stop, its calls kept, rather than waiting at
 * all; each send told to it as it starts; no quarter of room past the width for backups), a
 * backup due taking a free place before a new primary (the backup pass runs first) and a call sent again waiting for a
 * place like a primary; a share that falls below what flies cancels nothing, and the turns come at least every
 * JUDGE_POOL_REFRESH_MS (a timer cancelled as the backup wake's is), so the seat's beat goes on through one long call
 * and a share that rises is filled. A seat that keeps a count (openJudgePoolSeat's `flying`) is told the sends in
 * flight each turn, before its tick and again after the turn's sends, and 0 at the end: the other seats read it to hold
 * a heat that joins (or whose want rises) under the budget until this one's sends past its share complete
 * (judgePoolAllowance). Without a seat the sends are as before the pool.
 *
 * `flying`, when given, is told the calls in flight as they move (reporting only: nothing above depends on it).
 * They are the calls with a send out and no outcome yet, in planned order, each with when its newest send went out
 * (`now`, else the clock), told whenever that list moved: after the sends a turn makes, a call settled or one sent
 * again, and [] once the last settles; what it throws is dropped.
 *
 * A `take` that answers 'hold' leaves its call unkept: from then nothing more is taken, the planned calls not yet sent go
 * out as before (no plan past them: the next batch waits on the held call's verdict) unless `doomed` says otherwise, and
 * once nothing flies the run ends as a stop, `unkept` told every call settled past the kept ones. With `earlier`, a
 * call an earlier attempt settled is settled in its place as it comes up to send, never sent and taking no room; every
 * JUDGE_EARLIER_YIELD_EVERY of them taken, the event loop gets a turn; and so it does once the run's turns have held it
 * JUDGE_TAKE_SLICE_MS since it last left the turn (a backlog of settled calls taken back to back).
 *
 * A call whose every send ended on an answer begun and left unread (judge-call.ts JudgeCallFault.unread) gave no
 * verdict: it is sent again at once (resendUnread) while it has fewer than JUDGE_HEAT_MAX_SENDS sends, each unread send
 * then one of its spares (`faulted`), never scored, and the call decided by the first verdict to arrive as ever; not on
 * an aborted run, nor once the run has ended for any reason (one that ends unread while the end drains settles as
 * faulted, left for the next attempt), nor past the room a backup needs in the heat's ledger. A call whose every send
 * faulted settles on its newest send's error, each earlier fault answered by the send after it: a third unread send
 * faults the call with its own error, and a resend refused before any byte (JudgeCallFault.unseen) hands `take` that
 * fault, which the heat's one fault re-send may answer.
 *
 * True when every planned call is kept; false when `take` stopped the heat. Before it returns or throws (a `take` that
 * throws, an abort, or a JudgeHeatError when the calls kept are not the heat's), every send in flight has settled, its
 * spend on the heat's meter, and no timer is left armed.
 *
 * A setup that is no judge heat's (a contender round's: JudgeHeatSendSetupT) comes with its own `schedule` and
 * `callsTotal`, the only readers of the rest of it; the run is otherwise the same, call for call.
 */
export async function sendJudgeHeatCalls(o: JudgeHeatCallsRun): Promise<boolean>;
export async function sendJudgeHeatCalls<S extends JudgeHeatSendSetupT>(o: JudgeHeatCallsRun<S> & Required<Pick<JudgeHeatCallsRun<S>, 'schedule' | 'callsTotal'>>): Promise<boolean>;
export async function sendJudgeHeatCalls(o: JudgeHeatCallsRun<JudgeHeatSendSetupT>): Promise<boolean> {
  const jh = await import('./judge-heat.ts');
  const { JudgeCallFault, JUDGE_MARGIN_MAX, JUDGE_MARGIN_MIN } = await import('./judge-call.ts');
  const { judgeBackupDue, judgeBackupThresholdMs, judgeCallOutcome } = await import('./judge-backup.ts');
  const { calls, signal } = o;
  // Each planned call's role (`role`), counted by its send alone: none without the hook, or when it throws.
  const roleOf = (p: JudgePlannedCallT): JudgeCallRole | undefined => {
    if (o.role === undefined) return undefined;
    try {
      return o.role(p);
    } catch {
      return undefined;
    }
  };
  // An adaptive width (`widen`: JudgeHeatWiden), its numbers held to whole ones; null, a rule that does not read.
  const widen = o.widen === undefined || o.widen === null ? null : judgeHeatWidenRead(o.widen);
  // The width the run starts from, and the pushback's narrowed width (JUDGE_PUSHBACK_FLOOR; `follow` lowers and restores
  // it); with `widen`, the most it grows to.
  const start = Number.isSafeInteger(o.concurrency) && o.concurrency > 1 ? o.concurrency : 1;
  const ceiling = widen === null ? start : widen.ceiling;
  let width = Math.min(start, ceiling);
  // The width in force: the one place the primary fill and the backup room read it.
  const widthNow = (): number => width;
  const rule = o.backup ?? null;
  const log = o.log ?? ((line: string) => console.log(line));
  let clock: JudgeHeatClock;
  if (o.clock !== undefined) clock = o.clock;
  else {
    const timers = await import('node:timers/promises');
    clock = { now: () => Date.now(), sleep: (ms, sig) => timers.setTimeout(ms, undefined, sig === undefined ? undefined : { signal: sig }) };
  }
  const named = namedJudgeAgent(o.setup.agent);
  if (named === null && o.setup.judges === undefined) throw new jh.JudgeHeatError(JUDGE_NAMES_NO_MODEL);
  // The model the forms memo is read and noted under: none on a heat that lists its judges (a pool heat notes each judge's).
  const model = o.setup.judges === undefined ? named!.model : null;
  // With no `callsTotal` (nor `schedule`) the setup is a judge heat's (the overloads).
  const callsTotal = o.callsTotal ?? jh.judgeHeatPlannedCalls(o.setup as JudgeHeatSetupT);
  const maxSends = rule === null ? 1 : Math.max(1, Math.min(rule.maxSends, jh.JUDGE_HEAT_MAX_SENDS));
  // The heat's seat in the judge pool, and its share as this turn read it.
  const seat = o.seat ?? null;
  let share = Number.POSITIVE_INFINITY;
  // A backup takes room a primary would not: primaries fill the width in force, backups up to a quarter more. With a
  // seat, every send in flight counts against min(width, share), and never fewer than one may fly; with a hard seat (a
  // router seat) against min(width, its share read as the send starts), 0 sending none.
  const hard = seat !== null && seat.hard === true;
  const hardShare = (): number => {
    try {
      const n = seat!.share();
      return typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
    } catch {
      return 0;
    }
  };
  const sendCap = (): number => (seat === null ? widthNow() + Math.ceil(widthNow() / 4) : hard ? Math.min(widthNow(), hardShare()) : Math.max(1, Math.min(widthNow(), share)));
  // The default planner: a screened final keeps its steps (each Swiss round's pairing, racing epoch and the playoff)
  // between its plans (judge-heat.ts judgeHeatScheduleMemo), so a plan a batch computes only the step the batch's last
  // call settled, in this thread; any other format refits every Swiss round so far (0.1-0.2 s of CPU at 2,500 members),
  // planned off this thread past a small heat's size (judge-heat-tasks.ts judgeHeatScheduleFor).
  const memo = jh.judgeHeatScheduleMemo();
  // (A panel final's v5 schedule and a dealt final's v6 are a screened final's: on the memo, as v4's.)
  const offThread = o.schedule === undefined && !jh.judgeHeatScreenedFormat(o.setup.format) ? (await import('./judge-heat-tasks.ts')).judgeHeatScheduleFor : null;
  const schedule =
    o.schedule ??
    ((setup: JudgeHeatSendSetupT, settled: readonly JudgeSettledCallT[]): JudgeHeatScheduleT | Promise<JudgeHeatScheduleT> =>
      offThread !== null ? offThread(setup as JudgeHeatSetupT, settled) : jh.judgeHeatSchedule(setup as JudgeHeatSetupT, settled, memo));
  const plan = async (): Promise<JudgePlannedCallT[]> => {
    const s = await schedule(o.setup, calls);
    if (s.issue !== null) throw new jh.JudgeHeatError(`the calls made are not the heat's: ${s.issue}`);
    return s.planned;
  };
  // Whether kept call i is surely the one planned at its place, as judgeHeatSchedule checks it: the same stage, round,
  // pair and slot order, and a margin as the setup's format records one (its callFormatIssue). False on any doubt: the
  // heat is then planned again, which throws the schedule's own issue when there is one.
  const keptAsPlanned = (i: number): boolean => {
    const c = calls[i];
    const p = planned[i];
    if (c === undefined || p === undefined) return false;
    if (c.stage !== p.stage || c.round !== p.round || c.a !== p.a || c.b !== p.b || c.slot_order !== p.slot_order) return false;
    const m: unknown = c.margin;
    if (o.setup.format === jh.JUDGE_HEAT_FORMAT_V1) return m === undefined;
    if (c.verdict === null) return m === null;
    return typeof m === 'number' && Number.isSafeInteger(m) && m >= JUDGE_MARGIN_MIN && m <= JUDGE_MARGIN_MAX;
  };
  let planned = await plan();
  // The batches: the run of planned calls each planning added (a resumed attempt's first, the calls it has still to settle).
  const batches: { start: number; size: number }[] = [{ start: calls.length, size: Math.max(0, planned.length - calls.length) }];
  const batchOf = (i: number): { start: number; size: number } => {
    for (let k = batches.length - 1; k >= 0; k--) if (batches[k]!.start <= i) return batches[k]!;
    return batches[0]!;
  };

  // One send of a call: its own abort, when it went out, and how it ended (null while it flies).
  interface Send {
    n: number;
    ctl: AbortController;
    sentAt: number;
    /** When it went out, as `flying` tells it (`now`, else the clock). */
    wentAt: Date;
    /** Aborted by this run because another send decided its call: never a fault of the call. */
    cancelled: boolean;
    end: { ok: true; answer: JudgeCallResult; at: number } | { ok: false; err: unknown; at: number } | null;
    done: Promise<void>;
  }
  // A call with a send out: its sends in send order, the deciding send once one answered with a verdict, and how many
  // times this run sent the call afresh before (`take`'s 'again'), its sends numbered from 0 each time.
  interface OpenCall {
    sends: Send[];
    decided: number | null;
    again: number;
  }
  // The next planned call not yet sent; the calls sent and not yet settled, and those settled but not yet taken, by their place.
  let next = calls.length;
  const open = new Map<number, OpenCall>();
  const sentAfresh = new Map<number, number>();
  const settled = new Map<number, { sent: JudgeSentT; spares: JudgeHeatSpareT[] }>();
  // The answers among them as `report` lists them (JudgeHeatProgressT.ahead: each settled with an answer at a place
  // planned), kept in place order as calls settle and are taken, an insert where each belongs, never a sort; and what
  // moved in it since the last report: all of it kept only with a hook to tell.
  const listing = o.progress !== undefined;
  const listed: JudgeHeatAheadItemT[] = [];
  const listedAdded = new Map<number, JudgeHeatAheadItemT>();
  const listedLeft = new Set<number>();
  const listedPlaceOf = (index: number): number => {
    let lo = 0;
    let hi = listed.length;
    if (hi > 0 && listed[hi - 1]!.index < index) return hi;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (listed[mid]!.index < index) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const unlist = (index: number): void => {
    if (!listing) return;
    const at = listedPlaceOf(index);
    if (at >= listed.length || listed[at]!.index !== index) return;
    listed.splice(at, 1);
    listedAdded.delete(index);
    listedLeft.add(index);
  };
  // The call settled at `index` is `s` (settled.set's): listed when it answered at a place planned.
  const listSettled = (index: number, s: { sent: JudgeSentT }): void => {
    if (!listing) return;
    unlist(index);
    if (!s.sent.ok || planned[index] === undefined) return;
    const item: JudgeHeatAheadItemT = { index, planned: planned[index]!, answer: s.sent.answer };
    listed.splice(listedPlaceOf(index), 0, item);
    listedAdded.set(index, item);
  };
  // Planned afresh: every place listed again against the new plan (once a batch, when what is settled ahead is most often nothing).
  const relist = (): void => {
    if (!listing) return;
    for (const x of listed) {
      listedAdded.delete(x.index);
      listedLeft.add(x.index);
    }
    listed.length = 0;
    for (const [index, s] of [...settled].sort(([a], [b]) => a - b)) listSettled(index, s);
  };
  // Every change to `settled` goes through these two, which keep the list and how many settled calls are faults (what
  // `faultAhead` asks at a take, counted rather than read over every settled call).
  let settledFaults = 0;
  const settle = (index: number, s: { sent: JudgeSentT; spares: JudgeHeatSpareT[] }): void => {
    if (settled.get(index)?.sent.ok === false) settledFaults--;
    settled.set(index, s);
    if (!s.sent.ok) settledFaults++;
    listSettled(index, s);
  };
  const unsettle = (index: number): void => {
    const was = settled.get(index);
    if (was === undefined) return;
    if (!was.sent.ok) settledFaults--;
    settled.delete(index);
    unlist(index);
  };
  const live = new Set<Send>();
  const ended = new Set<number>();
  let taken = 0;
  // This attempt's counters (the rule's budget and threshold).
  let primariesSent = 0;
  let backupsSent = 0;
  const answeredMs: number[] = [];
  const aborted = (): boolean => signal?.aborted === true;
  // A hard seat's wait for a seat (each beat) ends at the heat's signal, at its grader's drain (`drain`) and at its
  // seat wait's bound (`seatWait`).
  const waitEnds = [signal, o.drain, o.seatWait].filter((x): x is AbortSignal => x !== undefined);
  const hardWait = waitEnds.length === 0 ? undefined : waitEnds.length === 1 ? waitEnds[0] : AbortSignal.any(waitEnds);
  const ahead = (): JudgeSentT[] => [...settled.values()].map((s) => s.sent);
  const alone = (): boolean => taken === 0 && forcedForms(o.heat.forms()) && (model === null || o.formsSeen?.has(model) !== true);
  const said = new Set<string>();
  const sayOnce = (kind: string, line: string): void => {
    if (said.has(kind)) return;
    said.add(kind);
    log(line);
  };
  const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

  // The pool's pushback (JUDGE_PUSHBACK_FLOOR): the heat's count as last read, when backups may go out again, and since
  // when the narrowed width has been quiet. A count that does not read is no pushback.
  const floor = Math.min(JUDGE_PUSHBACK_FLOOR, ceiling);
  const pushbacksNow = (fallback: number): number => {
    try {
      const n = o.heat.pushbacks?.() ?? fallback;
      return Number.isFinite(n) ? n : fallback;
    } catch (err) {
      sayOnce('pushbacks', `judge heat: the heat's pushback count threw (${messageOf(err)}): read as none`);
      return fallback;
    }
  };
  let pushbacks = pushbacksNow(0);
  let backupsFrom = -Infinity;
  let quietFrom = 0;
  // With `widen`: the refusals the sends' faults named since the last turn (judgeSendPushbackOf), and when the width
  // next takes a step should no pushback come first.
  const faultPushbacks: string[] = [];
  let growAt = widen === null ? Infinity : clock.now() + widen.stepMs;
  let calmFrom = clock.now();
  // Whether no pushback has come yet: the width doubles each quiet step until one does (JUDGE_FINAL_WIDTH_STEP_MS).
  let slowStart = true;
  // When the adaptive width last halved: it halves at most once a rule.stepMs.
  let halvedAt = -Infinity;
  // With `widen`: the sends settled, newest last, each a counted one's words and kind (a stalled one,
  // JUDGE_FINAL_WIDTH_STALL_SHARE, or a runaway, JUDGE_FINAL_WIDTH_RUNAWAY_SHARE) or null (one a halving counted is null
  // from then on), at most the last JUDGE_FINAL_WIDTH_STALL_WINDOW read; how many have settled in all; the stalled and
  // runaway sends no halving or line has counted yet, and when that line was last said.
  const settledKinds: ({ words: string; runaway: boolean } | null)[] = [];
  let settledAll = 0;
  let stalledUnsaid = 0;
  let runawayUnsaid = 0;
  let stalledSaidAt = clock.now();
  const budgetWords = widen === null ? '' : (await import('../server/openrouter-judge.ts')).OPENROUTER_IN_FLIGHT_BUDGET;
  const noteSettled = (counted: { words: string; runaway: boolean } | null): void => {
    settledKinds.push(counted);
    settledAll++;
    if (settledKinds.length >= 2 * JUDGE_FINAL_WIDTH_STALL_WINDOW) settledKinds.splice(0, settledKinds.length - JUDGE_FINAL_WIDTH_STALL_WINDOW);
  };
  const noteAnswer = (s: Send): void => {
    if (widen === null || s.cancelled || aborted()) return;
    noteSettled(null);
  };
  const noteFault = (s: Send, err: unknown): void => {
    if (widen === null || s.cancelled || aborted()) return;
    const kind = judgeSendPushbackOf(err, JudgeCallFault, budgetWords);
    noteSettled(kind !== null && (kind.stalled || kind.runaway) ? { words: kind.words, runaway: kind.runaway } : null);
    if (kind === null) return;
    if (kind.runaway) runawayUnsaid++;
    else if (kind.stalled) stalledUnsaid++;
    else faultPushbacks.push(kind.words);
  };
  // The adaptive width's turn (`widen`): any refusal since the last, or stalled or runaway answers past their share of the
  // last settled answers, halves it and holds it; else it doubles (before the first pushback) or takes a step each quiet stepMs.
  const followWiden = (rule: JudgeHeatWiden): void => {
    const seen = pushbacksNow(pushbacks);
    const now = clock.now();
    const from = Math.max(0, settledKinds.length - JUDGE_FINAL_WIDTH_STALL_WINDOW);
    const settledIn = settledKinds.length - from;
    const stalled: string[] = [];
    const runaways: string[] = [];
    for (let k = from; k < settledKinds.length; k++) {
      const counted = settledKinds[k];
      if (counted !== null && counted !== undefined) (counted.runaway ? runaways : stalled).push(counted.words);
    }
    const sampled = settledAll >= JUDGE_FINAL_WIDTH_STALL_SAMPLE_MIN;
    const stallsPush = sampled && stalled.length >= JUDGE_FINAL_WIDTH_STALL_LEAST && stalled.length > JUDGE_FINAL_WIDTH_STALL_SHARE * settledIn;
    const runawaysPush = sampled && runaways.length >= JUDGE_FINAL_WIDTH_STALL_LEAST && runaways.length > JUDGE_FINAL_WIDTH_RUNAWAY_SHARE * settledIn;
    if (seen > pushbacks || faultPushbacks.length > 0 || stallsPush || runawaysPush) {
      const shareWords = [
        ...(stallsPush ? [`${stalled.length} stalled answers of the last ${settledIn} settled: ${[...new Set(stalled)].join(', ')}`] : []),
        ...(runawaysPush ? [`${runaways.length} runaway answers of the last ${settledIn} settled: ${[...new Set(runaways)].join(', ')}`] : []),
      ];
      const kinds = [...(seen > pushbacks ? [`${seen - pushbacks} rate-limited re-send${seen - pushbacks === 1 ? '' : 's'}`] : []), ...faultPushbacks, ...shareWords];
      pushbacks = Math.max(pushbacks, seen);
      faultPushbacks.length = 0;
      if (stallsPush || runawaysPush) {
        // Counted once: they stay settled answers, no longer stalled or runaway ones (only the kind that halved).
        for (let k = from; k < settledKinds.length; k++) {
          const counted = settledKinds[k];
          if (counted !== null && counted !== undefined && (counted.runaway ? runawaysPush : stallsPush)) settledKinds[k] = null;
        }
        if (stallsPush) stalledUnsaid = 0;
        if (runawaysPush) runawayUnsaid = 0;
      }
      backupsFrom = now + JUDGE_PUSHBACK_HOLD_MS;
      growAt = now + rule.holdMs;
      calmFrom = now;
      slowStart = false;
      // Halved once a step: a pushback within rule.stepMs of the last halving answers a send made at the old width
      // (a burst of refusals from 384 in flight comes over many turns), so it holds the width and halves no further.
      if (now - halvedAt < rule.stepMs) return;
      const was = width;
      width = Math.min(width, Math.max(rule.floor, Math.floor(width / 2)));
      if (width < was) {
        halvedAt = now;
        log(`judge heat: the judge's upstream pushed back (${kinds.join(', ')}): ${width} calls in flight at most, down from ${was}, held there ${rule.holdMs / 1_000} s before it widens again`);
      }
      return;
    }
    if ((stalledUnsaid > 0 || runawayUnsaid > 0) && now - stalledSaidAt >= JUDGE_FINAL_WIDTH_STALL_SAID_MS) {
      // Each kind in its own words: a stalled answer against the stall share, a runaway against its own.
      const unsaid = [
        ...(stalledUnsaid > 0 ? [`${stalledUnsaid} stalled answer${stalledUnsaid === 1 ? '' : 's'} (left unread or timed out)`] : []),
        ...(runawayUnsaid > 0 ? [`${runawayUnsaid} runaway answer${runawayUnsaid === 1 ? '' : 's'} (cut at the answer bound while streaming)`] : []),
      ];
      const stallShare = `${JUDGE_FINAL_WIDTH_STALL_SHARE * 100}% and ${JUDGE_FINAL_WIDTH_STALL_LEAST}`;
      const runawayShare = `${JUDGE_FINAL_WIDTH_RUNAWAY_SHARE * 100}% and ${JUDGE_FINAL_WIDTH_STALL_LEAST}`;
      const both = stalledUnsaid > 0 && runawayUnsaid > 0;
      const counts = both ? `${stalled.length} stalled and ${runaways.length} runaway` : `${stalledUnsaid > 0 ? stalled.length : runaways.length}`;
      const under = both ? `the ${stallShare} (stalled) and the ${runawayShare} (runaway)` : `the ${stalledUnsaid > 0 ? stallShare : runawayShare}`;
      log(
        `judge heat: ${unsaid.join(' and ')} since the last such line did not narrow the width: ${counts} of the last ${settledIn} answers settled, ${sampled ? `under ${under} that would` : `fewer than the ${JUDGE_FINAL_WIDTH_STALL_SAMPLE_MIN} settled answers a share is read over`}`,
      );
      stalledUnsaid = 0;
      runawayUnsaid = 0;
      stalledSaidAt = now;
    }
    if (width >= ceiling || now < growAt) return;
    const steps = 1 + Math.floor((now - growAt) / rule.stepMs);
    const was = width;
    // Doubling until the first pushback (slow start), a step each quiet spell after.
    width = slowStart ? Math.min(ceiling, width * 2 ** Math.min(steps, 16)) : Math.min(ceiling, width + steps * rule.step);
    growAt += steps * rule.stepMs;
    log(`judge heat: no pushback for ${Math.round((now - calmFrom) / 1_000)} s: ${width} calls in flight at most, up from ${was} (its ceiling ${ceiling})`);
  };
  // Each turn: a count risen halves the width in force and holds backups; a width narrowed widens a step a quiet spell.
  const follow = (): void => {
    if (widen !== null) {
      followWiden(widen);
      return;
    }
    const seen = pushbacksNow(pushbacks);
    if (seen > pushbacks) {
      pushbacks = seen;
      const now = clock.now();
      backupsFrom = now + JUDGE_PUSHBACK_HOLD_MS;
      quietFrom = now;
      const was = width;
      width = Math.max(floor, Math.floor(width / 2));
      if (width < was) log(`judge heat: the judge's upstream pushed back (${seen} rate-limited re-sends so far): ${width} calls in flight at most, down from ${was}, and no backup for ${JUDGE_PUSHBACK_HOLD_MS / 1_000} s`);
      return;
    }
    if (width >= ceiling) return;
    const steps = Math.floor((clock.now() - quietFrom) / JUDGE_PUSHBACK_QUIET_MS);
    if (steps <= 0) return;
    width = Math.min(ceiling, width + steps * JUDGE_PUSHBACK_STEP);
    quietFrom += steps * JUDGE_PUSHBACK_QUIET_MS;
  };

  // The wall time a send went out at, as `flying` tells it: `now`, else the clock's (a `now` that throws or answers no
  // time is the clock's).
  const wallNow = (at: number): Date => {
    if (o.now !== undefined) {
      try {
        const d = o.now();
        if (d instanceof Date && Number.isFinite(d.getTime())) return d;
      } catch {
        // Reporting only: the clock's time stands in.
      }
    }
    return new Date(at);
  };
  // The sends the heat could have in flight now (the seat's want): its calls in hand not yet settled, and as many
  // backups of them as the rule's budget still allows (the sender's doc comment).
  const wantNow = (): number => {
    const unsettled = Math.max(0, planned.length - calls.length - settled.size);
    if (unsettled === 0) return 0;
    if (alone()) return 1;
    let spare = 0;
    if (rule !== null) {
      const allowed = Math.max(rule.budgetMin, Math.ceil(rule.budgetShare * primariesSent)) - backupsSent;
      spare = Number.isFinite(allowed) ? Math.max(0, allowed) : 0;
    }
    return Math.min(widthNow(), unsettled + Math.min(unsettled * (maxSends - 1), spare));
  };
  // The seat told the sends in flight (for the other seats' bound: judgePoolAllowance), written at its next refresh.
  const seatFlying = (): void => {
    if (seat === null || seat.flying === undefined) return;
    try {
      seat.flying(live.size);
    } catch (err) {
      sayOnce('seat', `judge heat: its seat in the judge pool threw (${messageOf(err)}): its width alone bounds it`);
    }
  };
  // Each turn: the seat told the heat's want and its sends in flight and ticked, and its share read; a seat that throws is the width's.
  const seatTurn = (): void => {
    if (seat === null) return;
    try {
      seat.want(wantNow());
      seat.flying?.(live.size);
      seat.tick();
      const n = seat.share();
      share = typeof n === 'number' && !Number.isNaN(n) ? n : widthNow();
    } catch (err) {
      sayOnce('seat', `judge heat: its seat in the judge pool threw (${messageOf(err)}): its width alone bounds it`);
      share = widthNow();
    }
  };
  // The calls in flight as last told to `flying`: each planned place and when its newest send went out.
  let told: { i: number; at: number }[] = [];
  const tellFlying = (): void => {
    if (o.flying === undefined) return;
    const now: { i: number; at: Date }[] = [];
    for (const [i, c] of [...open].sort(([a], [b]) => a - b)) {
      if (c.decided !== null || !c.sends.some((s) => s.end === null)) continue;
      now.push({ i, at: c.sends[c.sends.length - 1]!.wentAt });
    }
    if (now.length === told.length && now.every((x, k) => x.i === told[k]!.i && x.at.getTime() === told[k]!.at)) return;
    told = now.map((x) => ({ i: x.i, at: x.at.getTime() }));
    try {
      o.flying(now.map((x) => ({ planned: planned[x.i]!, at: new Date(x.at.getTime()) })));
    } catch {
      // Reporting only: what it throws is dropped.
    }
  };

  // The turn waiting for a send to end (waitForSends), woken by the send that does: one waiter, where a race over every
  // send in flight each turn left each send a reaction for every turn it flew (128 in flight, ~20 turns a second).
  let sendEnded: (() => void) | null = null;
  const wakeOnEnd = (): void => {
    const wake = sendEnded;
    sendEnded = null;
    wake?.();
  };
  // Each send as it ends, told to `sent` (reporting only: a throw is dropped).
  const tellSent = (i: number, c: OpenCall, s: Send, outcome: JudgeSendOutcomeT, requestsMs: readonly number[] | undefined): void => {
    if (o.sent === undefined || s.end === null) return;
    const times = requestsMs?.filter((ms) => Number.isFinite(ms) && ms >= 0).map((ms) => Math.round(ms));
    try {
      o.sent({ call: i, send: s.n, ...(c.again === 0 ? {} : { again: c.again }), answer_ms: Math.max(0, Math.round(s.end.at - s.sentAt)), ...(times === undefined || times.length === 0 ? {} : { requests_ms: times }), outcome });
    } catch {
      // Reporting only: what it throws is dropped.
    }
  };
  const sendOne = (i: number, c: OpenCall): void => {
    const p = planned[i]!;
    const [first, second] = p.slot_order === 'ab' ? [p.a, p.b] : [p.b, p.a];
    const ctl = new AbortController();
    // Without a rule nothing is ever cancelled: the heat's own signal, as before backups.
    const opts = rule === null ? (signal === undefined ? {} : { signal }) : { signal: signal === undefined ? ctl.signal : AbortSignal.any([signal, ctl.signal]) };
    const sentAt = clock.now();
    const s: Send = { n: c.sends.length, ctl, sentAt, wentAt: wallNow(sentAt), cancelled: false, end: null, done: Promise.resolve() };
    let call: Promise<JudgeCallResult>;
    try {
      // A heat on a plan's judges sends each game to the judge its schedule dealt (planned `judge`); none, today's call.
      // Its role (`role`: the part of judging it serves) is counted by its send alone; none, the count's 'other'.
      // A refusal's wait is slept inside the call, under the run's gate on its re-sends (`resendsOf`).
      const role = roleOf(p);
      call = o.heat.call(first, second, { ...opts, ...(p.judge === undefined ? {} : { judge: p.judge }), ...(role === undefined ? {} : { role }), resends: resendsOf(i) });
    } catch (err) {
      call = Promise.reject(err);
    }
    s.done = call.then(
      (answer) => {
        const at = clock.now();
        s.end = { ok: true, answer, at };
        answeredMs.push(Math.max(0, at - s.sentAt));
        noteAnswer(s);
        const t = answer.attempts[0];
        if (t !== undefined && (t.form === 'answer' || t.form === 'tool') && t.status === 200) {
          try {
            if (model !== null) o.formsSeen?.note(model);
          } catch (err) {
            sayOnce('forms', `judge heat: the forms memo did not take a note (${messageOf(err)})`);
          }
        }
        tellSent(i, c, s, answer.verdict === null ? 'no_verdict' : 'answered', answer.timings?.map((x) => x.total_ms));
        live.delete(s);
        ended.add(i);
        wakeOnEnd();
      },
      (err: unknown) => {
        s.end = { ok: false, err, at: clock.now() };
        noteFault(s, err);
        if (s.n > 0 && !s.cancelled && !(err instanceof JudgeCallFault)) log(`judge heat: backup ${s.n} of call ${i + 1} threw (${messageOf(err)}): it ends faulted`);
        const timing = err instanceof JudgeCallFault ? err.timing : null;
        tellSent(i, c, s, judgeSendFaultOutcome(err, s.cancelled), timing === null ? undefined : [timing.total_ms]);
        live.delete(s);
        ended.add(i);
        wakeOnEnd();
      },
    );
    c.sends.push(s);
    live.add(s);
    // A hard seat is told each send as it starts, so a seat it gives back is never one a send holds.
    if (hard) seatFlying();
  };
  // Whether the run has ended, for any reason (a `take` that stopped it or threw, an abort, the last call kept): set as
  // the end begins, before the sends still in flight are drained. From then nothing more is sent.
  let over = false;
  // Aborted as the run's end begins (with `over`): a call waiting out a refusal then ends at once, unsent.
  const runEnd = new AbortController();
  // The run's gate on call i's re-sends after a wait (judge-call.ts JudgeResendGate): shut once the run is over or
  // aborted, or once the calls settled ahead of it that were planned before it doom the attempt (`doomed` over them
  // alone: the run then stops at or before one of them, so this call's answer would never be taken, and is never asked for).
  const resendsOf = (i: number): { signal: AbortSignal; open: () => boolean } => ({
    signal: runEnd.signal,
    open: () => {
      if (over || aborted()) return false;
      const before: JudgeSentT[] = [];
      for (const [k, s] of settled) if (k < i) before.push(s.sent);
      return !o.doomed(before);
    },
  });
  // A call whose every send ended on an answer begun and left unread (judge-call.ts JudgeCallFault.unread): no verdict
  // was read, so nothing is chosen between two (judge-heat.mdc: one decision a call, the first verdict to arrive). It is
  // sent again at once while it has fewer than jh.JUDGE_HEAT_MAX_SENDS sends (judge-call.ts JUDGE_PAIR_SENDS_MAX, the
  // same three: its first resend held to the heat's answer bound, its last not), each unread send kept as a faulted
  // spare once the call settles; not when the run is aborted or has ended (an answer that ends unread while the end
  // drains settles as faulted, kept nowhere, and the next attempt sends its call: a send from a run that is over is
  // billed and its answer kept by nothing), or when the heat's ledger keeps no room for it beside every call still to
  // send and the fault re-send (a backup's bound), asked the same for each resend. True when sent.
  const resendUnread = (i: number, c: OpenCall): boolean => {
    if (c.sends.length === 0 || c.sends.length >= jh.JUDGE_HEAT_MAX_SENDS || aborted()) return false;
    if (!c.sends.every((s) => s.end !== null && !s.end.ok && s.end.err instanceof JudgeCallFault && s.end.err.unread)) return false;
    const e = c.sends[c.sends.length - 1]!.end;
    if (e === null || e.ok) return false;
    const again = c.sends.length > 1 ? ' again' : '';
    if (over) {
      log(`judge heat: call ${i + 1}'s answer ended unread${again} (${messageOf(e.err)}) after the run had ended: it is not sent again in this attempt, and the next attempt sends it`);
      return false;
    }
    if ((o.heat.requestsLeft?.() ?? Number.POSITIVE_INFINITY) < jh.JUDGE_CALL_MAX_ATTEMPTS * (1 + Math.max(0, callsTotal - next)) + (o.reserveRequests?.() ?? 0)) {
      log(`judge heat: call ${i + 1}'s answer ended unread${again} (${messageOf(e.err)}), and the heat's ledger keeps no room to send it ${c.sends.length > 1 ? 'a third time' : 'once more'}: it faults`);
      return false;
    }
    log(
      c.sends.length === 1
        ? `judge heat: call ${i + 1}'s answer ended unread (${messageOf(e.err)}): no verdict was read, so it is sent once more, the unread send kept as its spare`
        : `judge heat: call ${i + 1}'s answer ended unread again (${messageOf(e.err)}): no verdict was read, so it is sent a third and last time, not held to the bound, the unread sends kept as its spares`,
    );
    sendOne(i, c);
    return true;
  };
  const sendPrimary = (i: number): void => {
    const again = sentAfresh.get(i) ?? 0;
    sentAfresh.set(i, again + 1);
    const c: OpenCall = { sends: [], decided: null, again };
    open.set(i, c);
    primariesSent++;
    sendOne(i, c);
  };

  // What a send ended on, as the rule reads it.
  const stateOf = (s: Send): JudgeSendState =>
    s.end === null ? { state: 'flying' } : s.end.ok ? { state: 'answered', verdict: s.end.answer.verdict !== null, atMs: Math.max(0, s.end.at) } : { state: 'faulted' };
  const outcomeOf = (sends: readonly Send[]): JudgeCallOutcome => {
    try {
      return judgeCallOutcome(sends.map(stateOf));
    } catch (err) {
      // The rule cannot fail a heat: the first send's own result, as before backups.
      sayOnce('outcome', `judge heat: the backup rule's outcome threw (${messageOf(err)}): a call is its first send's`);
      const s = stateOf(sends[0]!);
      if (s.state === 'flying') return { kind: 'pending' };
      if (s.state === 'faulted') return { kind: 'fault' };
      return s.verdict ? { kind: 'decided', send: 0 } : { kind: 'invalid', send: 0 };
    }
  };
  // A send that is not its call's decision, as the record keeps it (judge-heat.ts judgeHeatSpareOf); null, said, when it does not hold.
  // `decided` is the send that decided the call, null when none did. A cancelled send's `invalid` says it was cancelled and which
  // send decided (sends numbered as the record's `send`, from 0), never the fault its abort surfaced as (judge-call.ts wraps an
  // aborted fetch as "masq could not be reached": nothing failed).
  const spareOf = (i: number, s: Send, decided: number | null): JudgeHeatSpareT | null => {
    const end = s.end!;
    let how: JudgeSpareEndT;
    let from: JudgeCallResult | { message: string; attempts: readonly JudgeCallResult['attempts'][number][] };
    if (end.ok) {
      how = end.answer.verdict === null ? 'invalid' : 'late';
      from = end.answer;
    } else {
      const message = messageOf(end.err);
      const attempts = end.err instanceof JudgeCallFault ? end.err.attempts : [];
      how = s.cancelled && attempts.length < jh.JUDGE_CALL_MAX_ATTEMPTS && attempts.every((t) => t.invalid !== null) ? 'cancelled' : 'faulted';
      from = { message: how === 'cancelled' ? judgeSendCancelledText(s.n, decided) : message === '' ? 'the send ended with no answer' : message, attempts };
    }
    let spare: JudgeHeatSpareT;
    try {
      spare = jh.judgeHeatSpareOf(i, s.n, s.sentAt, Math.max(s.sentAt, end.at), how, from);
    } catch (err) {
      log(`judge heat: send ${s.n} of call ${i + 1} is kept as no spare (${messageOf(err)}): the call and its decision stand`);
      return null;
    }
    // A send cut unread billed what it generated, which no attempt priced: its generation told for the heat's end to read back.
    const generation = !end.ok && end.err instanceof JudgeCallFault && end.err.unread ? end.err.timing?.generation : null;
    if (o.cut !== undefined && typeof generation === 'string' && generation !== '') {
      try {
        o.cut(spare, generation);
      } catch {
        // Reporting only: what it throws is dropped.
      }
    }
    return spare;
  };
  const finish = (i: number, c: OpenCall, out: Exclude<JudgeCallOutcome, { kind: 'pending' }>): void => {
    open.delete(i);
    if (out.kind === 'fault') {
      // Its newest send's fault (the highest send number that ended faulted): a call is asked again only after an answer
      // never read or a refusal that carried none (judge-heat.mdc), so each earlier send's fault was already answered by
      // the send after it. A send cut unread, then refused before any byte on its resend (unseen), is the resend's fault.
      let e = c.sends[0]!.end!;
      for (let k = c.sends.length - 1; k >= 0; k--) {
        const end = c.sends[k]!.end;
        if (end !== null && !end.ok) {
          e = end;
          break;
        }
      }
      settle(i, { sent: { ok: false, err: e.ok ? new Error('judge heat: a faulted call answered') : e.err }, spares: [] });
      return;
    }
    const e = c.sends[out.send]!.end!;
    const sent: JudgeSentT = e.ok ? { ok: true, answer: e.answer } : { ok: false, err: e.err };
    const spares: JudgeHeatSpareT[] = [];
    for (const s of c.sends) {
      if (s.n === out.send) continue;
      const spare = spareOf(i, s, out.kind === 'decided' ? out.send : null);
      if (spare !== null) spares.push(spare);
    }
    settle(i, { sent, spares });
  };
  // The calls whose sends ended since last looked at: decided (its other sends aborted, the call settled once they end),
  // invalid or a fault (settled), or still pending. True when any call settled.
  const settleEnded = (): boolean => {
    let any = false;
    for (const i of [...ended].sort((a, b) => a - b)) {
      ended.delete(i);
      const c = open.get(i);
      if (c === undefined) continue;
      if (c.decided === null) {
        const out = outcomeOf(c.sends);
        if (out.kind === 'pending') continue;
        if (out.kind !== 'decided') {
          // An answer begun and left unread gave no verdict: its call is sent again, each unread send its spare.
          if (out.kind === 'fault' && resendUnread(i, c)) continue;
          finish(i, c, out);
          any = true;
          continue;
        }
        c.decided = out.send;
        for (const s of c.sends) {
          if (s.end !== null) continue;
          s.cancelled = true;
          s.ctl.abort(new Error(`judge heat: ${judgeSendCancelledText(s.n, out.send)}`));
        }
      }
      if (c.sends.some((s) => s.end === null)) continue;
      finish(i, c, { kind: 'decided', send: c.decided });
      any = true;
    }
    return any;
  };
  const report = (): void => {
    if (o.progress === undefined) return;
    try {
      // the list as it stands (a copy of its places, nothing sorted or mapped), and what moved in it since the last report
      const moved = { added: [...listedAdded.values()], left: [...listedLeft] };
      listedAdded.clear();
      listedLeft.clear();
      const flying = [...open.values()].filter((c) => c.sends.some((s) => s.end === null)).length;
      const batch = batches[batches.length - 1]!;
      o.progress({ taken: calls.length, ahead: listed.slice(), moved, flying, batch: { start: batch.start, size: batch.size } });
    } catch (err) {
      sayOnce('progress', `judge heat: its progress hook threw (${messageOf(err)}): the heat goes on`);
    }
  };
  // Back up every call due (the rule), and say how soon the next could come due: null when none can, or no rule.
  const backUp = (): number | null => {
    if (rule === null || alone() || aborted() || o.doomed(ahead())) return null;
    let thresholdMs: number;
    try {
      thresholdMs = judgeBackupThresholdMs(rule, answeredMs);
    } catch (err) {
      sayOnce('threshold', `judge heat: the backup rule's threshold threw (${messageOf(err)}): no backup now`);
      return null;
    }
    if (backupsSent >= Math.max(rule.budgetMin, Math.ceil(rule.budgetShare * primariesSent))) return null;
    const now = clock.now();
    const counts = new Map<number, { unsettled: number; unsent: number }>();
    const countsOf = (b: { start: number; size: number }): { unsettled: number; unsent: number } => {
      let got = counts.get(b.start);
      if (got === undefined) {
        got = { unsettled: 0, unsent: 0 };
        for (let i = b.start; i < b.start + b.size; i++) {
          if (i >= next) got.unsent++;
          if (i >= calls.length && !settled.has(i)) got.unsettled++;
        }
        counts.set(b.start, got);
      }
      return got;
    };
    let wake: number | null = null;
    for (const [i, c] of [...open].sort(([a], [b]) => a - b)) {
      if (c.decided !== null || c.sends.length >= maxSends || !c.sends.some((s) => s.end === null)) continue;
      const b = batchOf(i);
      const n = countsOf(b);
      const newest = c.sends[c.sends.length - 1]!.sentAt;
      const state = {
        batchSize: b.size,
        batchUnsettled: n.unsettled,
        batchUnsent: n.unsent,
        newestSendAgeMs: Math.max(0, now - newest),
        sends: c.sends.length,
        backupsSent,
        primariesSent,
        thresholdMs,
      };
      let due: boolean;
      try {
        due = judgeBackupDue(rule, state);
      } catch (err) {
        sayOnce('due', `judge heat: the backup rule threw (${messageOf(err)}): no backup now`);
        return null;
      }
      // How old a send of this call must be to come due, as its batch stands now.
      const tail = n.unsent === 0 && n.unsettled <= Math.max(rule.tailMin, Math.ceil(rule.tailShare * b.size));
      const dueAge = tail ? Math.min(thresholdMs, rule.maxAgeMs) : rule.maxAgeMs;
      if (!due) {
        const dueAt = newest + dueAge;
        if (dueAt > now) wake = Math.min(wake ?? Infinity, dueAt - now);
        continue;
      }
      if (live.size >= sendCap()) continue;
      // Held after a pushback: due, and sent once the hold ends should it still be.
      if (now < backupsFrom) {
        wake = Math.min(wake ?? Infinity, backupsFrom - now);
        continue;
      }
      // A heat that keeps no ledger (a hand-made one) is never held back for it.
      if ((o.heat.requestsLeft?.() ?? Number.POSITIVE_INFINITY) < jh.JUDGE_CALL_MAX_ATTEMPTS * (1 + Math.max(0, callsTotal - next)) + (o.reserveRequests?.() ?? 0)) continue;
      backupsSent++;
      sendOne(i, c);
      // Its next send, should it still have no verdict, comes due that much after this one.
      if (c.sends.length < maxSends) wake = Math.min(wake ?? Infinity, dueAge);
      if (backupsSent >= Math.max(rule.budgetMin, Math.ceil(rule.budgetShare * primariesSent))) return null;
    }
    return wake;
  };
  // Wait for a send to end, or, when a backup may come due first, for the wake; the wake's timer cancelled either way.
  const waitForSends = async (wake: number | null): Promise<void> => {
    if (ended.size > 0) return;
    const sends = new Promise<void>((resolve) => {
      sendEnded = resolve;
    });
    if (wake === null) {
      await sends;
      return;
    }
    const nap = new AbortController();
    const slept = clock.sleep(Math.min(JUDGE_BACKUP_WAKE_MAX_MS, Math.max(JUDGE_BACKUP_WAKE_MIN_MS, Math.ceil(wake))), nap.signal).catch(() => undefined);
    try {
      await Promise.race([sends, slept]);
    } finally {
      nap.abort();
      sendEnded = null;
    }
  };

  // With a seat, a call `take` sent again that found no place in flight: it goes out first once one frees.
  let again: number | null = null;
  // The sooner of two wakes (null: none).
  const sooner = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : Math.min(a, b));
  // A call an earlier attempt settled (`earlier`), settled here in its place; null when there is none, or it threw (said once).
  const earlierOf = (i: number): { sent: JudgeSentT; spares: JudgeHeatSpareT[] } | null => {
    if (o.earlier === undefined) return null;
    try {
      return o.earlier(i, planned[i]!);
    } catch (err) {
      sayOnce('earlier', `judge heat: a call an earlier attempt settled could not be taken up (${messageOf(err)}): it is sent`);
      return null;
    }
  };
  // `take` held a call (its 'hold'): nothing more is taken, and the planned calls still to come are sent and settled.
  let holding = false;
  // The calls settled from an earlier attempt's (`earlier`), and how many were taken since this thread last yielded: a
  // round's worth taken back to back is a run of microtasks, so every JUDGE_EARLIER_YIELD_EVERY the loop gets a turn.
  const fromEarlier = new Set<number>();
  let earlierRun = 0;
  // A turn's sends, up to the width in force: what a backup asks to wake for, and whether `doomed` held the planned
  // calls still to send back.
  const fill = (): { wake: number | null; doomed: boolean } => {
    // The head first, then the calls after it: a call sent again goes out before any call planned after it. The
    // width counts calls in flight (each open call has a send out), so a backup takes room a primary would not;
    // the sends in flight stay under sendCap all the same. Without a rule each call is one send: the two agree.
    const room = alone() ? 1 : widthNow();
    const roomy = (): boolean => open.size < room && live.size < sendCap();
    // With a seat a backup due takes a free place before a new primary does.
    let wake = seat === null ? null : backUp();
    if (again !== null && roomy() && !aborted()) {
      sendPrimary(again);
      again = null;
    }
    const doomed = next < planned.length && !aborted() && o.doomed(ahead());
    if (next < planned.length && !aborted() && !doomed) {
      // A call an earlier attempt settled takes no room: it is settled in its place, never sent. A send may abort
      // the attempt (its fetch throws at once): nothing more goes out after it.
      while (next < planned.length && !aborted()) {
        const kept = earlierOf(next);
        if (kept !== null) {
          fromEarlier.add(next);
          settle(next++, kept);
          continue;
        }
        if (!roomy()) break;
        sendPrimary(next++);
      }
    }
    wake = sooner(wake, backUp());
    tellFlying();
    // The sends this turn made, told to the seat: its next refresh writes them for the others.
    seatFlying();
    return { wake, doomed };
  };
  // Whether the last turn's take kept a call: the next settled call is then taken only once the width's room is filled
  // (a backlog settled ahead of the kept calls, taken call by call, would otherwise leave nothing in flight). No such
  // fill while a settled fault waits to be taken (a fault taken may send its call again, 'again', which goes out before
  // any call planned after it), and none (`fillHeld`) once one found the attempt doomed, until the next turn that waits
  // on the sends: `doomed` reads every call kept, so it is read once a fill that sends, never once a take.
  let tookKept = false;
  let fillHeld = false;
  const faultAhead = (): boolean => settledFaults > 0;
  // When the loop last left the turn (a wait on the sends that waited, or a yield): past JUDGE_TAKE_SLICE_MS of turns
  // since, a take yields (setImmediate) before the next turn.
  let sliceFrom = performance.now();
  try {
    for (;;) {
      if (settleEnded()) report();
      tellFlying();
      follow();
      seatTurn();
      const afterKept = tookKept;
      tookKept = false;
      const head = calls.length;
      const got = holding ? undefined : settled.get(head);
      if (got === undefined) {
        fillHeld = false;
        const { wake } = fill();
        if (live.size > 0) {
          // A seat's beat goes on through a long call, and a share that rose is filled: a turn at least every refresh.
          // A wait with no send ended yet leaves the turn (a send's end or a timer wakes it): the slice starts afresh.
          const waits = ended.size === 0;
          await waitForSends(seat === null ? wake : sooner(wake, JUDGE_POOL_REFRESH_MS));
          if (waits) sliceFrom = performance.now();
          continue;
        }
        if (ended.size > 0) continue;
        // A held run ends once nothing it sent is in flight: its calls settled past the held one are `unkept`'s.
        if (holding) return false;
        // The head taken up from an earlier attempt just now: taken next turn.
        if (settled.has(head)) continue;
        if (head >= planned.length) return true;
        // A hard seat with no seat free (every router seat held across graders): nothing flies and nothing may start, so
        // the heat waits a beat for one (its seat's tick each turn), its signal ending the wait; never a floor send.
        if (hard && !aborted() && (again !== null || next < planned.length) && sendCap() === 0) {
          // On a draining grader it waits for none (`drain`): the wait could outlast the drain, and every beat of it
          // keeps the seat's want in the others' shares. The run ends here, its calls kept; the seat is told 0 below.
          if (o.drain?.aborted === true) {
            sayOnce('drain', "judge heat: its grader is draining and no router seat is free: it waits for none here, and ends with the calls it settled kept");
            try {
              o.drained?.();
            } catch {
              // Reporting only: what it throws is dropped.
            }
            return false;
          }
          // Past its seat wait's bound (`seatWait`: other heats have held the seats it wants that long): it waits no more,
          // its calls kept, and its caller plays it elsewhere.
          if (o.seatWait?.aborted === true) {
            sayOnce('seat-wait', 'judge heat: no router seat has been free for it past its bound while other heats hold them: it waits no longer, and ends with the calls it settled kept');
            try {
              o.seatWaited?.();
            } catch {
              // Reporting only: what it throws is dropped.
            }
            return false;
          }
          sayOnce('hard', 'judge heat: no router seat is free (each is held by a send across graders): it waits for one, its signal bounding the wait, and sends nothing meanwhile');
          await clock.sleep(JUDGE_POOL_REFRESH_MS, hardWait).catch(() => undefined);
          sliceFrom = performance.now();
          continue;
        }
        // Nothing in flight and the next call not sent: the attempt was given up between calls.
        if (signal !== undefined && aborted()) throw signal.reason instanceof Error ? signal.reason : new Error('the judge heat was aborted');
        throw new Error(`judge heat: call ${head + 1} is neither sent nor settled, and none is in flight`);
      }
      // The head is settled, and the last take kept a call: the calls planned and not yet sent fill the width's room
      // first, as a turn that waits on the sends fills it, so the sends keep flying while a backlog is taken.
      if (afterKept && !fillHeld && next < planned.length && !aborted() && open.size < (alone() ? 1 : widthNow()) && live.size < sendCap() && !faultAhead()) {
        fillHeld = fill().doomed;
      }
      unsettle(head);
      taken++;
      const took = await o.take(planned[head]!, got.sent, got.spares);
      if (fromEarlier.delete(head) && ++earlierRun >= JUDGE_EARLIER_YIELD_EVERY) {
        earlierRun = 0;
        await new Promise<void>((resolve) => setImmediate(resolve));
        sliceFrom = performance.now();
      } else if (performance.now() - sliceFrom >= JUDGE_TAKE_SLICE_MS) {
        // A backlog taken back to back for a slice: the event loop gets a turn (JUDGE_TAKE_SLICE_MS).
        await new Promise<void>((resolve) => setImmediate(resolve));
        sliceFrom = performance.now();
      }
      if (took === 'stop') return false;
      if (took === 'hold') {
        holding = true;
        report();
        continue;
      }
      if (took === 'again') {
        // With a seat it waits for a place in flight, as a primary does.
        if (seat !== null && live.size >= sendCap()) again = head;
        else sendPrimary(head);
        report();
        continue;
      }
      if (calls.length !== head + 1) throw new Error(`judge heat: call ${head + 1} was taken as kept, and ${calls.length} calls are kept`);
      // The schedule plans more only once every call it planned is kept (a round's games fit, the playoff drawn): until a
      // batch's last call is kept, planning again answers the same calls, so it waits for that call (each plan refits
      // every round so far), the call kept checked against its planned place meanwhile.
      const before = planned.length;
      if (calls.length >= before || !keptAsPlanned(head)) {
        planned = await plan();
        relist();
      }
      if (planned.length > before) batches.push({ start: before, size: planned.length - before });
      tookKept = true;
      report();
    }
  } finally {
    // The run is over: nothing settled from here on is sent again (resendUnread), and a call waiting out a refusal ends
    // at once, unsent (`resendsOf`), so the drain below waits only on requests in flight, never on a wait.
    over = true;
    runEnd.abort(new Error('the heat sends nothing more: its run has ended'));
    // Every call sent settles before the heat goes on to retire its key or keep its partial: none of them is left unmetered.
    while (live.size > 0) await Promise.allSettled([...live].map((s) => s.done));
    // The calls settled with an answer past the calls kept, told once: what a held attempt keeps for the next.
    if (o.unkept !== undefined) {
      try {
        settleEnded();
        const out: JudgeHeatAheadT[] = [];
        for (const [index, s] of [...settled].sort(([a], [b]) => a - b)) {
          if (index >= calls.length && s.sent.ok && planned[index] !== undefined) out.push({ index, planned: planned[index]!, answer: s.sent.answer, spares: s.spares });
        }
        o.unkept(out);
      } catch (err) {
        log(`judge heat: the calls settled past those kept could not be told (${messageOf(err)}): the next attempt sends them again`);
      }
    }
    // Nothing flies now, and the heat wants nothing more of the pool.
    tellFlying();
    if (seat !== null) {
      try {
        seat.want(0);
        seat.flying?.(0);
      } catch (err) {
        sayOnce('seat', `judge heat: its seat in the judge pool threw (${messageOf(err)}): its width alone bounds it`);
      }
    }
  }
}

/**
 * An attempt of a judge heat that ended at its grader's drain with no router seat free (sendJudgeHeat's `drain`): no
 * fault, no failure, nothing written but its partial (kept as an abort keeps it), so neither a retry nor a play
 * afresh on a fallback is owed; its job is handed back to a live grader (server/jobs.ts `a drain's asked hand-back`).
 */
export class JudgeHeatDrained extends Error {
  override readonly name = 'JudgeHeatDrained';
}

/** An opened judge heat's calls to send (sendJudgeHeat). */
export interface JudgeHeatSend {
  /** The heat openJudgeHeat opened, on its own key. */
  heat: JudgeHeat;
  setup: JudgeHeatSetupT;
  judge: Pick<ProgramJudgeT, 'invalid_share_max'>;
  /** The calls kept so far, in the heat's order: each call that settles is pushed onto it. */
  calls: JudgeHeatCallT[];
  /** The heat's partial as it stands, its key saved open on it. */
  partial: JudgeHeatPartialT;
  /**
   * Keep the partial (a resumable heat's store; a local heat's own copy): as calls settle at most once every
   * `saveEvery` (JudgeHeatSaveEvery), and always at the heat's one fault re-send, a stop, an abort or unexpected
   * throw, and its end. Never two at once: each save is awaited before the heat goes on.
   */
  save: (next: JudgeHeatPartialT) => Promise<void>;
  /**
   * How often the partial is kept as calls settle; absent, after every call (a local heat's copy, which a reader
   * watches call by call). A final's heat on the grader passes JUDGE_HEAT_SAVE_EVERY_MS and JUDGE_HEAT_SAVE_EVERY_CALLS
   * (judgeCodeHeat).
   */
  saveEvery?: JudgeHeatSaveEvery;
  say: (line: string) => void;
  /** What a PermanentJobError the heat fails with opens with. */
  what: string;
  /**
   * The queue that runs the heat's job (judgeCodeHeat), `last` when this attempt is the job's last (isLastAttempt). A call
   * its upstream (OpenRouter) answered finally (judge-call.ts JudgeCallFault.final), or a second call the upstream never
   * saw (JudgeCallFault.unseen, after the heat's one re-send), ends the attempt at once, its calls and their
   * spares kept and its key retired: with a queue attempt still to come it throws a plain Error, which the queue retries
   * (server/jobs.ts code-heat: retryDelay 300 s, backoff) from the calls kept; on the last attempt, or with no queue (a
   * local heat), it fails the heat as a PermanentJobError. When the attempt kept a call it did not start with, `handOn`
   * (if given) is asked first to hand the heat on to a fresh job: true, and the attempt ends with no throw and spends
   * none of the queue's attempts, on its last too; false, or a throw (logged), and it ends as above. `why.unread`: the
   * attempt ended on an answer that ended unread (JudgeCallFault.unread, held with an `aside`), which the job handed on
   * to may take up at once (handOnJudgeHeat).
   */
  queue?: { last: boolean; handOn?: (cause: Error, why?: { unread: boolean }) => Promise<boolean> };
  /**
   * Where a final's heat keeps the calls settled past an answer that ended unread (judgeCodeHeat: readJudgeHeatAside on
   * the phase's store). Given with a `queue`, a call whose answer ended unread on its last send too (JudgeCallFault.unread,
   * final on OpenRouter; sendJudgeHeatCalls' resendUnread) is still never sent again in this attempt, but no longer ends it at once: the attempt sends and settles the rest of the calls planned
   * so far (its round: every later round is planned on that call's verdict), keeps none of them past it, saves them here
   * with the calls kept, and ends as a final fault does (handed on, or for the queue). The next attempt sends the unread
   * call again first and takes each saved call in its place unsent (`kept`). Absent: such a fault ends the attempt at
   * once, as every other final fault does.
   */
  aside?: JudgeHeatAside;
  /**
   * Once the key is retired, a failed heat's or a whole one's, before the partial is saved: what masq said (null when
   * a failed heat's retirement did not answer) and what the heat metered (judgeCodeHeat closes the key's file with it).
   */
  onRetired?: (retired: RetiredTrialKey | null, meterMicroUsd: bigint) => Promise<void>;
  /** Aborts the calls in flight; its abort is thrown, never sent again. */
  signal?: AbortSignal;
  /** The most calls in flight at once (default JUDGE_HEAT_CONCURRENCY); with `widen`, where the width starts. */
  concurrency?: number;
  /** An adaptive width (sendJudgeHeatCalls' `widen`; judgeFinalWidenOf: a final's heat wholly on OpenRouter); absent or null, the width is `concurrency`. */
  widen?: JudgeHeatWiden | null;
  /** The backup rule (sendJudgeHeatCalls; grader/judge-backup.ts JUDGE_BACKUP): absent or null, each call is sent once. */
  backup?: JudgeBackupRule | null;
  /** The clock the sends are aged and stamped by (default Date.now and a timer). */
  clock?: JudgeHeatClock;
  /** The models seen answering a forced form (sendJudgeHeatCalls: the first call goes alone only on a model not among them). */
  formsSeen?: JudgeFormsSeen;
  /** The heat's progress after each settle and take (JudgeHeatProgressT); what it throws is swallowed. */
  progress?: (p: JudgeHeatProgressT) => void;
  /** The heat's seat in the judge pool (sendJudgeHeatCalls; openJudgePoolSeat): absent, its width alone bounds it. */
  seat?: Pick<JudgePoolSeat, 'share' | 'want' | 'tick'> & Partial<Pick<JudgePoolSeat, 'flying'>>;
  /**
   * Its grader's drain (server/jobs.ts JobContext.drain; sendJudgeHeatCalls' `drain`): once aborted, a turn that finds no
   * router seat free and nothing in flight ends the attempt as an abort does (its calls, their spares and the calls
   * settled past them kept, its key left open with its meter for the next attempt), throwing JudgeHeatDrained, which
   * no layer reads as a fault: its job asks to be handed back (judgeCodeHeat).
   */
  drain?: AbortSignal;
  /**
   * Reporting only (sendJudgeHeatCalls' flying: a final heat's live document): the calls in flight in planned order, each
   * with when it went out; [] once the last settles. What it throws is logged (once per message) and the heat goes on.
   * Told after each batch sent, each call settled and each call sent again, whenever the list moved; it changes nothing
   * the heat does.
   */
  flying?: (out: { planned: JudgePlannedCallT; at: Date }[]) => void;
  /** The clock `flying` stamps a call sent with (default the wall clock). */
  now?: () => Date;
  /**
   * Each planned call's role (sendJudgeHeatCalls' `role`, counted in makefun_judge_role_* alone): judgeCodeHeat's
   * judgeFinalCallRoleOf on a final, 'dev' on a blind round. Absent: the count's 'other' (grade-local's heats).
   */
  role?: (planned: JudgePlannedCallT) => JudgeCallRole;
  /** Reporting only (sendJudgeHeatCalls' `cut`): each spare of a send cut unread, with its generation, as it is made. */
  cut?: (spare: JudgeHeatSpareT, generation: string) => void;
  /** Reporting only (sendJudgeHeatCalls' `sent`): each send as it ends, timed. */
  sent?: (send: JudgeSendTimedT) => void;
}

/**
 * A final heat's calls settled past an answer that ended unread (JudgeHeatSend.aside): `kept`, those an earlier attempt
 * saved for this one by planned place (readJudgeHeatAside: under this heat's resume key, saved with as many calls kept as
 * this attempt opened with), each taken in its place unsent while it is the planned call there; `save`, keep `ahead` for
 * the next attempt, `at` calls kept beside them.
 */
export interface JudgeHeatAside {
  kept: Map<number, JudgeHeatAheadT>;
  save(at: number, ahead: readonly JudgeHeatAheadT[]): Promise<void>;
}

/**
 * Whether a heat's judgeHeatPlannedCalls is an upper bound on its calls rather than their count: a screened final's
 * (v4: its race makes as many as its results ask for; a panel final's v5 and a dealt final's v6 likewise), and a
 * ladder heat's with money-place scrutiny (its extra rounds played only when its entry reaches the line). Such a heat is done at its schedule's
 * `complete`, never at a count.
 */
export function judgeHeatCallsBounded(setup: Pick<JudgeHeatSetupT, 'format' | 'ladder'>): boolean {
  return setup.format === 'agent-fun/judge-heat/v4' || setup.format === 'agent-fun/judge-heat/v5' || setup.format === 'agent-fun/judge-heat/v6' || (setup.ladder !== undefined && 'scrutiny' in setup.ladder && setup.ladder.scrutiny !== undefined);
}

/**
 * The most calls a bounded heat (judgeHeatCallsBounded) can still come to once `kept` are kept, never more than `bound`
 * (judgeHeatPlannedCalls): grader/judge-heat.ts judgeHeatScheduleCeiling over its schedule (`jh`'s judgeHeatSchedule,
 * on `memo`), the arithmetic kept there beside the screened final's schedule it mirrors. It never rises as more calls
 * are kept. `shortlist` is the screened final's F2 members (min(S, field), as judgeHeatPlannedCalls counts them), null
 * on any other heat; read only when needed.
 */
export function judgeHeatCallsCeiling(
  jh: Pick<typeof import('./judge-heat.ts'), 'judgeHeatSchedule'>,
  setup: JudgeHeatSetupT,
  kept: readonly JudgeSettledCallT[],
  memo: ReturnType<(typeof import('./judge-heat.ts'))['judgeHeatScheduleMemo']>,
  bound: number,
  shortlist: () => number | null,
): number {
  return judgeHeatScheduleCeiling(setup, jh.judgeHeatSchedule(setup, kept, memo), bound, shortlist);
}

/**
 * A heat's invalid-share stop (sendJudgeHeat's, the provisional heat's): `over(kept, invalid, made)`, with `made` of
 * the heat's calls settled (those `kept`, and any settled past them) and `invalid` of those with no verdict, is the most
 * calls the heat can come to when that share is over `max` (judge.invalid_share_max) whatever the calls still to come
 * answer, and null while an outcome of them can keep it within. A heat of a fixed count (v1 to v3, a ladder heat with no
 * scrutiny) is judged over judgeHeatPlannedCalls, as it always was. A bounded heat's (judgeHeatCallsBounded) record is
 * held to the calls it makes (judge-heat.ts judgeHeatRecordOf), which its race or its scrutiny may end well short of
 * that bound: its share is judged over the most calls its schedule over the calls kept can still come to
 * (judgeHeatCallsCeiling), the most favourable rest (every call to come valid, and as many as can be planned), so the
 * heat stops as soon as its share is certain, not once every call is spent. That ceiling never rises as calls are kept,
 * so calls settled ahead that already doom the heat stop its `take` once they are kept.
 */
export function judgeHeatInvalidShareStop(
  jh: Pick<typeof import('./judge-heat.ts'), 'judgeHeatPlannedCalls' | 'judgeHeatInvalidShareOver' | 'judgeHeatSchedule' | 'judgeHeatScheduleMemo' | 'judgeHeatScreenOf'>,
  setup: JudgeHeatSetupT,
  max: string,
): (kept: readonly JudgeSettledCallT[], invalid: number, made: number) => number | null {
  const bound = jh.judgeHeatPlannedCalls(setup);
  if (!judgeHeatCallsBounded(setup)) return (_kept, invalid) => (jh.judgeHeatInvalidShareOver(invalid, bound, max) ? bound : null);
  const memo = jh.judgeHeatScheduleMemo();
  // The screened final's shortlist, its F2 members as judgeHeatPlannedCalls counts them (min(S, field)): read once, when first asked.
  let members: number | null | undefined;
  const shortlist = (): number | null => {
    if (members === undefined) {
      const screen = jh.judgeHeatScreenOf(setup);
      members = screen === null ? null : Math.min(screen.shortlist.length, setup.field.length);
    }
    return members;
  };
  // The ceiling over the calls kept, read again only once more are kept.
  let at = -1;
  let ceiling = bound;
  return (kept, invalid, made) => {
    // No call to come can lower the share under its count so far: within it, nothing more to read.
    if (!jh.judgeHeatInvalidShareOver(invalid, made, max)) return null;
    if (jh.judgeHeatInvalidShareOver(invalid, Math.max(bound, made), max)) return Math.max(bound, made);
    if (at !== kept.length) {
      ceiling = judgeHeatCallsCeiling(jh, setup, kept, memo, bound, shortlist);
      at = kept.length;
    }
    const most = Math.max(ceiling, made);
    return jh.judgeHeatInvalidShareOver(invalid, most, max) ? most : null;
  };
}

/**
 * How often sendJudgeHeat keeps a heat's partial as its calls settle: once `ms` have passed since the last save
 * (stretched to JUDGE_HEAT_SAVE_DUTY times the last save's own length, so saving never takes more than about a
 * twentieth of the heat's time), or once `calls` calls were kept since it, whichever comes first.
 */
export interface JudgeHeatSaveEvery {
  ms: number;
  calls: number;
}

/** The least time between two throttled saves, as a multiple of the last save's own length (JudgeHeatSaveEvery). */
export const JUDGE_HEAT_SAVE_DUTY = 20;

/** The upstream a judge call's fault came from, in a heat's words: its name (JudgeCallFault.upstream: OpenRouter for every heat now), else "the judge's upstream". */
export function judgeFaultUpstreamWords(err: { upstream: string | null }): string {
  return err.upstream ?? "the judge's upstream";
}

/** `partial` with `spares` its spares (grader/judge-heat.ts JudgeHeatPartial): the key absent when there are none, never empty. */
export function judgeHeatPartialSpares<P extends JudgeHeatPartialT>(partial: P, spares: readonly JudgeHeatSpareT[]): P {
  const { spares: _dropped, ...rest } = partial;
  return (spares.length === 0 ? rest : { ...rest, spares: [...spares] }) as P;
}

/** One generation's billed record (server/openrouter-judge.ts openRouterGenerationRead on the judge's key), aborted by `signal`. */
export type JudgeGenerationReader = (id: string, signal: AbortSignal) => Promise<OpenRouterGenerationRead>;

/** How one send of a heat ended, as its sends sidecar names it (JudgeSendTimedT). */
export type JudgeSendOutcomeT = 'answered' | 'no_verdict' | 'answer_bound' | 'stalled' | 'unread' | 'faulted' | 'cancelled' | 'unsent';

/**
 * One send a heat's attempt made, as it ended (sendJudgeHeatCalls' `sent`): its call (the planned index) and send number,
 * `answer_ms` from its send to its end on the heat's clock, whole ms, `requests_ms` each timed request's whole read
 * (judge-call.ts JudgeAnswerTiming.total_ms, rounded: an answer's every request, a fault's faulted one; absent when none
 * was timed), and its outcome: `answered` (a verdict), `no_verdict`, an answer cut unread at the heat's answer bound
 * (`answer_bound`), at the stall bound (`stalled`) or otherwise (`unread`, a body cut mid-read), `faulted`, `cancelled`
 * (another send decided its call), or `unsent` (the run's re-send gate ended it unsent). `again`, on a call the run sent
 * afresh (the heat's one fault re-send), how many times before, its sends numbered from 0 again; absent on its first.
 * A call cut unread on all three of its sends (resendUnread: the first two held to the heat's answer bound, the last
 * cut only by the stall bound or the whole-call limit) reports each, `answer_bound`, `stalled` or `unread`; none is a
 * spare, so none is priced. On OpenRouter its third cut is final and the attempt ends, with no document; off it the call
 * is a fault as any other: sent afresh by the heat's one fault re-send, those sends marked `again: 1`, or, that spent,
 * the heat fails. A call one of whose later sends decides keeps each cut send before it as a spare, priced.
 */
export interface JudgeSendTimedT {
  call: number;
  send: number;
  again?: number;
  answer_ms: number;
  requests_ms?: number[];
  outcome: JudgeSendOutcomeT;
}

/** The outcome of a send that threw (JudgeSendTimedT): `fault` judge-call.ts's JudgeCallFault, read structurally. */
function judgeSendFaultOutcome(err: unknown, cancelled: boolean): JudgeSendOutcomeT {
  if (cancelled) return 'cancelled';
  const f = err as { name?: unknown; message?: unknown; unread?: unknown; gated?: unknown } | null;
  if (f === null || typeof f !== 'object' || f.name !== 'JudgeCallFault') return 'faulted';
  if (f.gated === true) return 'unsent';
  if (f.unread !== true) return 'faulted';
  const words = typeof f.message === 'string' ? f.message : '';
  if (words.includes("(the heat's answer bound)")) return 'answer_bound';
  if (words.includes('(the stall bound)')) return 'stalled';
  return 'unread';
}

/**
 * Send an opened heat's calls still to come (judgeCodeHeat; cli/grade-local.ts's local heat), up to `concurrency` at
 * once and kept strictly in planned order as each settles (sendJudgeHeatCalls), then retire its key; the flags its
 * retirement raised are returned. A call that faults is sent once again, unless its upstream answered it finally; a
 * second fault its upstream saw, a call judgeHeatCallOf refuses,
 * or more calls with no verdict than judge.invalid_share_max allows retires the key, once every call in flight has
 * settled, and fails the heat as a PermanentJobError (grader/judge-heat.ts JudgeHeatError its cause), the calls kept the
 * settled prefix before it; over the share, the calls before its first with no verdict, every later one with a verdict
 * (and every answer with one settled past them) set aside on the `aside` (judgeHeatShareKept), so the heat's next job
 * asks again only the calls with none. A fault its upstream (OpenRouter, every heat now) answered finally (JudgeCallFault.final) is
 * never sent again: it, or a second fault the upstream never saw (JudgeCallFault.unseen: a refused connect), ends the
 * attempt as soon as the calls in flight settle, its calls kept and its key retired, and the queue tries the job again
 * from them (`queue`), the heat failed only on the queue's last attempt or with no queue; an attempt that kept a call it
 * did not start with is handed on instead (`queue.handOn`), returning its key's flags. An abort, or an error no
 * heat expects, keeps the partial's spend and open key's meter (the calls in flight settled) and propagates, the key left open for the retry to retire. With a `backup` rule a call still
 * out near its batch's end may be sent again (sendJudgeHeatCalls): each kept call's other sends go on the partial's
 * `spares` in the same save as the call, a failed heat that keeps its calls keeps theirs, and a backup never takes the
 * requests the heat's one fault re-send is held to while it is unspent. With an `aside` and a queue, a final fault on an
 * answer that ended unread holds the attempt (sendJudgeHeatCalls' 'hold') rather than stopping it: the rest of the calls
 * planned so far are sent and settled, and once nothing flies the attempt ends as that fault's would (handed on, `why`
 * unread, or for the queue), the calls settled past those kept saved to the aside first (so too on an abort or a throw);
 * the aside's calls are taken up in their places unsent.
 */
export async function sendJudgeHeat(o: JudgeHeatSend): Promise<string[]> {
  const { heat, setup, judge, calls, say, what, signal } = o;
  const jh = await import('./judge-heat.ts');
  const { JudgeCallFault } = await import('./judge-call.ts');
  let p = o.partial;
  // The partial as it stands is always `p`; it goes to `o.save` only as the throttle lets (JudgeHeatSaveEvery), and
  // whole at every re-send, stop, abort and end. `dirty`: `p` moved since the last save that landed. A process killed
  // outright loses only the calls since that save, and the next attempt sends them again.
  const every = o.saveEvery ?? { ms: 0, calls: 1 };
  const clockNow = (): number => (o.clock === undefined ? Date.now() : o.clock.now());
  let dirty = false;
  let unsaved = 0;
  let savedAt = clockNow();
  let saveMs = 0;
  // The saves in order, never two at once (each is awaited, and a save chains on the one before all the same).
  let saving: Promise<void> = Promise.resolve();
  const flush = async (): Promise<void> => {
    const next = p;
    dirty = false;
    unsaved = 0;
    const run = saving.then(async () => {
      const from = clockNow();
      try {
        await o.save(next);
      } catch (err) {
        dirty = true;
        throw err;
      }
      savedAt = clockNow();
      saveMs = savedAt - from;
    });
    saving = run.catch(() => undefined);
    await run;
  };
  // Every save but a settled call's: at once.
  const save = async (next: JudgeHeatPartialT): Promise<void> => {
    p = next;
    dirty = true;
    await flush();
  };
  // A settled call's: kept in `p`, on disk once the throttle's time or count is up.
  const keepCall = async (next: JudgeHeatPartialT): Promise<void> => {
    p = next;
    dirty = true;
    unsaved++;
    if (unsaved >= every.calls || clockNow() - savedAt >= Math.max(every.ms, JUDGE_HEAT_SAVE_DUTY * saveMs)) await flush();
  };
  // Its calls at most: every call of a v1 or v2 heat, an upper bound on a screened final's (judgeHeatCallsBounded), whose
  // record is held to its invalid share over the calls it made (judge-heat.ts judgeHeatRecordOf): a share over the most
  // calls its schedule can still come to is one no call to come can mend (judgeHeatInvalidShareStop).
  const planned = jh.judgeHeatPlannedCalls(setup);
  const plannedWords = judgeHeatCallsBounded(setup) ? `at most ${planned}` : String(planned);
  const shareStop = judgeHeatInvalidShareStop(jh, setup, judge.invalid_share_max);
  const base = BigInt(p.spent_micro_usd);
  const spentNow = (): string => String(base + heat.meterMicroUsd());
  const openKey = (): JudgeHeatPartialT['open_key'] => ({ id: heat.key.id, label: heat.key.label, meter_micro_usd: String(heat.meterMicroUsd()) });
  // The calls kept when this attempt opened: one that kept more made progress (the queue's `handOn`).
  const opened = calls.length;
  // The aside (o.aside): whether an answer that ended unread may hold this attempt rather than end it (a queue to hand on
  // to, or to retry), whether one did, and the calls the run settled past those kept (sendJudgeHeatCalls' `unkept`).
  const aside = o.aside ?? null;
  const mayHold = aside !== null && o.queue !== undefined && (o.queue.handOn !== undefined || !o.queue.last);
  let holding = false;
  let unkept: JudgeHeatAheadT[] = [];
  // Whether this attempt was handed calls an earlier one kept aside: it keeps those it did not take up when it ends.
  const given = aside !== null && aside.kept.size > 0;
  // Keep the calls settled past those kept for the next attempt, with what this one was given and did not take up
  // (each still a call of the batch the kept calls end in), once an unread answer held the attempt or it was given an
  // aside (any other end sends the calls past those kept again, as it always did); a write that fails is said, its
  // calls sent again then.
  const keepAside = async (): Promise<void> => {
    if (aside === null || !(holding || given)) return;
    const out = new Map<number, JudgeHeatAheadT>();
    for (const [i, x] of aside.kept) if (i >= calls.length) out.set(i, x);
    for (const x of unkept) if (x.index >= calls.length) out.set(x.index, x);
    if (out.size === 0) return;
    const ahead = [...out.values()].sort((x, y) => x.index - y.index);
    try {
      await aside.save(calls.length, ahead);
      say(`${ahead.length} calls settled past the ${calls.length} kept are saved for the next attempt, which takes each in its place and sends it no more`);
    } catch (err) {
      say(`the ${ahead.length} calls settled past the ${calls.length} kept could not be saved (${err instanceof Error ? err.message : String(err)}): the next attempt sends them again`);
    }
  };
  // Fail the heat: retire its key, keep its spend (and its calls and their spares, when `keep`), and give up for good;
  // a `retry` (a fault its upstream answered finally, or a second one it never saw) with a queue attempt still to come ends this attempt alone, retryable;
  // one after this attempt kept a call it did not start with is handed on to a fresh job instead, when the queue can (its flags returned).
  // A heat over its invalid share (`share`) keeps the calls before its first with no verdict, and every later one with a
  // verdict set aside (judgeHeatShareKept), so its next job asks again only the calls with none; it fails all the same.
  const fail = async (cause: Error, keep: boolean, retry: boolean, share = false): Promise<string[]> => {
    const retired = await heat.retire().catch((err: unknown) => {
      say(`key ${heat.key.label} could not be retired (${err instanceof Error ? err.message : String(err)}): masq lets it lapse`);
      return null;
    });
    await o.onRetired?.(retired, heat.meterMicroUsd());
    if (share) {
      const past = new Map<number, JudgeHeatAheadT>();
      if (aside !== null) for (const [i, x] of aside.kept) past.set(i, x);
      for (const x of unkept) past.set(x.index, x);
      const kept = judgeHeatShareKept(calls, p.spares ?? [], past.values());
      await save(judgeHeatPartialSpares({ ...p, calls: kept.calls, resent: 0, spent_micro_usd: spentNow(), open_key: retired === null ? openKey() : null }, kept.spares));
      let asideSaved = 0;
      if (aside !== null && kept.ahead.length > 0) {
        try {
          await aside.save(kept.calls.length, kept.ahead);
          asideSaved = kept.ahead.length;
        } catch (err) {
          say(`the ${kept.ahead.length} calls with a verdict past the ${kept.calls.length} kept could not be set aside (${err instanceof Error ? err.message : String(err)}): the next job asks them again`);
        }
      }
      say(`over its invalid share: the ${kept.calls.length} calls before its first with no verdict are kept${asideSaved === 0 ? '' : `, and the ${asideSaved} with a verdict after it set aside`}, so the heat's next job asks again only the calls with no verdict`);
      throw new PermanentJobError(`${what}: ${cause.message}. Nothing is written: the heat is failed, and the job dead; its ${kept.calls.length + asideSaved} calls with a verdict are kept, and its next job asks again only the calls with none`, { cause });
    }
    await save(judgeHeatPartialSpares({ ...p, calls: keep ? [...calls] : [], resent: 0, spent_micro_usd: spentNow(), open_key: retired === null ? openKey() : null }, keep ? (p.spares ?? []) : []));
    if (retry && keep) await keepAside();
    const handOn = o.queue?.handOn;
    if (retry && keep && calls.length > opened && handOn !== undefined) {
      const handed = await handOn(cause, { unread: holding }).catch((err: unknown) => {
        say(`the heat could not be handed on to a fresh job (${err instanceof Error ? err.message : String(err)}), so this attempt fails`);
        return false;
      });
      if (handed) return [...(retired?.flags ?? [])];
    }
    if (retry && o.queue !== undefined && !o.queue.last) {
      throw new Error(`${what}: ${cause.message}. Nothing is written: this attempt ends, its ${calls.length} calls kept, and the queue tries the job again from them`, { cause });
    }
    const spent = retry && o.queue !== undefined ? ", and the queue's attempts at the job are spent" : '';
    throw new PermanentJobError(`${what}: ${cause.message}${spent}. Nothing is written: the heat is failed, and the job dead`, { cause });
  };
  const fault = (s: JudgeSentT): boolean => !s.ok && s.err instanceof JudgeCallFault;
  // A fault its upstream answered finally (judge-call.ts JudgeCallFault.final): no layer sends that call again.
  const finalFault = (s: JudgeSentT): boolean => !s.ok && s.err instanceof JudgeCallFault && s.err.final;
  // A final fault on an answer that ended unread, which holds the attempt rather than ends it (mayHold): it dooms nothing.
  const heldFault = (s: JudgeSentT): boolean => mayHold && finalFault(s) && (s as { err: { unread: boolean } }).err.unread;
  const stopped: { failure: { cause: Error; keep: boolean; retry: boolean; share?: true } | null } = { failure: null };
  // The calls an earlier attempt settled, taken up as they come to send (sendJudgeHeatCalls' `earlier`): each while it is
  // the call planned in its place (stage, round, pair, slot order and judge) and its answer is that pair's, else sent.
  // One that `take` then finds does not hold as a call is sent (never sent in this attempt, so never sent twice), not failed.
  const tookUp = new Set<number>();
  const earlier =
    aside === null || aside.kept.size === 0
      ? undefined
      : (i: number, planned: JudgePlannedCallT): { sent: JudgeSentT; spares: JudgeHeatSpareT[] } | null => {
          const x = aside.kept.get(i);
          if (x === undefined) return null;
          aside.kept.delete(i);
          const q = x.planned;
          if (q.stage !== planned.stage || q.round !== planned.round || q.a !== planned.a || q.b !== planned.b || q.slot_order !== planned.slot_order || q.judge !== planned.judge) return null;
          const [slotA, slotB] = planned.slot_order === 'ab' ? [planned.a, planned.b] : [planned.b, planned.a];
          if (x.answer.a_sha256 !== slotA || x.answer.b_sha256 !== slotB || !x.spares.every((s) => s.call === i)) return null;
          tookUp.add(i);
          return { sent: { ok: true, answer: x.answer }, spares: [...x.spares] };
        };
  // The calls in flight, told (reporting only): what goes wrong is logged once per message, as the live feed logs its writes.
  const tellFlying = o.flying;
  let flyingFailed = '';
  const flying =
    tellFlying === undefined
      ? undefined
      : (out: { planned: JudgePlannedCallT; at: Date }[]): void => {
          try {
            tellFlying(out);
            flyingFailed = '';
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            if (message !== flyingFailed) say(`the judge heat's calls in flight could not be told to its live progress (${message}): the heat goes on`);
            flyingFailed = message;
          }
        };
  // The calls kept with no verdict (`doomed`'s share, asked each turn the head is out), counted as they are kept rather
  // than over every kept call each time: `calls` only grows while the run sends (counted afresh should it not).
  let invalidKept = 0;
  let invalidAt = 0;
  const keptInvalid = (): number => {
    if (calls.length < invalidAt) invalidKept = invalidAt = 0;
    for (; invalidAt < calls.length; invalidAt++) if (calls[invalidAt]!.verdict === null) invalidKept++;
    return invalidKept;
  };
  let whole: boolean;
  // Whether the run ended at its grader's drain with no router seat free (sendJudgeHeatCalls' `drained`).
  let drained = false;
  // The calls kept and the spend of the calls in flight (each settled by now) saved, and the calls settled past them
  // set aside: an attempt that ends unfinished and unfailed (an abort, a throw no heat expects, a drain) leaves these.
  const keepUnfinished = async (): Promise<void> => {
    const moved = p.open_key !== null && p.open_key.id === heat.key.id && p.open_key.meter_micro_usd !== String(heat.meterMicroUsd());
    if (moved || dirty) {
      await save(moved ? { ...p, spent_micro_usd: spentNow(), open_key: openKey() } : p).catch((e: unknown) => say(`the calls kept and the spend of the calls in flight could not be saved (${e instanceof Error ? e.message : String(e)})`));
    }
    await keepAside();
  };
  try {
    whole = await sendJudgeHeatCalls({
      heat,
      setup,
      calls,
      concurrency: o.concurrency ?? JUDGE_HEAT_CONCURRENCY,
      ...(o.widen === undefined || o.widen === null ? {} : { widen: o.widen }),
      ...(signal === undefined ? {} : { signal }),
      ...(o.drain === undefined
        ? {}
        : {
            drain: o.drain,
            drained: () => {
              drained = true;
            },
          }),
      backup: o.backup ?? null,
      ...(o.clock === undefined ? {} : { clock: o.clock }),
      ...(o.formsSeen === undefined ? {} : { formsSeen: o.formsSeen }),
      ...(o.progress === undefined ? {} : { progress: o.progress }),
      ...(o.seat === undefined ? {} : { seat: o.seat }),
      ...(flying === undefined ? {} : { flying }),
      ...(o.now === undefined ? {} : { now: o.now }),
      ...(o.role === undefined ? {} : { role: o.role }),
      ...(o.cut === undefined ? {} : { cut: o.cut }),
      ...(o.sent === undefined ? {} : { sent: o.sent }),
      callsTotal: planned,
      // The fault re-send's requests, held back from a backup while the heat has not spent it.
      reserveRequests: () => (p.resent === 0 ? jh.JUDGE_CALL_MAX_ATTEMPTS : 0),
      log: say,
      ...(earlier === undefined ? {} : { earlier }),
      ...(aside === null
        ? {}
        : {
            unkept: (ahead: JudgeHeatAheadT[]) => {
              unkept = ahead;
            },
          }),
      // A second fault, a fault its upstream answered finally, an error no heat expects, or the calls with no verdict already
      // past the share: no call to come mends it. An answer that ended unread, with an aside to keep the rest of its round
      // in, dooms nothing: the round is sent and settled; once one holds the attempt, only an error no heat expects, a
      // final fault on no answer begun or the share stops the rest of its round going out (a fault it never saw is sent
      // again by the next attempt, as the held call is).
      doomed: (ahead) =>
        ahead.some((s) => !s.ok && !fault(s)) ||
        ahead.some((s) => finalFault(s) && !heldFault(s)) ||
        (!holding && p.resent + ahead.filter((s) => fault(s) && !heldFault(s)).length > 1) ||
        shareStop(calls, keptInvalid() + ahead.filter((s) => s.ok && s.answer.verdict === null).length, calls.length + ahead.length) !== null,
      take: async (next, sent, spares) => {
        if (!sent.ok) {
          const err = sent.err;
          if (!(err instanceof JudgeCallFault)) throw err;
          // The attempt given up (pg-boss's expiry: its signal aborts the requests in flight): no fault of the gateway's, and the retry goes on from the calls kept.
          if (signal?.aborted === true) throw signal.reason instanceof Error ? signal.reason : err;
          // Ended unsent by the sender's re-send gate (judge-call.ts JudgeCallFault.gated: the run over, or a call before it
          // read as dooming the attempt): no fault, so the heat's one re-send is not spent on it and the heat is not failed
          // on it; the attempt ends, its calls kept, for the queue to retry or the heat to hand on.
          if (err.gated) {
            const why = `call ${calls.length + 1} of ${plannedWords} was not sent again (${err.message}), so the attempt ends with its calls kept, its fault re-send unspent`;
            say(why);
            stopped.failure = { cause: new jh.JudgeHeatError(why), keep: true, retry: true };
            return 'stop';
          }
          // Its upstream (OpenRouter) answered it finally: never sent again in this attempt; the attempt ends, its calls kept, for the queue to retry.
          if (err.final) {
            const why = `call ${calls.length + 1} of ${plannedWords} faulted (${err.message}): ${judgeFaultUpstreamWords(err)} answered it finally, so it is not sent again in this attempt`;
            say(why);
            stopped.failure = { cause: new jh.JudgeHeatError(why), keep: true, retry: true };
            // An answer begun and left unread (the aside): the rest of its round is sent and settled first, kept for the next attempt.
            // (Not on the queue's last attempt with nothing kept: no hand-on can follow, and the heat fails.)
            if (err.unread && mayHold && (!o.queue!.last || (calls.length > opened && o.queue!.handOn !== undefined))) {
              holding = true;
              say(`call ${calls.length + 1}'s answer began and ended unread: the attempt sends and settles the rest of the calls planned so far (its round), keeps them aside for the next attempt, and ends once they settle`);
              return 'hold';
            }
            return 'stop';
          }
          if (p.resent === 0) {
            say(`call ${calls.length + 1} of ${plannedWords} faulted (${err.message}): it is sent again, the heat's one`);
            await save({ ...p, resent: 1, spent_micro_usd: spentNow(), open_key: openKey() });
            return 'again';
          }
          // A second fault the upstream never saw (JudgeCallFault.unseen: a refused connect, a flap of seconds) ends the
          // attempt as a final fault does, its calls kept, for the queue to retry or the heat to hand on.
          if (err.unseen) {
            const why = `call ${calls.length + 1} of ${plannedWords} faulted (${err.message}) after the heat had sent one faulted call again: ${judgeFaultUpstreamWords(err)} never saw this one, so the attempt ends with its calls kept, not the heat`;
            say(why);
            stopped.failure = { cause: new jh.JudgeHeatError(why), keep: true, retry: true };
            return 'stop';
          }
          stopped.failure = { cause: new jh.JudgeHeatError(`call ${calls.length + 1} of ${plannedWords} faulted (${err.message}) after the heat had sent one faulted call again`), keep: true, retry: false };
          return 'stop';
        }
        try {
          calls.push(jh.judgeHeatCallOf(next, sent.answer));
        } catch (err) {
          if (!(err instanceof jh.JudgeHeatError)) throw err;
          // One an earlier attempt settled that does not hold as a call here: sent now, as if never saved (never sent in this attempt).
          if (tookUp.delete(calls.length)) {
            say(`call ${calls.length + 1}, settled by an earlier attempt, does not hold as this heat's call (${err.message}): it is sent`);
            return 'again';
          }
          stopped.failure = { cause: err, keep: true, retry: false };
          return 'stop';
        }
        tookUp.delete(calls.length - 1);
        // The call and its spares in one partial (a partial's spares name only the calls it keeps), saved as the throttle lets.
        await keepCall(judgeHeatPartialSpares({ ...p, calls: [...calls], spent_micro_usd: spentNow(), open_key: openKey() }, [...(p.spares ?? []), ...spares]));
        // The calls with no verdict already past the share the whole heat may hold: no call to come can mend it. Counted
        // as calls are kept (keptInvalid), never over every kept call at each take: a filter of 15,000 calls a take was a
        // tenth of a final's loop stalls (#285).
        const invalid = keptInvalid();
        const most = shareStop(calls, invalid, calls.length);
        if (most !== null) {
          const mostWords = judgeHeatCallsBounded(setup) ? `at most ${most}` : String(most);
          stopped.failure = { cause: new jh.JudgeHeatError(`${invalid} of the heat's ${mostWords} calls came back with no verdict, over judge.invalid_share_max ${judge.invalid_share_max}`), keep: true, retry: false, share: true };
          return 'stop';
        }
        return 'kept';
      },
    });
  } catch (err) {
    // What the calls in flight spent (each settled by now) goes on the partial, and on its open key's meter, which the
    // retry retires the key against; the calls kept stay the settled prefix, every one the throttle held saved now.
    // So are the calls settled past them, for the retry to take up (an aside's heat).
    await keepUnfinished();
    throw err;
  }
  if (!whole && drained && stopped.failure === null) {
    // Its grader drains and no router seat was free (`drain`): kept as an abort keeps it, its key left open, and the job
    // handed back (JudgeHeatDrained), never failed, retried or played afresh for it.
    await keepUnfinished();
    throw new JudgeHeatDrained(`${what}: its grader is draining and no router seat is free, so it waits for none there: this attempt ends with its ${calls.length} calls kept and its key left open, for the next attempt to go on from`);
  }
  if (!whole) {
    if (stopped.failure === null) throw new Error(`${what}: the heat stopped with no failure`);
    return fail(stopped.failure.cause, stopped.failure.keep, stopped.failure.retry, stopped.failure.share === true);
  }
  const retired = await heat.retire();
  if (retired.flags.length > 0) say(`retired key ${heat.key.label}: ${retired.flags.join('; ')}`);
  await o.onRetired?.(retired, heat.meterMicroUsd());
  await save({ ...p, calls: [...calls], spent_micro_usd: spentNow(), open_key: null });
  return [...retired.flags];
}

// ---------------------------------------------------------------- scrape/v1: heats

/** What a scrape/v1 grade or heat reads besides GradeWorkerDeps' own (the worker's header's `scrape/v1`). */
export interface ScrapeWorkerDeps {
  /** The host's one lease name, every heat's and every waiting job's (default scrapeLeaseDirFromEnv()): the name of a scrape_heat_lease row. */
  leaseDir?: string;
  /**
   * What the lease keeps off the host while a heat holds it (default scrapeLeaseScopeFromEnv(): MAKEFUN_SCRAPE_LEASE_SCOPE,
   * else `host`; the worker's header's `scrape/v1`): `host`, every other grading job; `egress`, only another heat, the heat's
   * pods reserving their CPU instead.
   */
  leaseScope?: ScrapeLeaseScope;
  /**
   * drand's signature of `round` on `chain` (default server/routes/admin/sealed-window.ts fetchDrandRound over its
   * default relays). Whatever answers, the signature is verified here against the chain's key before a heat draws on it.
   */
  drandRound?: (chain: DrandChain, round: number) => Promise<{ signature: string }>;
  /** The gateway the trials run (default grader/scrape/bundle.ts scrapeGatewayBundle, cached under <workRoot>/scrape-gateway). */
  gateway?: () => Promise<{ dir: string; script: string }>;
  /** The node22 house's launch.ts as text (default grader/scrape/launch.ts launcherSource()). */
  launcherSource?: string;
  /** The heat's pacing (default grader/scrape/heat.ts SCRAPE_PACING_DEFAULTS). */
  pacing?: ScrapePacing;
  /** Passed to every trial as they are (heat.ts ScrapeHeatOptions.trial: a test's upstream port and CA). */
  trial?: ScrapeHeatOptions['trial'];
  /** The heat's own parts (heat.ts ScrapeHeatDeps: its trials, judge, resolver and clock); tests replace them. */
  heat?: ScrapeHeatDeps;
  /** The waits' clock: a job waiting on the host's lease, the final heat waiting for its round (default the wall clock). */
  clock?: ScrapeHeatClock;
  /** How often a job waiting on the host's lease looks again (default SCRAPE_LEASE_POLL_MS). */
  leasePollMs?: number;
  /** Told every event of every heat (heat.ts ScrapeHeatEvent). */
  onEvent?: (e: ScrapeHeatEvent) => void;
  /**
   * grader/scrape/score.ts's judge, performance and disagreement error as an admin's re-judging judges with them
   * (createScrapeHeatHandler's `rejudge`; default that module, loaded at the first re-judging); a test hands in a fake.
   */
  scoring?: Pick<typeof import('./scrape/score.ts'), 'judgeScrapeTrial' | 'scrapePerformance' | 'ScorerDisagreementError'>;
}

/**
 * What a held scrape lease keeps off its host (the worker's header's `scrape/v1`). `host`, the default: every other grading job
 * of the host waits or hands itself on while a heat runs, so the heat's trials have the CPU to themselves. `egress`:
 * only another heat does (one heat at a time on the egress address, whose rate buckets and pacer assume the heat is
 * its only caller), and the heat's pods reserve their CPU limit instead (scrape/trial.ts ScrapeTrialOptions.reserveCpu).
 */
export const SCRAPE_LEASE_SCOPES = ['host', 'egress'] as const;

export type ScrapeLeaseScope = (typeof SCRAPE_LEASE_SCOPES)[number];

/**
 * Whether a target's house lane runs on superbot-router (the worker's header's `house lane`): every model it names is a router
 * house id or masq's spelling of one (grader/dialect.ts ROUTER_MODELS: a bundle stored before the house lane left masq
 * still names `superbot-router/superbot`).
 */
export function targetOnRouter(models: readonly string[]): boolean {
  return models.length > 0 && models.every((m) => routerModel(m) !== null);
}

/** The format an agent/v1 run's dataset_sha256 digests (agentDatasetSha256). */
export const AGENT_INSTANCES_FORMAT = 'agent-fun/agent-instances/v1';

/**
 * An agent/v1 run's dataset_sha256 (and its phase seed's dataset part): canonicalSha256 of {format:
 * AGENT_INSTANCES_FORMAT, trials: [{index, instance_sha256}]} over the instances its trials run on, in
 * index order, so another draw (a redraw) or another phase's instances name another.
 */
export function agentDatasetSha256(trials: readonly { index: number; instance_sha256: string }[]): string {
  return canonicalSha256({ format: AGENT_INSTANCES_FORMAT, trials: trials.map((t) => ({ index: t.index, instance_sha256: t.instance_sha256 })) });
}

/**
 * The isolation check of a sandbox's engine (the worker's header's `isolation`): an IsolationCheck of its
 * Sandbox.networks isolation (grader/sandbox/network.ts isolationCheck, loaded here on first use),
 * on the docker driver this process's one EngineIsolation of its CLI, runtime and node22 image; null
 * on the process driver, which makes no network.
 */
export async function sandboxIsolation(sandbox: Sandbox): Promise<IsolationCheck | null> {
  const networks = sandbox.networks;
  if (networks === undefined) return null;
  const { isolationCheck } = await import('./sandbox/network.ts');
  return isolationCheck(networks);
}

/** The seal settings entry secrets open with (server/secrets/seal.ts entrySecretSealSettings). */
export type EntrySecretSealSettings = ReturnType<typeof entrySecretSealSettings>;

/** AgentTrialDeps.entrySecrets. */
export interface AgentEntrySecretDeps {
  /**
   * The grader's seal settings, whose private keys open an entrant's secrets (server/secrets/store.ts
   * openEntrySecretRows) and whose public key, or none, says whether an entrant can push one here at all
   * (EntrantKeys.entrySecrets: the no-key 401's words). Default: the environment's (entrySecretSealSettings of
   * loadConfig()), read when an entrant's pass first sets out.
   */
  seal?: EntrySecretSealSettings;
  /**
   * Each provider's origin and the certificates to trust instead of Node's, for both the pre-flight key check and the
   * forwarder's entrant lane (agent.ts EntrantKeys origins and ca): a test's fake provider. Default: each provider's own
   * origin (gateway/providers.ts PROVIDER_ORIGINS), verified against Node's certificates.
   */
  providers?: { origins?: Partial<Record<SecretProvider, string>>; ca?: string };
  /** The pre-flight's budget per key (default gateway/providers.ts KEY_CHECK_TIMEOUT_MS). */
  checkTimeoutMs?: number;
}
