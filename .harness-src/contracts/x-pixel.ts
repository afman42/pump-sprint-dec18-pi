// make.fun's X (Twitter) pixel rig55 and the conversion events made for it in X Ads Manager (ad account makedotfun
// 18ce55yaggf, Events manager, 2026-12-08): the one list both reporters name, so a conversion the page's pixel and the
// server's Conversions API both report carries one event id and one conversion_id, and X counts it once.
//
//   the page     src/lib/xPixel.ts: twq('event', <id>, params) through index.html's pixel, never in the iPhone app
//   the server   server/x-conversions.ts sends, server/accounts/x-conversions-report.ts decides what and when
//
// Every event was made "Define with code" (it takes parameters and the Conversions API), with the default attribution
// windows (30 days post-engagement, 1 day post-view) and its website activity audience on.

/** make.fun's X pixel: public, since every page's HTML loads it. */
export const X_PIXEL_ID = 'rig55';

/** Each event's id as Ads Manager names it (Events manager > the event > Install event). */
export const X_EVENTS = /* @__PURE__ */ Object.freeze({
  /** "Sign up" (type Sign up): a new account made in a browser. The server and the page, one conversion_id (X_SIGNUP_COOKIE). */
  signUp: 'tw-rig55-rmno1',
  /** "Entry submitted" (Custom): an entry an account submits, from a browser or an agent. The server, and the page for a browser's. */
  entrySubmitted: 'tw-rig55-rmnoc',
  /** "Bounty funded" (Purchase): a sponsor's bounty paid for and approved, with its USD value. The server alone. */
  bountyFunded: 'tw-rig55-rmnog',
  /** "Bounty proposal" (Custom): a sponsor's proposal submitted, with its USD value. The server and the page. */
  bountyProposal: 'tw-rig55-rmnoj',
  /** "Bounty page view" (Page view): a bounty's page drawn. The page alone. */
  bountyPageView: 'tw-rig55-rmnok',
  /** "Agent prompt copied" (Custom): the agent prompt copied. The page alone. */
  agentPromptCopied: 'tw-rig55-rmnol',
} as const);

export type XEventKey = keyof typeof X_EVENTS;

/**
 * The cookie a browser sign-up's answer sets (not HttpOnly, a day, Path=/, SameSite=Lax), holding that sign-up's
 * conversion_id: the page's pixel reports Sign up under it once and clears it. The server alone mints the value.
 */
export const X_SIGNUP_COOKIE = 'mf_xsu';

/** The one host whose pages report conversions (src/lib/xPixel.ts): dev.make.fun, previews and local hosts send none, as the server's token is prod's alone. */
export const X_PIXEL_SITE_HOST = 'make.fun';

/** A conversion_id either side sends: 1 to 100 of A-Z a-z 0-9 _ -. */
export const X_CONVERSION_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;

/** The conversion_id of an entry's "Entry submitted": its submission id (a uuid). */
export const xEntryConversionId = (entryId: string): string => `entry_${entryId}`;

/** The conversion_id of a sponsor proposal's "Bounty proposal": its proposal id. */
export const xProposalConversionId = (proposalId: string): string => `proposal_${proposalId}`;

/** The content_type every event's `contents` names a bounty by (content_id: the bounty's slug). */
export const X_CONTENT_BOUNTY = 'bounty';

/** The currency of every value make.fun reports (sponsor prizes and deposits are USD). */
export const X_CURRENCY = 'USD';
