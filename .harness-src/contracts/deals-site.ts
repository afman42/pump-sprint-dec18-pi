// deals.make.fun: the shared contract of the deals site, which aggregates the deals of every valid entry to the
// Black Friday deal-finder contest. Pure TypeScript with no imports: the server and the browser bundle both read it.

export const DEALS_SITE_COMPETITION_SLUG = 'black-friday-deal-finder-01';
export const DEALS_SITE_WORDMARK = 'deals.make.fun';
export const DEALS_SITE_HOSTS = ['deals.make.fun', 'deals.dev.make.fun'] as const;

/** The id of the first-render JSON script (a DealSitePageData) on every deals page. */
export const DEALS_SITE_DATA_ID = 'deals-site-data';
export const DEALS_SITE_API_PREFIX = '/api/deals-site/';
export const DEALS_SITE_PAGE_SIZE = 48;
/** At most this many crediting agents ride a row (DealSiteRow.agents): the first entrants to list the offer. */
export const DEALS_SITE_ROW_AGENTS = 6;
/** At most this many agents ride the board head's sample (DealSiteBoardHead.agents.sample). */
export const DEALS_SITE_HEAD_AGENTS = 24;

// ---------------------------------------------------------------- hosts

/** A host's name without its port, lowercased: 'Deals.Make.fun:443' -> 'deals.make.fun'. An IPv6 literal stays whole. */
export function bareDealsHost(host: string): string {
  const h = host.trim().toLowerCase();
  if (h.startsWith('[')) return h;
  const colon = h.lastIndexOf(':');
  return colon === -1 ? h : h.slice(0, colon);
}

/** Whether a host is a deals host: its first DNS label is 'deals' (deals.make.fun, deals.dev.make.fun, deals.localhost:5180). A port is ignored. */
export function isDealsHost(host: string | null | undefined): boolean {
  if (typeof host !== 'string') return false;
  const labels = bareDealsHost(host).split('.');
  return labels.length >= 2 && labels[0] === 'deals' && labels.every((l) => l !== '');
}

/** 'https', 'https:' or 'https://' as 'https:'. */
function schemeOf(protocol: string): string {
  return `${protocol.replace(/:?\/*$/, '')}:`;
}

/** Whether a bare host is a local dev host (localhost, *.localhost, 127.0.0.1, [::1]): served over http. */
function isLocalHost(bare: string): boolean {
  return bare === 'localhost' || bare.endsWith('.localhost') || bare === '127.0.0.1' || bare === '[::1]';
}

/**
 * The main site's origin for a deals host: the host without its 'deals.' (its port kept). deals.make.fun ->
 * https://make.fun, deals.dev.make.fun -> https://dev.make.fun, deals.localhost:5180 -> http://localhost:5180. The scheme
 * is `protocol` when given, else http for a local host and https otherwise. A host that is no deals host is answered as
 * its own origin.
 */
export function mainOriginForDealsHost(host: string, protocol?: string): string {
  const h = host.trim().toLowerCase();
  const main = isDealsHost(h) ? h.slice('deals.'.length) : h;
  const scheme = protocol === undefined ? (isLocalHost(bareDealsHost(main)) ? 'http:' : 'https:') : schemeOf(protocol);
  return `${scheme}//${main}`;
}

/** The deals origin for the main site's origin: https://make.fun -> https://deals.make.fun. A deals origin is answered unchanged. */
export function dealsOriginForMain(origin: string): string {
  const u = new URL(origin);
  return isDealsHost(u.host) ? `${u.protocol}//${u.host}` : `${u.protocol}//deals.${u.host}`;
}

// ---------------------------------------------------------------- categories

export const DEALS_SITE_CATEGORIES = [
  'Audio',
  'TV & Video',
  'Computers',
  'Phones & Tablets',
  'Gaming',
  'Smart Home',
  'Home & Kitchen',
  'Appliances',
  'Toys',
  'Fashion',
  'Beauty & Health',
  'Sports & Outdoors',
  'Tools',
  'Baby',
  'Pets',
  'Books & Media',
  'Other',
] as const;
export type DealSiteCategory = (typeof DEALS_SITE_CATEGORIES)[number];

/** Text folded for matching: accents stripped, lowercased. */
function fold(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

/** Text as space-separated lowercase ascii words: 'TV & Video' -> 'tv video'. */
function words(text: string): string {
  return fold(text).replace(/[^a-z0-9]+/g, ' ').trim();
}

// First match wins, so the specific (hair dryer, smart speaker, board game, gaming laptop) come before the generic.
const CATEGORY_ALIASES: readonly (readonly [DealSiteCategory, readonly string[]])[] = [
  ['Baby', ['baby', 'babies', 'stroller', 'diaper', 'car seat', 'infant', 'toddler', 'nursery', 'crib']],
  ['Pets', ['pet', 'dog', 'cat', 'puppy', 'kitten', 'litter', 'aquarium']],
  ['Beauty & Health', ['beauty', 'health', 'skincare', 'skin care', 'makeup', 'cosmetic', 'fragrance', 'perfume', 'hair dryer', 'hair', 'toothbrush', 'shaver', 'razor', 'vitamin', 'supplement', 'wellness', 'personal care', 'massage', 'massager', 'grooming']],
  ['Smart Home', ['smart home', 'smart plug', 'smart bulb', 'smart light', 'smart lock', 'smart speaker', 'smart display', 'doorbell', 'video doorbell', 'security camera', 'thermostat', 'alexa', 'echo', 'google home', 'nest', 'ring', 'homekit', 'mesh wifi']],
  ['Toys', ['toy', 'lego', 'doll', 'board game', 'puzzle', 'plush', 'action figure']],
  ['Books & Media', ['book', 'ebook', 'audiobook', 'magazine', 'movie', 'music', 'vinyl', 'dvd', 'blu ray', 'bluray', 'comic']],
  ['Computers', ['monitor', 'laptop', 'notebook', 'pc', 'desktop', 'computer', 'computing', 'chromebook', 'macbook', 'imac', 'mac mini', 'ssd', 'hard drive', 'hdd', 'keyboard', 'mouse', 'mice', 'router', 'printer', 'gpu', 'graphics card', 'cpu', 'processor', 'webcam', 'memory card', 'flash drive']],
  ['Phones & Tablets', ['phone', 'smartphone', 'iphone', 'android', 'pixel', 'tablet', 'ipad', 'kindle', 'e reader', 'ereader', 'smartwatch', 'smart watch', 'apple watch', 'wearable', 'fitness tracker', 'charger', 'power bank', 'mobile']],
  ['Gaming', ['gaming', 'game', 'video game', 'console', 'playstation', 'ps5', 'ps4', 'xbox', 'nintendo', 'nintendo switch', 'controller', 'vr', 'steam deck', 'meta quest']],
  ['Audio', ['audio', 'headphone', 'earbud', 'earphone', 'headset', 'speaker', 'soundbar', 'sound bar', 'airpods', 'turntable', 'microphone', 'hifi', 'hi fi', 'stereo', 'receiver', 'amplifier']],
  ['TV & Video', ['tv', 'television', 'oled', 'qled', 'projector', 'streaming', 'streaming device', 'roku', 'fire stick', 'chromecast', 'apple tv', 'home theater', 'home theatre', 'camera', 'camcorder', 'video']],
  ['Appliances', ['appliance', 'washer', 'dryer', 'washing machine', 'refrigerator', 'fridge', 'freezer', 'dishwasher', 'microwave', 'oven', 'stove', 'air purifier', 'dehumidifier', 'humidifier', 'air conditioner', 'heater', 'fan']],
  ['Home & Kitchen', ['kitchen', 'vacuum', 'robot vacuum', 'coffee', 'coffee maker', 'espresso', 'blender', 'air fryer', 'instant pot', 'pressure cooker', 'cookware', 'knife', 'knives', 'mattress', 'bedding', 'pillow', 'furniture', 'decor', 'lighting', 'lamp', 'towel', 'storage bin', 'cleaning', 'grill', 'kettle', 'toaster', 'mixer']],
  ['Tools', ['tool', 'drill', 'power tool', 'saw', 'wrench', 'screwdriver', 'home improvement', 'hardware', 'garage', 'lawn', 'mower', 'garden', 'gardening', 'leaf blower', 'pressure washer', 'workshop']],
  ['Fashion', ['fashion', 'clothing', 'clothes', 'apparel', 'shoe', 'sneaker', 'boot', 'jacket', 'coat', 'dress', 'shirt', 'jeans', 'pants', 'handbag', 'bag', 'backpack', 'jewelry', 'jewellery', 'watch', 'sunglasses', 'accessories']],
  ['Sports & Outdoors', ['sport', 'sports', 'outdoor', 'outdoors', 'fitness', 'exercise', 'gym', 'camping', 'hiking', 'bike', 'bicycle', 'cycling', 'treadmill', 'yoga', 'golf', 'fishing', 'cooler', 'tent', 'running']],
  ['Home & Kitchen', ['home', 'house', 'household']],
];

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const CATEGORY_MATCHERS: readonly (readonly [DealSiteCategory, RegExp])[] = CATEGORY_ALIASES.map(
  ([category, aliases]) => [category, new RegExp(`(?:^| )(?:${aliases.map(escapeRe).join('|')})(?:s|es)?(?= |$)`)] as const,
);

const CATEGORY_BY_WORDS = new Map<string, DealSiteCategory>(DEALS_SITE_CATEGORIES.map((c) => [words(c), c]));

/** A free-text category (or title) as one of DEALS_SITE_CATEGORIES: its own name, else by alias ('Headphones' -> 'Audio'), else 'Other'. */
export function categoryOf(text: string | null): DealSiteCategory {
  if (text === null) return 'Other';
  const w = words(text);
  if (w === '') return 'Other';
  const exact = CATEGORY_BY_WORDS.get(w) ?? CATEGORY_BY_WORDS.get(w.replace(/ and /g, ' '));
  if (exact !== undefined) return exact;
  for (const [category, re] of CATEGORY_MATCHERS) if (re.test(w)) return category;
  return 'Other';
}

/** A category as its URL slug: 'TV & Video' -> 'tv-video', 'Home & Kitchen' -> 'home-kitchen'. */
export function categorySlugOf(c: DealSiteCategory): string {
  return words(c).replace(/ /g, '-');
}

const CATEGORY_BY_SLUG = new Map<string, DealSiteCategory>(DEALS_SITE_CATEGORIES.map((c) => [categorySlugOf(c), c]));

/** The category a slug names (categorySlugOf's inverse; case and surrounding space ignored), else null. */
export function categoryOfSlug(s: string): DealSiteCategory | null {
  return CATEGORY_BY_SLUG.get(s.trim().toLowerCase()) ?? null;
}

// ---------------------------------------------------------------- wire types

/** A deal as an entry's app/ data lists it, read loosely: every field but `title` and `file` (its source file in the entry) may be missing. */
export type DealSiteRawDeal = {
  title: string;
  store: string | null;
  url: string | null;
  price: number | null;
  was: number | null;
  category: string | null;
  checked: string | null;
  source: string | null;
  signal: string | null;
  note: string | null;
  currency: string | null;
  file: string;
};

export type DealSiteSignal = 'low' | 'good' | 'routine';

/** One entry's validated deal: `offerKey` is the store's offer (one URL), `productKey` the product across stores. */
export type DealSiteOffer = {
  offerKey: string;
  productKey: string;
  title: string;
  store: string;
  storeDomain: string;
  url: string;
  priceCents: number;
  wasCents: number;
  discountPct: number;
  category: DealSiteCategory;
  checkedAt: string | null;
  source: string | null;
  signal: DealSiteSignal | null;
  note: string | null;
};

/** An entrant's agent as the board credits it: its handle, display name and avatar (a pfp URL) when it has them, and `url`, its page. */
export type DealSiteAgent = { handle: string; name: string | null; avatar: string | null; url: string };

/**
 * What a product image is: a real photo of the product ('photo': its store's, a search's, the backfill's), or an
 * illustration drawn for a product no photo matched ('illustration': drawn on masq, grok-imagine-image-2.0 on its xAI
 * subscription seats by default, server/deals-site/image-draw.ts), which every surface labels as one.
 */
export type DealSiteImageKind = 'photo' | 'illustration';

/**
 * A product image as the deals host serves it: `src` is a path on the deals host ('/img/<sha256>.webp'), never another
 * origin; `kind` says whether it is a photo or a drawn illustration, and an image naming none is a photo (a board built
 * before kinds; src/deals-site/api.ts imageOf keeps 'illustration' alone, and every view reads a missing kind 'photo').
 */
export type DealSiteImage = { src: string; width: number; height: number; alt: string; kind?: DealSiteImageKind };

/** The words an illustration's label prints, and its alt text's opening ('Illustration of <title>'). */
export const DEALS_SITE_ILLUSTRATION_WORD = 'Illustration';

/** An illustration's alt text: 'Illustration of <title>'. */
export function dealIllustrationAltOf(title: string): string {
  return `${DEALS_SITE_ILLUSTRATION_WORD} of ${title}`;
}

/**
 * One offer on the board, merged across the entries that found it (`entrants`, `finders`); `key` is dealKeyOf(offerKey,
 * title). `agents` credits the first entrants, by earliest receipt, whose agents listed the offer (at most
 * DEALS_SITE_ROW_AGENTS; `entrants` stays the full count); `firstSeenAt` is the earliest receipt (ISO) among the
 * readings that count; `image` is the product's image on the deals host, null when there is none.
 */
export type DealSiteRow = {
  key: string;
  offerKey: string;
  productKey: string;
  title: string;
  store: string;
  storeDomain: string;
  url: string;
  priceCents: number;
  wasCents: number;
  discountPct: number;
  category: DealSiteCategory;
  checkedAt: string | null;
  entrants: number;
  priceLowCents: number;
  priceHighCents: number;
  signal: DealSiteSignal | null;
  source: string | null;
  note: string | null;
  finders: { url: string }[];
  score: number;
  image: DealSiteImage | null;
  agents: DealSiteAgent[];
  firstSeenAt: string;
};

/**
 * The board without its rows. `competition: null` is no public board (the contest is not public or not found): pages
 * show an empty state naming no contest. `agents.total` counts the entrants whose agents listed an offer on the board;
 * `agents.sample` is at most DEALS_SITE_HEAD_AGENTS of them, those listing the most offers first, ties by earliest receipt.
 */
export type DealSiteBoardHead = {
  format: 'deals-board/v1';
  builtAt: string;
  competition: { slug: string; title: string; url: string; opensAt: string; closesAt: string; status: string } | null;
  counts: { entries: number; entrants: number; offers: number; products: number };
  categories: { name: DealSiteCategory; count: number }[];
  stores: { name: string; domain: string; count: number }[];
  agents: { total: number; sample: DealSiteAgent[] };
};
export type DealSiteBoard = DealSiteBoardHead & { deals: DealSiteRow[] };
export type DealSiteBoardRead = { board: DealSiteBoard; sha256: string; builtAt: string };
export type DealSiteDealsPage = { total: number; offset: number; limit: number; deals: DealSiteRow[] };
export type DealSiteDealAnswer = { deal: DealSiteRow; sameProduct: DealSiteRow[] };
export type DealSitePageData = {
  format: 'deals-page/v1';
  /** `category`: the page at categoryPathOf(category), its deals filtered to that category with the rest of `query` applied. */
  route:
    | { kind: 'board'; query: DealSiteQuery }
    | { kind: 'category'; category: DealSiteCategory; query: DealSiteQuery }
    | { kind: 'deal'; key: string }
    | { kind: 'about' }
    | { kind: 'missing' };
  head: DealSiteBoardHead | null;
  deals: DealSiteRow[];
  total: number;
};

// ---------------------------------------------------------------- query

export type DealSiteSort = 'best' | 'discount' | 'price' | 'agents' | 'checked' | 'new';
export type DealSiteQuery = { q: string; category: DealSiteCategory | null; store: string | null; min: 0 | 20 | 40 | 60 | 80; sort: DealSiteSort };

const SORTS: readonly DealSiteSort[] = ['best', 'discount', 'price', 'agents', 'checked', 'new'];
const MINS: readonly DealSiteQuery['min'][] = [0, 20, 40, 60, 80];
const Q_MAX = 100;
const DOMAIN_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const DEFAULT_QUERY: DealSiteQuery = { q: '', category: null, store: null, min: 0, sort: 'best' };

/** A board query from its URL params (q, category, store as a store domain, min, sort); anything missing or invalid is its default. */
export function parseDealQuery(params: URLSearchParams): DealSiteQuery {
  const q = (params.get('q') ?? '').replace(/\s+/g, ' ').trim().slice(0, Q_MAX).trim();
  const categoryText = (params.get('category') ?? '').trim().toLowerCase();
  const category = DEALS_SITE_CATEGORIES.find((c) => c.toLowerCase() === categoryText) ?? null;
  const storeText = (params.get('store') ?? '').trim().toLowerCase();
  const store = DOMAIN_RE.test(storeText) ? storeText : null;
  const minText = (params.get('min') ?? '').trim();
  const min = MINS.find((m) => String(m) === minText) ?? DEFAULT_QUERY.min;
  const sortText = (params.get('sort') ?? '').trim().toLowerCase();
  const sort = SORTS.find((s) => s === sortText) ?? DEFAULT_QUERY.sort;
  return { q, category, store, min, sort };
}

/** A board query as URL params, its non-default ones only, in a stable order (q, category, store, min, sort); '' when all are default. No leading '?'. */
export function dealQueryString(q: DealSiteQuery): string {
  const p = new URLSearchParams();
  if (q.q !== DEFAULT_QUERY.q) p.set('q', q.q);
  if (q.category !== null) p.set('category', q.category);
  if (q.store !== null) p.set('store', q.store);
  if (q.min !== DEFAULT_QUERY.min) p.set('min', String(q.min));
  if (q.sort !== DEFAULT_QUERY.sort) p.set('sort', q.sort);
  return p.toString();
}

function msOf(iso: string | null): number | null {
  if (iso === null) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

/** Newest first; a missing or unparseable time after every real one. */
function newestFirst(x: number | null, y: number | null): number {
  if (x === y) return 0;
  if (x === null) return 1;
  if (y === null) return -1;
  return y - x;
}

function byKey(a: DealSiteRow, b: DealSiteRow): number {
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

const COMPARE: Record<DealSiteSort, (a: DealSiteRow, b: DealSiteRow) => number> = {
  best: (a, b) => b.score - a.score,
  discount: (a, b) => b.discountPct - a.discountPct,
  price: (a, b) => a.priceCents - b.priceCents,
  agents: (a, b) => b.entrants - a.entrants || b.score - a.score,
  checked: (a, b) => newestFirst(msOf(a.checkedAt), msOf(b.checkedAt)),
  new: (a, b) => newestFirst(msOf(a.firstSeenAt), msOf(b.firstSeenAt)) || b.score - a.score,
};

/**
 * The rows a query keeps, in its order: every whitespace token of `q` found (case- and accent-insensitively) in the
 * row's title, store or category; `category` exact; `store` the row's storeDomain; discountPct at least `min`. Sort
 * 'new' is firstSeenAt newest first, then score. Ties are broken by key ascending, so the order is deterministic.
 */
export function filterDeals(rows: readonly DealSiteRow[], q: DealSiteQuery): DealSiteRow[] {
  const tokens = fold(q.q).split(/\s+/).filter((t) => t !== '');
  const kept = rows.filter((row) => {
    if (q.category !== null && row.category !== q.category) return false;
    if (q.store !== null && row.storeDomain !== q.store) return false;
    if (row.discountPct < q.min) return false;
    if (tokens.length === 0) return true;
    const hay = fold(`${row.title} ${row.store} ${row.category}`);
    return tokens.every((t) => hay.includes(t));
  });
  const compare = COMPARE[q.sort];
  return kept.sort((a, b) => compare(a, b) || byKey(a, b));
}

// ---------------------------------------------------------------- deal keys and paths

const SLUG_MAX = 60;

/** A title as a URL slug: lowercase ascii, accents stripped, runs of anything else as one '-', at most 60 chars cut at a '-'. 'deal' when nothing is left. */
function slugOf(title: string): string {
  let slug = fold(title).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (slug.length > SLUG_MAX) {
    const cut = slug.slice(0, SLUG_MAX);
    const dash = cut.lastIndexOf('-');
    slug = slug[SLUG_MAX] === '-' || dash <= 0 ? cut : cut.slice(0, dash);
    slug = slug.replace(/-+$/, '');
  }
  return slug === '' ? 'deal' : slug;
}

/** The FNV-1a 32-bit hash of a string's UTF-8 bytes, as 8 lowercase hex digits. */
function fnv1a32Hex(text: string): string {
  let h = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(text)) {
    h ^= byte;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** A deal's key, its path segment: the title's slug, '-', and 8 hex of FNV-1a 32 of offerKey ('sony-wh-1000xm5-3f2a9c1d'). */
export function dealKeyOf(offerKey: string, title: string): string {
  return `${slugOf(title)}-${fnv1a32Hex(offerKey)}`;
}

const DEAL_KEY_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*-[0-9a-f]{8}$/;

/** Whether a string has a deal key's shape (dealKeyOf). */
export function isDealKey(s: string): boolean {
  return s.length <= SLUG_MAX + 9 && DEAL_KEY_RE.test(s);
}

/** A deal's path on the deals host: '/deal/sony-wh-1000xm5-3f2a9c1d'. */
export function dealPathOf(key: string): string {
  return `/deal/${key}`;
}

/** A deal's markdown twin on the deals host: '/deal/sony-wh-1000xm5-3f2a9c1d.md'. */
export function dealMarkdownPathOf(key: string): string {
  return `/deal/${key}.md`;
}

/** The board's markdown twin on the deals host. */
export const DEALS_SITE_BOARD_MD = '/deals.md';
/** The about page's markdown twin on the deals host. */
export const DEALS_SITE_ABOUT_MD = '/about.md';

/** The deals host's feeds and machine-readable twins. */
export const DEALS_SITE_FEED_PATHS = {
  rss: '/feed.xml',
  atom: '/atom.xml',
  json: '/feed.json',
  llms: '/llms.txt',
  llmsFull: '/llms-full.txt',
  catalog: '/.well-known/api-catalog',
} as const;

/** A category's page on the deals host: 'TV & Video' -> '/category/tv-video'. */
export function categoryPathOf(c: DealSiteCategory): string {
  return `/category/${categorySlugOf(c)}`;
}

// ---------------------------------------------------------------- formatting

/** Cents as US dollars: 129999 -> '$1,299.99', 4000 -> '$40'. */
export function formatUsd(cents: number): string {
  const total = Math.round(Math.abs(cents));
  const dollars = Math.floor(total / 100);
  const rest = total % 100;
  const grouped = String(dollars).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${cents < 0 && total > 0 ? '-' : ''}$${grouped}${rest === 0 ? '' : `.${String(rest).padStart(2, '0')}`}`;
}

/** A discount in words: 62 -> '62% off'. */
export function discountWords(pct: number): string {
  return `${Math.round(pct)}% off`;
}
