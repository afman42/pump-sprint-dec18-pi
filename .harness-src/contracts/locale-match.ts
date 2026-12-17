// A reader's languages -> one of a set of locales: the RFC 4647 lookup news.make.fun has always matched with
// (contracts/news-locales.ts matchNewsLocale), as a leaf of its own, so make.fun's site words (src/i18n/lang.ts) match
// with the same code without carrying news.make.fun's 28-row table into the first bundle. No Node APIs, no DOM, no import.
//
//   LocaleTable   [tag, path] per locale (English included) and [lowercase range, tag or null] aliases
//   matchLocale   preferences (navigator.languages, Accept-Language entries) -> a table's tag, or the fallback

/**
 * The table a lookup reads (JSON-able: the news pages' boot script inlines news.make.fun's):
 *   locales  [tag, path] for each locale a reader may be matched to, English included
 *   aliases  [lowercase range, tag or null]: a range that resolves to that tag, or (null) to nothing
 * For a preference and each truncation of it (drop the last subtag, and a single-character subtag left before it), the
 * first that is an alias (null: give up on this preference) or a locale's lowercased tag wins.
 */
export interface LocaleTable {
  readonly locales: readonly (readonly [tag: string, path: string])[];
  readonly aliases: readonly (readonly [range: string, tag: string | null])[];
}

/** A preference as a lowercase range: trimmed, '_' as '-', any ';q=' weight dropped; '' for nothing usable or '*'. */
function rangeOf(preference: string): string {
  const range = preference.split(';')[0]!.trim().toLowerCase().replace(/_/g, '-');
  return range === '*' || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(range) ? '' : range;
}

/**
 * The locale for a reader's languages, most preferred first. Each preference in turn is looked up (RFC 4647 section 3.4)
 * against the table's aliases and locale tags; the first that resolves to any locale in the table wins, English included
 * (['en-US', 'ja'] -> 'en' when 'en' is in the table); with none, `fallback`.
 */
export function matchLocale(preferences: readonly string[], table: LocaleTable, fallback = 'en'): string {
  const aliases = new Map<string, string | null>(table.aliases);
  const tags = new Map<string, string>(table.locales.map(([tag]) => [tag.toLowerCase(), tag]));
  for (const preference of preferences) {
    const subtags = rangeOf(preference).split('-');
    resolve: while (subtags.length > 0 && subtags[0] !== '') {
      const range = subtags.join('-');
      if (aliases.has(range)) {
        const tag = aliases.get(range)!;
        if (tag !== null && tags.has(tag.toLowerCase())) return tags.get(tag.toLowerCase())!;
        break resolve;
      }
      const tag = tags.get(range);
      if (tag !== undefined) return tag;
      subtags.pop();
      if (subtags.length > 1 && subtags[subtags.length - 1]!.length === 1) subtags.pop();
    }
  }
  return fallback;
}
