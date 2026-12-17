// Whether a landing's query names a paid ad. The owner's ask (2026-11-10): "Don't show the beta sheet to visitors
// arriving from ads. For example, skip it for any visit that comes in with ad tracking tags." ONE rule for every
// reader, so no copy of it drifts (#1913, SUP-021134):
//
//   PAID_MEDIUMS     the paid-medium list: the site's, the server's and the GA audit's (.cosmos/skills/ga-audit
//                    tracking-plan.json attribution.paid_mediums, held equal by tests/unit/ga4-plan.test.ts)
//   PAID_MEDIUM_PATTERN  GA's paid shape (tracking-plan.json attribution.paid_medium_regex, held equal there too): a
//                    medium of that shape is paid as well, so any ad tag GA would call paid (cpm, paidsearch,
//                    retargeting) skips the sheet as the owner asked
//   isPaidMedium     the paid verdict on a raw utm_medium: its acqTag in PAID_MEDIUMS or of PAID_MEDIUM_PATTERN's shape
//   PAID_CLICK_IDS   the click ids that mark a paid click alone: every one GA4 keeps (contracts/ga4.ts GA4_CLICK_IDS)
//                    but fbclid, which Facebook adds to organic links too
//   AD_META_SOURCES  the utm_source values beside fbclid that make a Meta ad (GA4_REFERRAL_CLICK_ID_SOURCES.fbclid,
//                    src/lib/brand.ts META_JOIN_SOURCES: tests/unit/acquisition-contract.test.ts holds them equal)
//   adTaggedQuery    the rule over a query: src/lib/adLanding.ts adTagged, server/http/first-frame.ts adLandingMayMove
//   AD_TAGGED_JS     the same rule as one browser expression over `q` (a URLSearchParams in scope), written into the
//                    inline scripts that run before the app (src/frame/earlyWelcomeScript.ts, server/http/assets.ts);
//                    tests/unit/ad-landing.test.ts runs it and holds it equal to adTaggedQuery
//
// The rule, in order:
//   1. a paid utm_medium (isPaidMedium: its acqTag in PAID_MEDIUMS or of GA's paid shape; `Paid Social` is paid_social)
//      is an ad;
//   2. a paid click id (PAID_CLICK_IDS) with a value is an ad WHATEVER the utm_medium: an ad tracking tag, as the owner
//      asked and main always read it (?gclid=1&utm_medium=organic skips the sheet, though contracts/acquisition.ts
//      acquisitionOf files that touch google / organic: the record keeps the medium the landing names);
//   3. else a utm_medium that is present (non-empty) and not paid (organic, social, email, referral, sponsorship, one of
//      spaces alone) is no ad;
//   4. else fbclid with a value beside a Meta utm_source is an ad (#1859: Facebook adds fbclid to organic links too, so
//      beside a medium that is not paid it is none, step 3).
// An empty utm_medium is absent, as acquisitionOf's `||` reads it; a click id with a blank value is no click. No Node
// APIs and no DOM.

import { ACQ_TAG_MAX, acqTag } from './acquisition.ts';
import { GA4_CLICK_IDS, GA4_REFERRAL_CLICK_ID_SOURCES } from './ga4.ts';

/** The utm_medium values a paid ad carries, as acqTag stores them. */
export const PAID_MEDIUMS: readonly string[] = Object.freeze(['paid_social', 'paidsocial', 'paid', 'cpc', 'ppc', 'display', 'paid_search']);

/** GA's paid-medium shape (its Paid channels' regex, the GA audit's attribution.paid_medium_regex), over a lowercased tag. */
export const PAID_MEDIUM_PATTERN = '^(.*cp.*|ppc|retargeting|paid.*)$';
const PAID_MEDIUM_RE = new RegExp(PAID_MEDIUM_PATTERN);

/** Whether a raw utm_medium is paid: its acqTag in PAID_MEDIUMS or of GA's paid shape (PAID_MEDIUM_PATTERN); false for none. */
export function isPaidMedium(medium: string | null | undefined): boolean {
  const tag = acqTag(medium);
  return tag !== null && (PAID_MEDIUMS.includes(tag) || PAID_MEDIUM_RE.test(tag));
}

/** The click ids that mark a paid click alone: every one GA4 keeps but fbclid. */
export const PAID_CLICK_IDS: readonly string[] = Object.freeze(Object.keys(GA4_CLICK_IDS).filter((key) => key !== 'fbclid'));

/** The utm_source values (trimmed, lowercased) beside fbclid that make a Meta ad: a frozen copy. */
export const AD_META_SOURCES: readonly string[] = Object.freeze([...GA4_REFERRAL_CLICK_ID_SOURCES.fbclid]);

/** One of the query's values, trimmed; '' for none. */
const valueOf = (query: URLSearchParams, key: string): string => (query.get(key) ?? '').trim();

/** Whether a landing's query names a paid ad: see the header. */
export function adTaggedQuery(query: URLSearchParams): boolean {
  const medium = query.get('utm_medium');
  if (medium && isPaidMedium(medium)) return true;
  if (PAID_CLICK_IDS.some((key) => valueOf(query, key) !== '')) return true;
  if (medium) return false;
  return valueOf(query, 'fbclid') !== '' && AD_META_SOURCES.includes(valueOf(query, 'utm_source').toLowerCase());
}

/** A string matched as itself inside a regular expression. */
const reLiteral = (s: string): string => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/**
 * isPaidMedium's verdict on a tag as one regular expression's source: GA's shape, or one of the PAID_MEDIUMS outside it
 * (display), the same answer in fewer characters than the list (the inline scripts' size budget).
 */
const PAID_TAG_RE_SOURCE = [PAID_MEDIUM_PATTERN, ...PAID_MEDIUMS.filter((m) => !PAID_MEDIUM_RE.test(m)).map((m) => `^${reLiteral(m)}$`)].join('|');

/**
 * adTaggedQuery as one browser expression over `q` (a URLSearchParams the script declares), true for a paid ad's
 * landing, else false, its steps in adTaggedQuery's order (a paid medium; a paid click id; a present medium none; fbclid
 * beside Meta). It declares nothing in its script's scope; its acqTag is restated, its trim left to the replaces
 * (whitespace at either end is a run outside [a-z0-9._-], so a `_` the next one drops) and an empty answer acqTag's
 * null, which no paid shape matches. Short: the invite landing's early-reads script holds a size budget
 * (tests/unit/assets-early-reads.test.ts).
 */
export const AD_TAGGED_JS =
  `((m,v)=>!!m&&/${PAID_TAG_RE_SOURCE}/.test(m.toLowerCase().replace(/[^a-z0-9._-]+/g,"_").replace(/^_+|_+$/g,"").slice(0,${ACQ_TAG_MAX}).replace(/_+$/,""))` +
  `||${JSON.stringify(PAID_CLICK_IDS)}.some(k=>v(k))||!m&&v("fbclid")!==""&&${JSON.stringify(AD_META_SOURCES)}.includes(v("utm_source").toLowerCase()))` +
  `(q.get("utm_medium"),k=>(q.get(k)??"").trim())`;
