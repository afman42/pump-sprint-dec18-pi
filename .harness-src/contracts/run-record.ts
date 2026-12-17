// The run record: what a reviewer needs to recreate an entry's run and check that it is real, beside the
// sessions that show the run itself. Four parts:
//   prompt         the person's own opening prompt, word for word (never an agent's summary, hand-off or brief),
//                  with how it reached the agent (RUN_PROMPT_ORIGINS) and, unless they typed it, what started it
//   system_prompt  where the system prompt the agent ran under is: uploaded as a context file, carried in a
//                  session, held by a harness make.fun trusts to keep it (a session that harness ran as its own
//                  agent stands for it), or (in a record from before the full-context cutoff) withheld with a
//                  one-line reason
//   instructions   whether the instruction files the agent ran under (CLAUDE.md, AGENTS.md, rules, skills, settings:
//                  a bundle's context files of every kind but system-prompt) are collected in the upload, the agent
//                  ran with none, or (before the cutoff) they are withheld with a one-line reason; optional, since a
//                  kit below level 14 (cli/version.ts INSTRUCTIONS_KIT_LEVEL) writes no such field and its records
//                  still parse
//   mcp_servers    every MCP server the agent used: its name as the agent's tool list shows it and how to reach it
//                  again (a URL, or a launch command and package), or builtin for one shipped inside the harness
// The rest of the system setup (harness and version, provider, model, effort) is the agent facts, BundleDeclared,
// defined here and kept in a bundle's manifest.declared (contracts/bundle.ts re-exports it). A bundle carries the
// record as manifest.run (contracts/bundle.ts); a loose upload, which has no manifest, carries it as one more file
// named LOOSE_RUN_FILE_NAME holding a LooseRunFile: the record plus the agent facts under `declared`.
//
// Full context. `withheld` still parses for both statuses, so stored records and the records old kits write keep
// parsing, but from server/entries/checks.ts FULL_CONTEXT_REQUIRED_FROM (the entry's receipt time) the
// transcripts_run_record check refuses a record that withholds the system prompt or the instruction files: the entry
// gives the full context the agent ran under or it is not a valid entry. Redacting secrets and personal details inside
// those files stays allowed; leaving the files out does not. A system-prompt file that is the one line
// `withheld: <why>` (withheldLineWhy) holds no system prompt, and kit and site both read it so. A handed-off run also
// carries its parent chats, every link up to the session the person's prompt opened (PARENT_CHAT_ROLES).
//
// Declared gaps (`gaps`, RunGap; the owner's decision of 2026-11-29, "Accept, gap marked"): where the harness shows the
// agent no system prompt (system_prompt `gap`), the harness cannot export the session whole, sessions were left out over
// the bundle's size cap, or an MCP server runs inside the harness with no URL or command, the record says so, part and
// why, rather than leave it out or make it up. The check accepts the run with the gap marked on its record (and on the
// entry, a coverage note: transcripts/coverage-notes.ts declaredGapNote), eligible as any other, unless the upload
// contradicts the gap; the agent still submits as much of the session as it can, so its work can be verified.
//
// A run file, a strict entry's (one beside sealed recordings) or a loose upload's, may also list, under `context`, the
// context files that ride beside it as their own parts, outside the signed recordings (RunContextFile): the run file
// names them, so the signature over it binds them. They are never evidence. From the cutoff they are what the site
// counts: an `instructions` part is an instruction file the upload carries (instructions `collected` stands on it) and
// a `system-prompt` part an uploaded system prompt (system_prompt `uploaded`). Before it they count only where the
// record says the files came that way (a system prompt `uploaded`, instruction files `collected`), so a stored part
// clears a fail it answers and never moves a status of none (server/entries/run-record.ts runRecordFileCountsAt). A
// list that breaks RunContextList reads as none, never a reason to refuse the run file.
//
// A leaf importing only zod: the kit's one-file CLI inlines it (server/kit/cli-bundle.ts), and contracts/bundle.ts
// imports it, so it imports nothing from contracts/bundle.ts (a cycle would leave one side's schema undefined at
// load) nor contracts/competition.ts (MCP_REGISTRY_NAME_RE below copies that file's McpRegistryName pattern).

import { z } from 'zod';

/** The record's format string; a change that would refuse an earlier record gets a new one. */
export const RUN_RECORD_FORMAT = 'makefun-run/1';
/** The loose upload's run file: its name exactly, beside the transcripts. */
export const LOOSE_RUN_FILE_NAME = 'makefun-run.json';
/** The longest opening prompt, characters. */
export const RUN_PROMPT_MAX_CHARS = 100_000;
/** The most MCP servers one record lists. */
export const RUN_MCP_MAX_SERVERS = 32;
/** The most arguments a stdio server's launch command takes. */
export const RUN_MCP_MAX_ARGS = 32;
/** The longest MCP server URL, characters. */
export const RUN_MCP_MAX_URL_CHARS = 2048;

const notBlank = (s: string): boolean => s.trim() !== '';
const oneLine = (s: string): boolean => !/[\r\n\u2028\u2029]/.test(s);
/** One line of 1..max characters, not blank. */
const line = (max: number) => z.string().min(1).max(max).refine((s) => notBlank(s) && oneLine(s), 'one line: not blank, no line break');

/**
 * How the opening prompt reached the agent:
 *   typed       the person typed it as the first message of an uploaded session
 *   scheduled   a scheduled or automated run fired it: the text is the task's configured prompt
 *   handed-off  another agent session started this one: the text is the person's prompt to THAT earlier session
 *   other       it reached the agent another way
 */
export const RUN_PROMPT_ORIGINS = ['typed', 'scheduled', 'handed-off', 'other'] as const;
export const RunPromptOrigin = z.enum(RUN_PROMPT_ORIGINS);

/**
 * The person's opening prompt. `text` is their words as they wrote them, any number of lines; `via` is one line
 * saying what started the run (the schedule, the session that handed off, the automation): required unless the
 * origin is typed, and null when it is.
 */
export const RunPrompt = z
  .strictObject({
    text: z.string().min(1).max(RUN_PROMPT_MAX_CHARS).refine(notBlank, 'not blank'),
    origin: RunPromptOrigin,
    via: line(300).nullable(),
  })
  .superRefine((p, ctx) => {
    if (p.origin === 'typed' && p.via !== null) ctx.addIssue({ code: 'custom', path: ['via'], message: 'a typed prompt has no via: null' });
    if (p.origin !== 'typed' && p.via === null) ctx.addIssue({ code: 'custom', path: ['via'], message: `a ${p.origin} prompt names what started it in via (one line)` });
  });

/**
 * Where the system prompt is:
 *   uploaded      a context file of kind system-prompt (bundle --system-prompt <file>) holds it
 *   in-session    an uploaded session carries it
 *   harness-held  the harness keeps its own system prompt off the entrant's machine, and make.fun trusts it to
 *                 (transcripts/coverage.ts PROMPT_HOLDING_HARNESSES: Superbot, superbot.gg, run by make.fun's
 *                 owners): no file holds it and no session's text does; it stands only where every top-level session
 *                 is a Superbot relay session superbot.gg attested (transcripts/superbot-provenance.ts,
 *                 transcripts/coverage.ts promptHeldBy, server/entries/run-record.ts uploadPromptHeld)
 *   withheld      it is not uploaded, for the one-line reason in `why`: it still parses (stored records, old kits),
 *                 and transcripts_run_record refuses it from server/entries/checks.ts FULL_CONTEXT_REQUIRED_FROM;
 *                 redact secrets and personal details inside the file rather than leave it out
 *   gap           the harness shows the agent no system prompt and records none in its sessions (a Cursor Cloud Agent,
 *                 CodeBuddy Code or WorkBuddy, a harness whose instructions the agent may not disclose), so no file and
 *                 no session can hold it: the record declares it as its `system-prompt` gap (RunGap, which says why),
 *                 and transcripts_run_record accepts it with the gap marked unless the upload carries the prompt after
 *                 all (the owner's decision of 2026-11-29, "Accept, gap marked"; server/entries/run-record.ts)
 */
export const SYSTEM_PROMPT_STATUSES = ['uploaded', 'in-session', 'harness-held', 'withheld', 'gap'] as const;
export const SystemPromptStatus = z.enum(SYSTEM_PROMPT_STATUSES);

/** The system prompt's status; `why` is required when it is withheld and null otherwise (a gap's why is its RunGap's). */
export const RunSystemPrompt = z
  .strictObject({
    status: SystemPromptStatus,
    why: line(300).nullable(),
  })
  .superRefine((s, ctx) => {
    if (s.status === 'withheld' && s.why === null) ctx.addIssue({ code: 'custom', path: ['why'], message: 'a withheld system prompt says why, in one line' });
    if (s.status !== 'withheld' && s.why !== null) ctx.addIssue({ code: 'custom', path: ['why'], message: `${s.status === 'harness-held' || s.status === 'gap' ? 'a' : 'an'} ${s.status} system prompt has no why: null` });
  });

/**
 * A part of the run the upload cannot carry, which the entrant declares (bundle and submit --gap) instead of leaving it
 * to look like a fault: the owner's decision of 2026-11-29 ("Accept, gap marked"): such a run is accepted with what is
 * missing marked on its record, and stays eligible for the board and for rewards, while the agent submits as much of the
 * session as it can, so its work can still be verified.
 *   system-prompt   the harness shows the agent no system prompt and records none (RunSystemPrompt `gap`)
 *   partial-export  the sessions uploaded are an export the harness cannot give whole (a hosted agent's live transcript
 *                   log): the most of the session the entrant could export, not its whole log. Never a log a person cut:
 *                   the owner's "No" of 2026-11-30 (SUP-010224), a session log with its recorded instructions cut is not
 *                   prize-eligible, and its entrant enters from a new session (transcripts/ask.ts CUT_LOG_WORDS)
 *   over-cap        sessions of the run (a subagent's log, a parent chat) left out because the bundle would have come
 *                   over its size cap with them
 *   in-process-mcp  an MCP server that runs inside the harness or the app the agent ran in (an in-process SDK server, a
 *                   server the harness injects), with no URL and no launch command: `server` names it as the agent's
 *                   tool list shows it, and the record lists it builtin
 * `why` is one line in the entrant's words. What each kind accepts, and what stays a refusal, is the check's
 * (server/entries/run-record.ts, the header's "declared gaps").
 */
export const RUN_GAP_KINDS = ['system-prompt', 'partial-export', 'over-cap', 'in-process-mcp'] as const;
export const RunGapKind = z.enum(RUN_GAP_KINDS);
/** The most gaps one record declares. */
export const RUN_GAPS_MAX = 16;

/** One declared gap (RUN_GAP_KINDS): `server` is set for an in-process-mcp gap and absent for every other kind. */
export const RunGap = z
  .strictObject({
    kind: RunGapKind,
    why: line(300),
    server: line(64).optional(),
  })
  .superRefine((g, ctx) => {
    if (g.kind === 'in-process-mcp' && g.server === undefined) ctx.addIssue({ code: 'custom', path: ['server'], message: 'an in-process-mcp gap names its server' });
    if (g.kind !== 'in-process-mcp' && g.server !== undefined) ctx.addIssue({ code: 'custom', path: ['server'], message: `a ${g.kind} gap names no server` });
  });

/**
 * A system-prompt file that withholds the prompt rather than holding it: once a leading BOM is dropped and the text
 * trimmed, the one line `withheld: <why>` (`withheld` in any case). Its why, trimmed (`''` when the line names none),
 * or null for any other text, which is a system prompt. Kit (cli/bundle.ts) and site (server/entries/run-record.ts)
 * both read a file through this, so neither counts such a file as an uploaded system prompt the other would not.
 */
export function withheldLineWhy(text: string): string | null {
  const t = text.replace(/^\uFEFF/, '').trim();
  const m = /^withheld:[ \t]*(.*)$/i.exec(t);
  return m !== null && oneLine(t) ? m[1]!.trim() : null;
}

/**
 * Whether the instruction files the agent ran under (CLAUDE.md, AGENTS.md, rules, skills, settings) are in the upload:
 *   collected  the upload carries them: at least one context file of a kind other than system-prompt
 *   none       the agent ran with no instruction file, and the upload carries none
 *   withheld   they are not uploaded, for the one-line reason in `why`: it still parses (stored records, old kits),
 *              and transcripts_run_record refuses it from server/entries/checks.ts FULL_CONTEXT_REQUIRED_FROM; redact
 *              secrets and personal details inside the files rather than leave them out
 */
export const INSTRUCTIONS_STATUSES = ['collected', 'none', 'withheld'] as const;
export const InstructionsStatus = z.enum(INSTRUCTIONS_STATUSES);

/** The instruction files' status, the twin of RunSystemPrompt: `why` is required when they are withheld and null otherwise. */
export const RunInstructions = z
  .strictObject({
    status: InstructionsStatus,
    why: line(300).nullable(),
  })
  .superRefine((s, ctx) => {
    if (s.status === 'withheld' && s.why === null) ctx.addIssue({ code: 'custom', path: ['why'], message: 'withheld instruction files say why, in one line' });
    if (s.status !== 'withheld' && s.why !== null) ctx.addIssue({ code: 'custom', path: ['why'], message: `instruction files marked ${s.status} have no why: null` });
  });

/**
 * What a context file riding beside a run file is (LooseRunFile.context):
 *   begun-before   a session of the run that is not evidence: one the agent began before a strict recording did, which
 *                  the seal left out, or, under a name parentChatPartOf reads (PARENT_CHAT_PART_DIR), a parent chat
 *   instructions   an instruction file the agent ran under (CLAUDE.md, AGENTS.md, rules, skills, settings)
 *   system-prompt  the system prompt the agent ran under, as a file
 * server/db/schema.ts TRANSCRIPT_CONTEXT_UPLOAD_ROLES, the roles submission.transcript_context_upload stores, is this list.
 * A parent chat has no role of its own here for that reason: a new role would change what that column stores, so a
 * parent chat rides as begun-before and its name carries its role and depth (parentChatPartName), which the intake
 * (server/pipeline/strict-context-task.ts) reads back into the context session's role and depth.
 */
export const RUN_CONTEXT_ROLES = ['begun-before', 'instructions', 'system-prompt'] as const;
export const RunContextRole = z.enum(RUN_CONTEXT_ROLES);
/** The most context files one run file lists. */
export const RUN_CONTEXT_MAX_FILES = 512;
/** The longest name a context file goes by, characters. */
export const RUN_CONTEXT_MAX_NAME_CHARS = 512;

/**
 * Why `name` is not a name a context file may go by, or null when it is: a relative path of `/`-separated parts, none
 * empty, `.` or `..`, with no backslash, control character or line break (two CLAUDE.md files from two directories
 * go by two names). It is the file name of the multipart part that carries the file.
 */
export function runContextNameIssue(name: string): string | null {
  if (name.length === 0 || name.length > RUN_CONTEXT_MAX_NAME_CHARS) return `is not 1 to ${RUN_CONTEXT_MAX_NAME_CHARS} characters`;
  if (/[\\\u0000-\u001f\u007f\u2028\u2029]/.test(name)) return 'holds a backslash, a control character or a line break';
  if (name.split('/').some((part) => part === '' || part === '.' || part === '..')) return 'is not a relative path of non-empty parts (no leading or doubled /, no . or ..)';
  return null;
}

/**
 * The context-session roles (contracts/bundle.ts CONTEXT_SESSION_ROLES, a subset of it) that make a parent chat: a
 * session that started the evidence one by a hand-off or a brief (ancestor, requester), or one it resumed
 * (continued-from). A handed-off run carries every link of its chain up to the session the person's prompt opened.
 */
export const PARENT_CHAT_ROLES = ['ancestor', 'continued-from', 'requester'] as const;
export type ParentChatRoleT = (typeof PARENT_CHAT_ROLES)[number];
/** The furthest link a parent chat may sit from its evidence session: contracts/bundle.ts MAX_CONTEXT_DEPTH, copied to keep this file a leaf. */
export const PARENT_CHAT_MAX_DEPTH = 4;
/** Where a parent chat's part name starts: `parent-chats/<role>/<depth>/<rest>` (parentChatPartName). */
export const PARENT_CHAT_PART_DIR = 'parent-chats/';

/** A parent chat's place in the chain a part name carries: its role, its depth (1 for the direct parent) and the rest of the name. */
export interface ParentChatPart {
  role: ParentChatRoleT;
  depth: number;
  rest: string;
}

/**
 * The name a parent chat rides under as a `begun-before` context part: `parent-chats/<role>/<depth>/<rest>`, `depth`
 * 1..PARENT_CHAT_MAX_DEPTH in decimal, `rest` the file's own relative path (`<source>/<file>`). Throws when `role` is no
 * PARENT_CHAT_ROLES role, `depth` is out of range, or the name would break runContextNameIssue: the kit builds the name
 * from what it collected, so a throw is the kit's own fault, never the entrant's.
 */
export function parentChatPartName(role: ParentChatRoleT, depth: number, rest: string): string {
  if (!(PARENT_CHAT_ROLES as readonly string[]).includes(role)) throw new Error(`parentChatPartName: ${JSON.stringify(role)} is not a parent chat role (${PARENT_CHAT_ROLES.join(', ')})`);
  if (!Number.isInteger(depth) || depth < 1 || depth > PARENT_CHAT_MAX_DEPTH) throw new Error(`parentChatPartName: depth ${depth} is not a whole number 1 to ${PARENT_CHAT_MAX_DEPTH}`);
  const name = `${PARENT_CHAT_PART_DIR}${role}/${depth}/${rest}`;
  const why = rest === '' ? 'has no rest' : runContextNameIssue(name);
  if (why !== null) throw new Error(`parentChatPartName: the name ${JSON.stringify(name)} ${why}`);
  return name;
}

/**
 * The parent chat a context part's name carries (parentChatPartName's name read back), or null when the name is not
 * one: it must open PARENT_CHAT_PART_DIR, name a PARENT_CHAT_ROLES role and a depth 1..PARENT_CHAT_MAX_DEPTH written as
 * parentChatPartName writes it (no sign, no leading zero), have a rest, and pass runContextNameIssue. A begun-before
 * part with any other name stays a session begun before the recording.
 */
export function parentChatPartOf(name: string): ParentChatPart | null {
  if (!name.startsWith(PARENT_CHAT_PART_DIR) || runContextNameIssue(name) !== null) return null;
  const m = /^([^/]+)\/([1-9][0-9]*)\/(.+)$/.exec(name.slice(PARENT_CHAT_PART_DIR.length));
  if (m === null) return null;
  const [, role, digits, rest] = m;
  if (!(PARENT_CHAT_ROLES as readonly string[]).includes(role!)) return null;
  const depth = Number(digits);
  if (depth > PARENT_CHAT_MAX_DEPTH) return null;
  return { role: role as ParentChatRoleT, depth, rest: rest! };
}

const RunContextName = z.string().superRefine((name, ctx) => {
  const why = runContextNameIssue(name);
  if (why !== null) ctx.addIssue({ code: 'custom', message: `a context file's name: this one ${why}` });
});

/**
 * One context file a strict entry's run file names: `name` its part's file name (unique in the list), `sha256` and
 * `bytes` the file's as sent, `role` RUN_CONTEXT_ROLES, and `kind`, when the kit names one, what narrows the role (the
 * harness a begun-before session came from, an instructions file's context kind: contracts/bundle.ts CONTEXT_KINDS).
 */
export const RunContextFile = z.strictObject({
  name: RunContextName,
  sha256: z.string().regex(/^[0-9a-f]{64}$/, 'a sha256: 64 lowercase hex characters'),
  bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  role: RunContextRole,
  kind: z
    .string()
    .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, 'a kind: 1 to 64 lowercase letters, digits, dots, dashes or underscores')
    .optional(),
});

/**
 * How the agent reached an MCP server:
 *   stdio            it launched the server: `command`, with `args`
 *   streamable-http  it connected to `url` over Streamable HTTP
 *   sse              it connected to `url` over the older HTTP+SSE transport
 *   builtin          the server ships inside the harness (Claude Code's `ide`, Cosmos's `cosmos`): the name alone
 */
export const MCP_RUN_TRANSPORTS = ['stdio', 'streamable-http', 'sse', 'builtin'] as const;
export const McpRunTransport = z.enum(MCP_RUN_TRANSPORTS);

/** contracts/competition.ts McpRegistryName's pattern, copied to keep this file a leaf. */
const MCP_REGISTRY_NAME_RE = /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/;
/** A server's name in the MCP Registry (registry.modelcontextprotocol.io): a reverse-DNS namespace, a slash and a name. */
const RunMcpRegistryName = z
  .string()
  .min(3)
  .max(200)
  .regex(MCP_REGISTRY_NAME_RE, 'expected an MCP Registry name: a reverse-DNS namespace, a slash and a name, such as io.github.owner/server');

/** Why `u` is not an MCP server URL a record may hold, or null when it is: http or https, no user name or password in it. */
export function mcpUrlIssue(u: string): string | null {
  if (u.length > RUN_MCP_MAX_URL_CHARS) return `is longer than ${RUN_MCP_MAX_URL_CHARS} characters`;
  if (!oneLine(u) || u.trim() !== u) return 'holds a line break or surrounding space';
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return 'is not a URL';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'is not http or https';
  if (url.username !== '' || url.password !== '') return 'holds a user name or password';
  return null;
}

const RunMcpUrl = z.string().superRefine((u, ctx) => {
  const why = mcpUrlIssue(u);
  if (why !== null) ctx.addIssue({ code: 'custom', message: `an http(s) URL with no user name or password: this one ${why}` });
});

/**
 * One MCP server the agent used.
 *   name           its name as the agent's tool list shows it (`github` for `mcp__github__*`), matched to a used
 *                  name by mcpNameKey; unique in the record by it
 *   transport      MCP_RUN_TRANSPORTS
 *   url            where a streamable-http or sse server answers (required there, absent elsewhere)
 *   command, args  how a stdio server is launched (command required there; both absent elsewhere)
 *   package        what it runs from, when a package names it: `npm:@scope/pkg@1.2.3`, `pypi:name==1.0`
 *   registry_name  its MCP Registry name, or null when it is not listed there
 * A builtin server carries its name alone. No field holds an env value, a header, an API key, a token or any other
 * credential, and none may be added: the record is for recreating the run, and a reviewer supplies their own.
 */
export const RunMcpServer = z
  .strictObject({
    name: line(64),
    transport: McpRunTransport,
    url: RunMcpUrl.optional(),
    command: line(200).optional(),
    args: z.array(z.string().max(400).refine(oneLine, 'one line: no line break')).max(RUN_MCP_MAX_ARGS).optional(),
    package: line(200).optional(),
    registry_name: RunMcpRegistryName.nullable().optional(),
  })
  .superRefine((m, ctx) => {
    const issue = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
    const remote = m.transport === 'streamable-http' || m.transport === 'sse';
    if (remote && m.url === undefined) issue('url', `a ${m.transport} server names its url`);
    if (!remote && m.url !== undefined) issue('url', `a ${m.transport} server has no url`);
    if (m.transport === 'stdio' && m.command === undefined) issue('command', 'a stdio server names the command it is launched with');
    if (m.transport !== 'stdio' && m.command !== undefined) issue('command', `a ${m.transport} server has no command`);
    if (m.transport !== 'stdio' && m.args !== undefined) issue('args', `a ${m.transport} server has no args`);
    if (m.transport === 'builtin' && m.package !== undefined) issue('package', 'a builtin server carries its name alone');
    if (m.transport === 'builtin' && m.registry_name !== undefined && m.registry_name !== null) issue('registry_name', 'a builtin server carries its name alone');
  });

/**
 * How a used server's name is matched to a declared one: lowercase, with `-`, `_`, ` ` and `.` all read as `_`
 * (Claude Code writes the server `claude.ai Gmail` into its tool names as `claude_ai_Gmail`).
 */
export function mcpNameKey(name: string): string {
  return name.toLowerCase().replace(/[-_ .]/g, '_');
}

/** How an entrant says the agent was run (`makefun bundle`'s flags); unverified. A bundle keeps it as manifest.declared. */
export const BundleDeclared = z.strictObject({
  harness: z.string().max(64).nullable(),
  harness_version: z.string().max(64).nullable(),
  model: z.string().max(128).nullable(),
  provider: z.string().max(128).nullable(),
  reasoning_effort: z.string().max(32).nullable(),
  notes: z.string().max(2000).nullable(),
});

const runRecordShape = {
  format: z.literal(RUN_RECORD_FORMAT),
  prompt: RunPrompt,
  system_prompt: RunSystemPrompt,
  /**
   * The instruction files' status. Optional: a kit below level 14 writes none, and a required field would make every
   * record it wrote unparseable (the schema is strict); the site's check notes its absence and never fails on it.
   */
  instructions: RunInstructions.optional(),
  /** Every MCP server the agent used; empty when it used none. */
  mcp_servers: z.array(RunMcpServer).max(RUN_MCP_MAX_SERVERS),
  /**
   * The parts of the run the upload cannot carry, as the entrant declares them (RunGap). Optional: a record that declares
   * none writes none, and every record written before the field (kit level 73, cli/version.ts RUN_GAPS_KIT_LEVEL) parses
   * as it did and reads exactly as before.
   */
  gaps: z.array(RunGap).min(1).max(RUN_GAPS_MAX).optional(),
};

type Issues = { addIssue: (issue: { code: 'custom'; path: (string | number)[]; message: string }) => void };

/** A server is listed once: two names with one mcpNameKey are the same server. */
function uniqueServers(r: { mcp_servers: ReadonlyArray<{ name: string }> }, ctx: Issues): void {
  const seen = new Map<string, string>();
  r.mcp_servers.forEach((m, i) => {
    const key = mcpNameKey(m.name);
    const first = seen.get(key);
    if (first !== undefined) ctx.addIssue({ code: 'custom', path: ['mcp_servers', i, 'name'], message: `${m.name} is the server ${first} already listed` });
    else seen.set(key, m.name);
  });
}

/**
 * A record's declared gaps agree with the rest of it: the system prompt's status is `gap` exactly where a system-prompt
 * gap is declared; each kind is declared once (an in-process-mcp gap once a server, by mcpNameKey); and the server an
 * in-process-mcp gap names is listed among mcp_servers, builtin. A record with no gaps and no `gap` status (every record
 * written before the field) holds nothing here.
 */
function gapsAgree(r: { system_prompt: { status: string }; mcp_servers: ReadonlyArray<{ name: string; transport: string }>; gaps?: ReadonlyArray<{ kind: string; server?: string }> }, ctx: Issues): void {
  const gaps = r.gaps ?? [];
  const declared = gaps.some((g) => g.kind === 'system-prompt');
  if (r.system_prompt.status === 'gap' && !declared) ctx.addIssue({ code: 'custom', path: ['system_prompt', 'status'], message: 'a gap system prompt is declared as a system-prompt gap (gaps), which says why' });
  if (declared && r.system_prompt.status !== 'gap') ctx.addIssue({ code: 'custom', path: ['system_prompt', 'status'], message: `a system-prompt gap is declared, so the system prompt's status is gap, not ${r.system_prompt.status}` });
  const seen = new Set<string>();
  gaps.forEach((g, i) => {
    const key = g.kind === 'in-process-mcp' ? `${g.kind}\u0000${mcpNameKey(g.server ?? '')}` : g.kind;
    if (seen.has(key)) ctx.addIssue({ code: 'custom', path: ['gaps', i], message: `the ${g.kind} gap${g.server === undefined ? '' : ` for ${g.server}`} is declared already` });
    seen.add(key);
    if (g.kind !== 'in-process-mcp' || g.server === undefined) return;
    const listed = r.mcp_servers.find((m) => mcpNameKey(m.name) === mcpNameKey(g.server!));
    if (listed === undefined || listed.transport !== 'builtin') ctx.addIssue({ code: 'custom', path: ['gaps', i, 'server'], message: `an in-process-mcp gap's server (${g.server}) is listed among mcp_servers, builtin` });
  });
}

/** The run record (see the header). */
export const RunRecord = z
  .strictObject(runRecordShape)
  .superRefine(uniqueServers)
  .superRefine(gapsAgree);

/**
 * A strict entry's context list as its writer must make it: RunContextFile entries, each name once (two entries with
 * one name are refused, naming the second), at most RUN_CONTEXT_MAX_FILES. A kit checks the list it writes with this;
 * LooseRunFile reads a list that fails it as absent.
 */
export const RunContextList = z
  .array(RunContextFile)
  .max(RUN_CONTEXT_MAX_FILES)
  .superRefine((list, ctx) => {
    const seen = new Set<string>();
    list.forEach((c, i) => {
      if (seen.has(c.name)) ctx.addIssue({ code: 'custom', path: [i, 'name'], message: `${c.name} is listed already` });
      else seen.add(c.name);
    });
  });

/**
 * A loose upload's makefun-run.json: the run record and the agent facts a bundle would keep in manifest.declared, and
 * the context files riding beside it, a strict entry's or a loose upload's (RunContextList; optional: a kit that sends
 * none writes none, and every run file written before it still parses). From the full-context cutoff those parts are
 * what the site counts (see the header): an `instructions` part an instruction file, a `system-prompt` part an
 * uploaded system prompt, a begun-before part named under PARENT_CHAT_PART_DIR a parent chat. Only the run file
 * carries `context`: the run record a bundle's manifest holds, and the one ingest stores (transcripts/ingest.ts
 * runRecordOf), never do.
 *
 * `context` is never a reason to refuse a run file, and so never one to refuse an entry: a value that is not a whole
 * RunContextList (null, a bad name, a name twice, past RUN_CONTEXT_MAX_FILES) reads as no list (`.catch(undefined)`:
 * the key parses to undefined), the intake then takes no context part, and every other field stays exactly as strict.
 * The whole list goes rather than its bad entries, so what the server takes is either the list the signed run file
 * names, as written, or nothing.
 */
export const LooseRunFile = z
  .strictObject({ ...runRecordShape, declared: BundleDeclared, context: RunContextList.optional().catch(undefined) })
  .superRefine(uniqueServers)
  .superRefine(gapsAgree);

/**
 * Openings of a first user message that an agent or a harness wrote, not the person: a hand-off from another
 * session, or a continuation after the context was compacted. Each is an exact known opening, anchored at the
 * start: a false match would reject an honest entry's typed prompt, so nothing broader goes here.
 */
export const HANDOFF_PROMPT_MARKERS: readonly RegExp[] = [
  // A session another agent session started (the example entry https://make.fun/s/01a1dce6-af3f-70d6-9c6b-7f161cd050c7,
  // claude-code 2.1.321: its one session opens with this hand-off).
  /^\s*Background \(from the session that started this one\)/i,
  // Claude Code's continuation after compaction (tests/fixtures/transcripts/claude-stream/cowork-audit.jsonl,
  // tests/fixtures/transcripts/qoder/projects/-Users-user-projects-wordcount/5f0c2a9e-3b7d-4e1f-8a6c-9d2b4e7f1a30.jsonl).
  /^\s*This session is being continued from a previous conversation/i,
  // Goose's continuation after compaction (tests/fixtures/transcripts/goose/rows.json, its context_mgmt message).
  /^\s*Your context was compacted\. The previous message contains a summary of the conversation so far/i,
  // Devin's lead handing work to its sidekick (tests/fixtures/transcripts/devin/rows.json).
  /^\s*<lead_handoff>/i,
  // Hermes Agent's compaction hand-off, agent/context_compressor.py SUMMARY_PREFIX and LEGACY_SUMMARY_PREFIX
  // (tests/fixtures/transcripts/hermes/rows.json, the first row of session 20261108_150210_778899). The reader flags that
  // row itself (transcripts/hermes.ts: injected, compact_summary), so no session yields it as an opening; this holds a
  // record's own text to it, whatever its origin.
  /^\s*\[CONTEXT COMPACTION\b/,
  /^\s*\[CONTEXT SUMMARY\]:/,
];

/** Whether `text` opens as an agent's or a harness's hand-off rather than the person's own words (HANDOFF_PROMPT_MARKERS). */
export function isHandoffPrompt(text: string): boolean {
  return HANDOFF_PROMPT_MARKERS.some((re) => re.test(text));
}

/** A Cosmos chat's new session rebuilt from its earlier one's hand-off: a continuation, once the preambles are stripped. */
export const COSMOS_REBUILD_OPENING = /^\s*\[context-rebuild\]/;
/** A Cosmos worker brief's opening, once the preambles are stripped. */
export const COSMOS_BRIEF_OPENING = /^\s*\[goal-ledger\]/;
/**
 * Openings of a first user message, once stripHarnessPreambles has run, that a harness wrote to start a session from
 * another one's work: a Cosmos worker's brief and a Cosmos chat's rebuild. They are kept apart from
 * HANDOFF_PROMPT_MARKERS on purpose: that list decides whether a record's own prompt text is refused as a hand-off on
 * stored entries, and widening it would change those verdicts. These only tell that a session's opening is not the
 * person's prompt, so its parent chats must ride with it (opensAsBrief).
 */
export const BRIEF_OPENING_MARKERS: readonly RegExp[] = [COSMOS_BRIEF_OPENING, COSMOS_REBUILD_OPENING];

/** The harness wrappers stripped before an opening is read: whole tagged sections, and a block opening one never closed. */
const PREAMBLE_SECTIONS = /<(chat-instructions|system-reminder)>[\s\S]*?<\/\1>/g;
const UNCLOSED_PREAMBLE = /^\s*<(chat-instructions|system-reminder)>/;

/**
 * A first user message's text with the harness's wrappers taken out: every whole `<chat-instructions>` and
 * `<system-reminder>` section is removed, and a block that still opens one it never closed is dropped whole, as is a
 * block left blank. Given several blocks (a message's text parts), the ones left are joined by a blank line; `''` when
 * none is left.
 */
export function stripHarnessPreambles(text: string | readonly string[]): string {
  const blocks: string[] = [];
  for (const t of typeof text === 'string' ? [text] : text) {
    const s = t.replace(PREAMBLE_SECTIONS, '');
    if (UNCLOSED_PREAMBLE.test(s) || s.trim() === '') continue;
    blocks.push(s);
  }
  return blocks.join('\n\n');
}

/**
 * Whether a first user message opens as something other than the person's own prompt, once stripHarnessPreambles has
 * run: a hand-off or continuation (isHandoffPrompt) or a harness brief (BRIEF_OPENING_MARKERS). False when nothing is
 * left once the preambles go.
 */
export function opensAsBrief(text: string | readonly string[]): boolean {
  const s = stripHarnessPreambles(text);
  if (s.trim() === '') return false;
  return isHandoffPrompt(s) || BRIEF_OPENING_MARKERS.some((re) => re.test(s));
}

/**
 * Whether one user message's text blocks say `prompt`: joined by a line break as read, or with the harness's wrappers
 * taken out (stripHarnessPreambles: Claude Code in the desktop app stores an injected `<system-reminder>` block in the
 * same first message as the person's words). `same` compares two texts: samePrompt by default; the site passes its
 * promptOpens (server/entries/run-record.ts), which also takes one redacted under another context, and the kit's bundle
 * calls the site's reading (typedPromptMatches, holdsPrompt), so kit and site read an opening alike.
 */
export function saysPrompt(texts: readonly string[], prompt: string, same: (opening: string, prompt: string) => boolean = samePrompt, wrapped: WrappedReading = false): boolean {
  if (same(texts.join('\n'), prompt)) return true;
  const stripped = stripHarnessPreambles(texts);
  if (stripped.trim() !== '' && same(stripped, prompt)) return true;
  if (!wrapped) return false;
  // The wrapped reading (SUP-008492): the person's words after a wrapper harness's own notes in the same message.
  if (saysAfterWrapperNotes(texts, prompt, same) || (stripped.trim() !== '' && saysAfterWrapperNotes([stripped], prompt, same))) return true;
  // Its full form (SUP-014515): the person's words inside T3 Code's <user_request> section.
  return wrapped === true && (saysInT3UserRequest(texts, prompt, same) || (stripped.trim() !== '' && saysInT3UserRequest([stripped], prompt, same)));
}

/**
 * Which wrapped readings saysPrompt takes: `true` every one (an Orca chat's notes before the person's words, and T3
 * Code's <user_request> section: the kit's, and the site's for an entry received from T3_USER_REQUEST_READ_FROM),
 * `'orca-notes'` the Orca reading alone (the site's for an entry received from ORCA_NOTES_READ_FROM up to that start),
 * `false` none (server/entries/run-record.ts runRecordSteps). Each reading only adds matches.
 */
export type WrappedReading = boolean | 'orca-notes';

/**
 * How T3 Code opens a prompt it sends with its own instructions (pingdotgg/t3code at 3693a811fe,
 * packages/provider-core/src/server/orchestrationInstructions.ts): t3AcpPromptWithInstructions, an ACP agent's first
 * prompt (Antigravity, Kiro, Grok and the other ACP agents it drives), writes `<t3_code_instructions>\n…\n
 * </t3_code_instructions>\n\n<user_request>\n<the person's words>\n</user_request>`; t3OrchestrationPrompt, a provider
 * whose instructions ride on the prompt, the same with `<t3_code_orchestration_instructions>…`. A whole instructions
 * section, then the <user_request> tag.
 */
const T3_REQUEST_OPENING = /^\s*<(t3_code_instructions|t3_code_orchestration_instructions)>[\s\S]*?<\/\1>\s*<user_request>/;
/**
 * The fixed texts of T3 Code's runtime block (pingdotgg/t3code at 3693a811fe, packages/provider-core/src/server/
 * runtimeInstructions.ts, copied verbatim): the body of PULL_REQUEST_LINKING_INSTRUCTIONS, the two lines of
 * AGENT_FEEDBACK_INSTRUCTIONS ("on-request", "auto"), and the head line of buildWorkspaceInstructions' list.
 */
const T3_PULL_REQUEST_LINKING = "Link each PR you create, take over, or push to: link_pull_request, or link_pull_requests for several, full URL, every stack layer, as your next call. Host tools don't link for you. If linking fails, say so. Skip PRs you only read or review and PRs named only as background. Call watch_pull_request when asked to monitor or babysit, or when work you were asked to do, such as a merge, still waits on checks or reviews, even after an earlier unwatch. Finish any needed branch update and push first, then watch and end your turn. Otherwise act now or hand back. Delegated children never watch, even if the brief says babysit. After PR work, a child's last line is: PR <full URL>, head <SHA>, checks and reviews <state>. Links and watches persist across pushes. For PR waits, no sleep, loops, gh --watch, Monitor or ScheduleWakeup. Before handback, call unwatch_pull_request on any PR you watch. When pull_request_* tools are listed, use them, not gh or cafe, to read, list, open, edit, review, reply on, close, or merge PRs, and ci_logs and ci_rerun for their checks. pull_request_create links for you.\nIf available, call link_issue for each issue you take on or file, even via CLI; skip issues you only read.";
const T3_FEEDBACK_LINES: readonly string[] = [
  "Use `t3_feedback` only when the user asks you to send T3 feedback.",
  "`t3_feedback` reports are wanted and cheap. Send one, then continue, when a T3 tool or `t3` command fails or gives a wrong result, the user corrects how you use T3 Code, or a T3 capability you looked for is missing. Once per problem; also when the user asks. Only about T3 Code, never the user's code or other tools.",
];
const T3_WORKSPACE_HEAD = "This project spans several folders. Each Git repository has its own history and branches: run Git commands inside the repository you change, and commit each one separately.";
const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/**
 * What may follow T3 Code's </user_request> in the same message: nothing, or its runtime block, sent beside the prompt as
 * a text block of its own, which a harness storing the prompt as one text joins after it, exactly as
 * buildRuntimeInstructions writes it: one `<runtime_info>` line of T3 Code's opening words; then, optionally, its
 * `<pull_request_linking>` section word for word; optionally one of its two agent-feedback lines word for word;
 * optionally its `<workspace_folders>` list (its head line, the working directory, one `- <name> (Git repository|folder):
 * <path>` line a folder, the count left out: names and paths carry no angle brackets, T3 Code strips them). Anything
 * else there (text after a closed block, a block left open, a list or a feedback line of other words) is more than T3
 * Code wrote, so the message is not read apart.
 */
const T3_RUNTIME_TAIL = new RegExp(
  [
    "^\\s*(?:<runtime_info>In case you're asked: you are running in T3 Code[^\\n<>]*</runtime_info>",
    `(?:\\n\\n<pull_request_linking>\\n${escapeRegExp(T3_PULL_REQUEST_LINKING)}\\n</pull_request_linking>)?`,
    `(?:\\n(?:${T3_FEEDBACK_LINES.map(escapeRegExp).join('|')}))?`,
    `(?:\\n\\n<workspace_folders>\\n${escapeRegExp(T3_WORKSPACE_HEAD)}(?:\\n- Your working directory: [^\\n<>]*)?(?:\\n- [^\\n<>]+ \\((?:Git repository|folder)\\): [^\\n<>]*)*(?:\\n- Not listed: \\d+ more)?\\n</workspace_folders>)?`,
    ')?\\s*$',
  ].join(''),
);
const T3_REQUEST_CLOSE = /<\/user_request>/g;

/**
 * Whether a message T3 Code sent with its own instructions (T3_REQUEST_OPENING) carries `prompt` as the person's words:
 * the text of its <user_request> section is the prompt (`same`), and nothing but T3 Code's runtime block follows the
 * section (T3_RUNTIME_TAIL). T3 Code's instructions never count as the person's words, and neither does part of the
 * section. SUP-014515: an Antigravity conversation T3 Code drove stores the whole wrapper as its first message
 * (transcripts/antigravity.ts takes off agy's own <USER_REQUEST> envelope, not T3 Code's lower-case one).
 */
export function saysInT3UserRequest(texts: readonly string[], prompt: string, same: (opening: string, prompt: string) => boolean = samePrompt): boolean {
  const joined = texts.join('\n');
  const open = T3_REQUEST_OPENING.exec(joined);
  if (open === null || normalizePrompt(prompt) === '') return false;
  const body = joined.slice(open[0].length);
  for (const close of body.matchAll(T3_REQUEST_CLOSE)) {
    if (!T3_RUNTIME_TAIL.test(body.slice(close.index! + close[0].length))) continue;
    if (same(body.slice(0, close.index), prompt)) return true;
  }
  return false;
}

/**
 * How a message Orca's chat sent opens: its own label, `[Orca: …]` or `[Orca rules update: …]` (stablyai/orca
 * src/main/native-chat/agent-session-wire/structured-agent-session-automation-results.ts withRideAlong joins its notes,
 * its rules and the bot's memory and the person's words with a blank line, one text block). Never Orca's dispatch brief
 * ("You are working inside Orca, a multi-agent IDE."): that is a worker's opening, and reading it as a preamble would
 * flip stored typed records (22 on the replica, 2026-11-29), so it is not read here.
 */
export const WRAPPER_NOTES_OPENING = /^\s*\[Orca(?: rules update)?:/;

/**
 * Whether a message whose text opens with a wrapper harness's own notes (WRAPPER_NOTES_OPENING) carries `prompt` as the
 * person's words after them: some part of it after a blank line, running to the message's end and opening with no such
 * label itself, or, where it has several text blocks, its last one, is the prompt (`same`). The shortest such part is
 * tried first, and none much longer than the prompt (twice it and 1000 characters more) is tried at all, so a long
 * message costs little. The person's words may hold blank lines of their own: each start is tried, the whole rest read.
 * Additive only (saysPrompt's `wrapped`): a message the reading without it takes, it takes too.
 */
export function saysAfterWrapperNotes(texts: readonly string[], prompt: string, same: (opening: string, prompt: string) => boolean = samePrompt): boolean {
  const joined = texts.join('\n');
  if (!WRAPPER_NOTES_OPENING.test(joined) || normalizePrompt(prompt) === '') return false;
  const longest = prompt.length * 2 + 1000;
  const tails: string[] = [];
  for (const m of joined.matchAll(/\n[ \t]*\n/g)) tails.push(joined.slice(m.index! + m[0].length));
  if (texts.length > 1) tails.push(texts[texts.length - 1]!);
  for (const tail of tails.sort((a, b) => a.length - b.length)) {
    if (tail.length > longest) break;
    if (normalizePrompt(tail) === '' || WRAPPER_NOTES_OPENING.test(tail)) continue;
    if (same(tail, prompt)) return true;
  }
  return false;
}

/**
 * How a scheduler's task message opens (SUP-016133): its own label, `[WORKER TASK]`, then the job's header and the
 * task's configured prompt, sent into the session the scheduler starts (injected or not, as the harness writes it). Only
 * this label: a message without it is read whole, as ever.
 */
export const SCHEDULER_TASK_OPENING = /^\s*\[WORKER TASK\]/;

/**
 * One line of a scheduler task's header after its label: `key: value` (the Muse app writes `job_id: <id>` and
 * `mode: task`). The header is the label's own line and these lines after it; its body starts after them and any
 * blank lines (schedulerTaskParts).
 */
const SCHEDULER_TASK_HEADER_LINE = /^[ \t]*[A-Za-z][\w.-]*:(?:[ \t][^\r\n]*)?(?:\r?\n|$)/;

/**
 * Where a scheduler task's configured prompt is marked inside its body: a `[BODY]` line, the Muse app's (its preamble
 * says "the following `[BODY]` and context blocks"); the prompt runs from the line after it. A `[BODY]` that ends its
 * line, alone on it or after other words (42 of 138 envelopes entrants copied on 2026-12-07 glue it to the preamble's last
 * sentence, `…says.[BODY]`), and is not in backticks: the preamble's own mention of it (`` `[BODY]` ``, mid-sentence) is
 * no marker. The first such one counts. A line break may be CRLF.
 */
const SCHEDULER_TASK_BODY_MARKER = /(?<!`)\[BODY\][ \t]*(?:\r?\n|$)/;

/**
 * Where a block of a scheduler task's body may end: a line that is only one of the Muse app's own context section
 * names (`[GOAL CONTEXT]`, `[GOAL GUIDE]`, `[RUN CONTEXT]`, `[EXECUTION PHASE FENCE]`, `[OUTPUT LANGUAGE]`, as the
 * envelopes entrants copied on 2026-12-07 hold them). Any other bracketed line (a configured prompt's own `[TASK]` or
 * `[DEPLOY]`) stays inside the body. A line break may be CRLF.
 */
const SCHEDULER_TASK_SECTION_LINE = /(?:^|\r?\n)[ \t]*\[(?:GOAL CONTEXT|GOAL GUIDE|RUN CONTEXT|EXECUTION PHASE FENCE|OUTPUT LANGUAGE)\][ \t]*(?=\r?\n|$)/g;

/**
 * A scheduler's task message `text` (it opens with SCHEDULER_TASK_OPENING, `label` its match) taken apart. Its header
 * is the label's line, then its `key: value` lines (SCHEDULER_TASK_HEADER_LINE); its body starts after them and any
 * blank lines. Its configured prompt starts on the line after the first `[BODY]` marker in the body
 * (SCHEDULER_TASK_BODY_MARKER), or, with none, where the body starts, and runs to a section line
 * (SCHEDULER_TASK_SECTION_LINE) or the message's end. `starts`: where a part read as the configured prompt starts (the
 * marker's line and the line after it, or the body's start); `ends`: where it may end (every section line after the
 * prompt's start, and the message's end). Null when the configured prompt up to the first of those ends is blank: a
 * header alone, or over an empty `[BODY]` or a body of section lines only, holds no prompt.
 */
function schedulerTaskParts(text: string, label: RegExpExecArray): { starts: readonly number[]; ends: readonly number[] } | null {
  const line = text.indexOf('\n', label[0].length);
  let at = line < 0 ? text.length : line + 1;
  for (let m = SCHEDULER_TASK_HEADER_LINE.exec(text.slice(at)); m !== null && m[0] !== '' && at < text.length; m = SCHEDULER_TASK_HEADER_LINE.exec(text.slice(at))) at += m[0].length;
  const body = at + (/^\s*/.exec(text.slice(at))?.[0].length ?? 0);
  // A matched line's own start, after the line break the match takes in before it (the marker's match also takes in the
  // line break before a section line right under it).
  const lineStart = (m: RegExpMatchArray): number => m.index! + (/^\r?\n/.exec(m[0])?.[0].length ?? 0);
  const marker = SCHEDULER_TASK_BODY_MARKER.exec(text.slice(body));
  const from = marker === null ? body : body + marker.index + marker[0].length;
  const ends = [...text.matchAll(SCHEDULER_TASK_SECTION_LINE)].map(lineStart).filter((e) => e >= from);
  ends.push(text.length);
  if (normalizePrompt(text.slice(from, ends[0])) === '') return null;
  return { starts: marker === null ? [body] : [body + lineStart(marker), from], ends };
}

/**
 * Whether a scheduler's task message (SCHEDULER_TASK_OPENING, as read or with the harness's wrappers taken out:
 * stripHarnessPreambles) holds `prompt`, the task's configured prompt (SUP-016133; narrowed by kit level 151, run review
 * 56): the configured prompt the message carries after its header is not blank (schedulerTaskParts), and either the whole
 * message is the prompt, or that configured prompt is (`same`): its `[BODY]` block (with or without the marker's line) or,
 * where it marks none, the body from its start, running to a Muse section line (SCHEDULER_TASK_SECTION_LINE: the next one or
 * any later one, so an entrant who took the context sections after it too is still read) or the message's end. So the
 * header alone (its label's line or its `job_id:`/`mode:` lines), a line or paragraph of the scheduler's own after the
 * configured prompt or in its preamble, a header over an empty body, and a body that is another job's never hold it: every
 * part read starts where the configured prompt starts. A part that is a hand-off or a brief (isHandoffPrompt,
 * opensAsBrief) or opens with the label again is never it, and none much longer than the prompt (twice it and 1000
 * characters more) is tried, so a long message costs little. The chain rule reads it for a scheduled or handed-off prompt
 * only (server/entries/run-record.ts holdsPrompt), never a typed one: the scheduler wrote the message, not the person.
 */
export function saysInSchedulerTask(texts: readonly string[], prompt: string, same: (opening: string, prompt: string) => boolean = samePrompt): boolean {
  if (normalizePrompt(prompt) === '') return false;
  const longest = prompt.length * 2 + 1000;
  const stripped = stripHarnessPreambles(texts);
  for (const text of [texts.join('\n'), ...(stripped.trim() === '' ? [] : [stripped])]) {
    const label = SCHEDULER_TASK_OPENING.exec(text);
    if (label === null) continue;
    const parts = schedulerTaskParts(text, label);
    if (parts === null) continue;
    if (same(text, prompt)) return true;
    for (const s of parts.starts) {
      for (const e of parts.ends) {
        if (e <= s) continue;
        if (e - s > longest) break;
        const part = text.slice(s, e);
        if (normalizePrompt(part) === '' || SCHEDULER_TASK_OPENING.test(part) || isHandoffPrompt(part) || opensAsBrief(part)) continue;
        if (same(part, prompt)) return true;
      }
    }
  }
  return false;
}

/**
 * Whether one user message's text blocks are `prompt` as the person's own words: they say it (saysPrompt, `wrapped` its
 * wrapped reading) and open as no hand-off or brief (isHandoffPrompt, opensAsBrief).
 */
export function isPersonPrompt(texts: readonly string[], prompt: string, same: (opening: string, prompt: string) => boolean = samePrompt, wrapped: WrappedReading = false): boolean {
  if (isHandoffPrompt(texts.join('\n')) || opensAsBrief(texts)) return false;
  return saysPrompt(texts, prompt, same, wrapped);
}

/** `s` as samePrompt compares it: NFC, every run of whitespace (line breaks included) one space, trimmed. */
export function normalizePrompt(s: string): string {
  return s.normalize('NFC').replace(/\s+/g, ' ').trim();
}

/** Whether two prompts say the same words: equal once each is normalizePrompt'd. */
export function samePrompt(a: string, b: string): boolean {
  return normalizePrompt(a) === normalizePrompt(b);
}

export type RunPromptOriginT = z.infer<typeof RunPromptOrigin>;
export type RunPromptT = z.infer<typeof RunPrompt>;
export type SystemPromptStatusT = z.infer<typeof SystemPromptStatus>;
export type RunSystemPromptT = z.infer<typeof RunSystemPrompt>;
export type InstructionsStatusT = z.infer<typeof InstructionsStatus>;
export type RunInstructionsT = z.infer<typeof RunInstructions>;
export type McpRunTransportT = z.infer<typeof McpRunTransport>;
export type RunMcpServerT = z.infer<typeof RunMcpServer>;
export type RunGapKindT = z.infer<typeof RunGapKind>;
export type RunGapT = z.infer<typeof RunGap>;
export type RunRecordT = z.infer<typeof RunRecord>;
export type LooseRunFileT = z.infer<typeof LooseRunFile>;
export type RunContextRoleT = z.infer<typeof RunContextRole>;
export type RunContextFileT = z.infer<typeof RunContextFile>;
export type BundleDeclaredT = z.infer<typeof BundleDeclared>;
