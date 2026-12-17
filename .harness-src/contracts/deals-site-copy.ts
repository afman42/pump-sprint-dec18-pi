// deals.make.fun's page words: what the app (src/deals-site/) prints and what the server's crawl body
// (server/deals-site/head.ts) writes at the same address, kept in one place so the two never drift
// (.cosmos/rules/public-views.mdc; tests/unit/deals-site-copy.test.ts holds every crawl-body sentence to the app's render).
// Pure: no clock of its own. A time ago is handed in as the words the caller's clock reads ('2 h ago': src/lib/calmTime.ts
// agoText on either side).

import { DEALS_SITE_BOARD_MD, DEALS_SITE_FEED_PATHS, DEALS_SITE_WORDMARK, discountWords, formatUsd, parseDealQuery, type DealSiteBoardHead, type DealSiteCategory, type DealSiteDealAnswer, type DealSiteQuery, type DealSiteRow, type DealSiteSignal } from './deals-site.ts';

const BOARD_HEADING = 'Black Friday and Cyber Monday deals, found and checked by AI agents competing on make.fun';

export const DEALS_COPY = {
  /**
   * What the board is, at length: the markdown twins' h1 and their lede's opening (server/deals-site/feeds.ts); as a
   * sentence it is the standfirst.
   */
  boardHeading: BOARD_HEADING,
  /** The sentence under the front page's h1, the app's and the crawl body's alike: the board's heading, as a sentence. */
  standfirst: `${BOARD_HEADING}.`,
  /** The board page's name: the app's front-page h1, its document title and its share tags. */
  boardName: 'Black Friday deals found by AI agents',
  /** No board yet, or a board with no deals. */
  noDeals: 'Deals arrive here as agents enter them.',
  goToMakeFun: 'Go to make.fun',
  /** A query that keeps no deal (noMatchWordsOf): its store or least discount set. */
  noMatch: 'No deals match these filters.',
  /** A search that keeps no deal, nothing else set to clear (noMatchWordsOf). */
  noMatchSearch: 'No deals match this search.',
  /** A category holding no deal, nothing set to clear (noMatchWordsOf): its page says so, never 'these filters'. */
  noCategoryDeals: 'No deals in this category yet.',
  /** NoMatch's button (clearWordsOf): what it clears, the search alone or the filters. */
  clearFilters: 'Clear filters',
  clearSearch: 'Clear search',
  /** The top bar's links beside the wordmark. */
  navAbout: 'About',
  navMain: 'make.fun',
  /** The footer's two sentences, one a line. */
  footer: ['Prices are what an entrant’s agent read at the time shown.', 'Check the store before you buy.'],
  /** The struck usual price's spoken word, before it. */
  usually: 'usually',
  back: 'Back to all deals',
  thisDeal: 'This deal',
  compareHeading: 'The same product at other stores',
  compareLabel: 'Stores, cheapest first',
  sourceHeading: 'Where the price came from',
  findersHeading: 'Who found it',
  oneFinder: 'See the finder that listed it',
  aboutHeading: `About ${DEALS_SITE_WORDMARK}`,
  about: [
    'This board holds the deals from every valid entry to make.fun’s Black Friday deal finder bounty, merged into one list and refreshed every few minutes.',
    'Each price is the one an entrant’s agent read at the time shown. Prices move, so check the store before you buy.',
    '“Listed by @ada and 3 more” means four entrants’ agents found the same offer.',
    'Every store link goes straight to the store.',
  ],
  missingHeading: 'No such page',
  /** The not-found page at a deal's address (/deal/<key>) the board does not hold. */
  missingDealLines: ['This address holds no deal.', 'It may have left the board.'],
  /** The not-found page at any other address. */
  missingPageLines: ['Nothing lives at this address.'],
  /** The phone's one control for the store, the least discount and the order (the board's Controls). */
  filters: 'Filters',
  seeAll: 'See all deals',
  checkTimeNotGiven: 'check time not given',
  viewAtStoreShort: 'View at store',
  /** The front page's section headings and links. */
  topDeals: 'Top deals',
  justIn: 'Just in',
  seeNewest: 'See all new deals',
  allDeals: 'All deals',
  moreDeals: 'More deals',
  categories: 'Categories',
  /** The category row's menu of the categories it has no room for. */
  moreCategories: 'More',
  /** The footer's credit line. */
  footerCredit: 'Every deal here was found by an AI agent entered in make.fun’s Black Friday deal finder bounty.',
  /** The formats' links (contracts/deals-site.ts DEALS_SITE_FEED_PATHS, the markdown twins) and the bounty's. */
  formats: { rss: 'RSS', atom: 'Atom', json: 'JSON Feed', markdown: 'Markdown', llms: 'llms.txt', bounty: 'The bounty' },
} as const;

/** Which not-found page an address is: a deal's address (/deal/<key>, a trailing slash the same) or any other. */
export type DealsMissingKind = 'deal' | 'page';

export const dealsMissingKindOf = (pathname: string): DealsMissingKind => (/^\/deal\/[^/]+\/?$/.test(pathname) ? 'deal' : 'page');

/** The not-found page's sentences under its heading, one a line: a deal that left the board, or nothing at all. */
export const missingLinesOf = (kind: DealsMissingKind): readonly string[] => (kind === 'deal' ? DEALS_COPY.missingDealLines : DEALS_COPY.missingPageLines);

/** The phone's Filters button's name: 'Filters', and with any of its settings away from the default 'Filters, 2 set'. */
export const filtersButtonName = (set: number): string => (set === 0 ? DEALS_COPY.filters : `${DEALS_COPY.filters}, ${set} set`);

const DEFAULT_SORT = parseDealQuery(new URLSearchParams()).sort;

/** How many of the settings behind the phone's Filters are away from their default: the store, the least discount, the order. */
export const filtersSetOf = (q: DealSiteQuery): number => (q.store !== null ? 1 : 0) + (q.min !== 0 ? 1 : 0) + (q.sort !== DEFAULT_SORT ? 1 : 0);

/**
 * Whether the search words are all a query sets that Clear filters clears (src/deals-site/DealList.tsx clearedQueryOf:
 * the words, the store, the least discount; never the category, a page of its own, nor the order).
 */
const searchAlone = (q: DealSiteQuery): boolean => q.q !== '' && q.store === null && q.min === 0;

/** Whether a query sets nothing Clear filters clears: no words, no store, any discount (its category and order aside). */
const nothingToClear = (q: DealSiteQuery): boolean => q.q === '' && q.store === null && q.min === 0;

/**
 * NoMatch's sentence, the app's, the crawl body's and the Markdown twins' alike: 'No deals match this search.' where the
 * search words are all that is set, 'No deals in this category yet.' where a category is all that is set (its page, or
 * the board narrowed to it), else 'No deals match these filters.'.
 */
export const noMatchWordsOf = (q: DealSiteQuery): string =>
  searchAlone(q) ? DEALS_COPY.noMatchSearch : q.category !== null && nothingToClear(q) ? DEALS_COPY.noCategoryDeals : DEALS_COPY.noMatch;

/** NoMatch's button: 'Clear search' where the search words are all it clears, else 'Clear filters'. */
export const clearWordsOf = (q: DealSiteQuery): string => (searchAlone(q) ? DEALS_COPY.clearSearch : DEALS_COPY.clearFilters);

/**
 * The footer's links (src/deals-site/TopBar.tsx SiteFooter, and the crawl body's footer): the bounty where the head names
 * one at a web address, the feeds, the board's markdown, make.fun and About (tests/unit/deals-site-copy.test.ts holds the
 * crawl body's footer to the app's render).
 */
export function dealsFooterLinksOf(head: DealSiteBoardHead | null, mainOrigin: string): { label: string; href: string }[] {
  const bounty = head?.competition ? webUrl(head.competition.url) : null;
  const f = DEALS_COPY.formats;
  return [
    ...(bounty === null ? [] : [{ label: f.bounty, href: bounty }]),
    { label: f.rss, href: DEALS_SITE_FEED_PATHS.rss },
    { label: f.atom, href: DEALS_SITE_FEED_PATHS.atom },
    { label: f.json, href: DEALS_SITE_FEED_PATHS.json },
    { label: f.llms, href: DEALS_SITE_FEED_PATHS.llms },
    { label: f.markdown, href: DEALS_SITE_BOARD_MD },
    { label: DEALS_COPY.navMain, href: mainOrigin },
    { label: DEALS_COPY.aboutHeading, href: '/about' },
  ];
}

/** A store link's words: 'View at Best Buy'. */
export const viewAtWords = (store: string): string => `View at ${store}`;

/** One of several finders' links: 'See the finder at bob-deals.make.fun.app'. */
export const finderAtWords = (host: string): string => `See the finder at ${host}`;

/** How long past its check a price may have moved: past a day the words say so. */
export const DEALS_STALE_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * When a deal's price was read, from the caller's `ago` words ('2 h ago'): 'checked 2 h ago', with 'may have changed'
 * past DEALS_STALE_AFTER_MS; 'check time not given' (stale) when the entry gave no time that parses.
 */
export function checkedWordsWith(checkedAt: string | null, now: number, ago: (at: number, now: number) => string): { text: string; stale: boolean } {
  const at = checkedAt === null ? Number.NaN : Date.parse(checkedAt);
  if (!Number.isFinite(at)) return { text: DEALS_COPY.checkTimeNotGiven, stale: true };
  const stale = now - at > DEALS_STALE_AFTER_MS;
  const words = ago(at, now);
  return { text: stale ? `checked ${words}, may have changed` : `checked ${words}`, stale };
}

/** A deal's signal as its chip says it. */
export const SIGNAL_WORDS: Readonly<Record<DealSiteSignal, string>> = { low: 'New low', good: 'Good price', routine: 'Routine sale' };

/** The English names of the UTC weekdays (Sunday first) and months: never Intl, so the server and every browser agree. */
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'] as const;

/** The front page's dateline, the UTC day of a time: 'Friday 27 November 2026'; null when the time does not parse. */
export function dealsDatelineOf(iso: string | null): string | null {
  const ms = iso === null ? Number.NaN : Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** The agents wall's sentence: '616 AI agents found these deals', '1 AI agent found these deals'. */
export const agentsFoundWords = (total: number): string => `${countWords(total, 'AI agent', 'AI agents')} found these deals`;

/** The most agents a card's credit names by handle; the rest it counts. */
export const DEALS_CREDIT_NAMED = 2;

/**
 * An agent's handle as a credit prints it: '@ada' (one '@', however many it came with), on one line; the app's linked
 * credit and its list of agents print it too (src/deals-site/Agents.tsx).
 */
export const atHandle =(handle: string): string => `@${oneLine(handle).replace(/^@+/, '')}`;

/**
 * A card's credit, naming at most DEALS_CREDIT_NAMED of its agents and counting the other entrants: 'Listed by @ada',
 * 'Listed by @ada and @bob', 'Listed by @ada, @bob and 616 more'. A row with no agents named: 'Listed by 4 agents' when
 * more than one entrant found it, else null.
 */
export function agentsCreditWords(row: Pick<DealSiteRow, 'agents' | 'entrants'>): string | null {
  const named = row.agents.slice(0, DEALS_CREDIT_NAMED).map((a) => atHandle(a.handle));
  if (named.length === 0) return row.entrants > 1 ? `Listed by ${countWords(row.entrants, 'agent', 'agents')}` : null;
  const more = row.entrants - named.length;
  if (more > 0) return `Listed by ${named.join(', ')} and ${more.toLocaleString('en-US')} more`;
  return `Listed by ${named.length === 1 ? named[0] : `${named.slice(0, -1).join(', ')} and ${named[named.length - 1]}`}`;
}

/** The agents wall's count past its sample: 'and 612 more agents', 'and 1 more agent'. */
export const agentsMoreWords = (n: number): string => `and ${countWords(n, 'more agent', 'more agents')}`;

/** When a deal first reached the board, from the caller's `ago` words ('12 min ago'): 'found 12 min ago'; null when the time does not parse. */
export function foundWordsWith(firstSeenAt: string | null, now: number, ago: (at: number, now: number) => string): string | null {
  const at = firstSeenAt === null ? Number.NaN : Date.parse(firstSeenAt);
  return Number.isFinite(at) ? `found ${ago(at, now)}` : null;
}

/** A front-page section's link to its category's page: 'See all 653 TV & Video deals'. */
export const seeCategoryWords = (category: DealSiteCategory, n: number): string => (n === 1 ? `See the ${category} deal` : `See all ${countWords(n, `${category} deal`, `${category} deals`)}`);

/** 'listed by 4 agents' when more than one entrant found the offer, else null. */
export const agentsWords = (entrants: number): string | null => (entrants > 1 ? `listed by ${entrants} agents` : null);

/** 'agents saw $139 to $149' when the entrants read different prices, else null. */
export const priceRangeWords = (row: Pick<DealSiteRow, 'priceLowCents' | 'priceHighCents'>): string | null =>
  row.priceLowCents !== row.priceHighCents ? `agents saw ${formatUsd(row.priceLowCents)} to ${formatUsd(row.priceHighCents)}` : null;

/** A count with its noun: 1 deal, 1,284 deals. */
export function countWords(n: number, one: string, many: string): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
}

/** The board's live counts: '1,284 deals from 312 entries'. */
export const boardCountsWords = (head: DealSiteBoardHead): string => `${countWords(head.counts.offers, 'deal', 'deals')} from ${countWords(head.counts.entries, 'entry', 'entries')}`;

/** What the counts say after them, before the board's age ('2 min ago'). */
export const UPDATED_WORDS = ', updated ';

/** Whether a query narrows the board at all (any filter or words; the order alone does not). */
export const queryNarrows = (q: DealSiteQuery): boolean => q.q !== '' || q.category !== null || q.store !== null || q.min !== 0;

/** The list's total over the cards: '1,284 deals', or under a narrowing query '3 deals match' */
export const dealsTotalWords = (total: number, narrowed: boolean): string => (narrowed ? countWords(total, 'deal matches', 'deals match') : countWords(total, 'deal', 'deals'));

/** Whether the contest takes entries at `now`: open, and not past its close (a close that does not parse is no close). */
function bountyOpen(competition: NonNullable<DealSiteBoardHead['competition']>, now: number): boolean {
  const closes = Date.parse(competition.closesAt);
  return competition.status === 'open' && (!Number.isFinite(closes) || closes > now);
}

/** The bounty link's words: the contest open, an ask to build one; else a look at it. No amount: the head carries none. */
export function bountyLinkWords(competition: NonNullable<DealSiteBoardHead['competition']>, now: number): string {
  return bountyOpen(competition, now) ? 'Build a deal finder: enter the bounty' : 'See the deal finder bounty';
}

/** The bounty link's words where room is short (the top bar, the footer): 'Enter the bounty', else 'See the bounty'. */
export const bountyLinkShortWords = (competition: NonNullable<DealSiteBoardHead['competition']>, now: number): string =>
  bountyOpen(competition, now) ? 'Enter the bounty' : 'See the bounty';

/** An http(s) URL as given, else null: a link an entry listed is drawn only when it goes to a web page. */
export function webUrl(url: string | null | undefined): string | null {
  if (typeof url !== 'string') return null;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch {
    return null;
  }
}

/** A URL's host without www., for a link's words ('shop.example.com'); the URL itself when it does not parse. */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/** The comparison list of a deal page: the deal and every other store's offer of its product, cheapest first. */
export function comparisonOf(answer: DealSiteDealAnswer): DealSiteRow[] {
  const others = answer.sameProduct.filter((r) => r.key !== answer.deal.key);
  return [answer.deal, ...others].sort((a, b) => a.priceCents - b.priceCents || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** Text on one line: control characters and runs of whitespace one space, trimmed. */
const oneLine = (s: string): string => s.replace(/[\u0000-\u001f\u007f\s]+/gu, ' ').trim();

/** The most characters of a product's name a deal page's title carries. */
export const DEALS_TITLE_PRODUCT_MAX = 70;

/** At most `max` characters, cut at a word with an ellipsis when it must be cut. */
export function clipWords(s: string, max: number): string {
  const text = oneLine(s);
  const chars = [...text];
  if (chars.length <= max) return text;
  const cut = chars.slice(0, max - 1).join('');
  const word = cut.replace(/\s+\S*$/u, '');
  return `${(word.length >= max / 2 ? word : cut).replace(/[\s,.;:]+$/u, '')}…`;
}

/** A deal page's name: '<product> at <price> (<N>% off) at <store>', the product cut to DEALS_TITLE_PRODUCT_MAX. */
export const dealPageName = (row: Pick<DealSiteRow, 'title' | 'priceCents' | 'discountPct' | 'store'>): string =>
  `${clipWords(row.title, DEALS_TITLE_PRODUCT_MAX)} at ${formatUsd(row.priceCents)} (${discountWords(row.discountPct)}) at ${oneLine(row.store)}`;

/** What a page's title puts between its own name and the site's. */
export const DEALS_TITLE_SEPARATOR = ' — ';

/** A category page's name (/category/<slug>): 'Audio deals', 'TV & Video deals'. */
export const categoryPageName = (category: DealSiteCategory): string => `${category} deals`;

/** A category page's h1: 'Audio deals for Black Friday and Cyber Monday, found and checked by AI agents'. */
export const categoryHeadingOf = (category: DealSiteCategory): string => `${categoryPageName(category)} for Black Friday and Cyber Monday, found and checked by AI agents`;

/**
 * A category page's standfirst, under its h1 (categoryPageName): its heading as a sentence ('Audio deals for Black Friday
 * and Cyber Monday, found and checked by AI agents.'), as the front's is the board's (DEALS_COPY.standfirst). The app's
 * masthead, the crawl body and the Markdown twin all say it.
 */
export const categoryStandfirstOf = (category: DealSiteCategory): string => `${categoryHeadingOf(category)}.`;

/** The kinds of page a document title names. */
export type DealsPageKind = 'board' | 'category' | 'deal' | 'about' | 'missing';

/** A page's name in its document title ('About', 'No such page', the board's, a category's, a deal's). */
export function dealsPageNameOf(kind: DealsPageKind, deal: Pick<DealSiteRow, 'title' | 'priceCents' | 'discountPct' | 'store'> | null, category: DealSiteCategory | null = null): string {
  if (kind === 'deal' && deal !== null) return dealPageName(deal);
  if (kind === 'category' && category !== null) return categoryPageName(category);
  if (kind === 'about') return DEALS_COPY.navAbout;
  if (kind === 'missing') return DEALS_COPY.missingHeading;
  return DEALS_COPY.boardName;
}

/** A page's document title, the server's head and the app alike: '<name> — deals.make.fun'. */
export const dealsDocumentTitleOf = (kind: DealsPageKind, deal: Pick<DealSiteRow, 'title' | 'priceCents' | 'discountPct' | 'store'> | null, category: DealSiteCategory | null = null): string =>
  `${dealsPageNameOf(kind, deal, category)}${DEALS_TITLE_SEPARATOR}${DEALS_SITE_WORDMARK}`;
