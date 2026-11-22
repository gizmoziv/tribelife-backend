/**
 * esekFilter — pure blocked-words matching for the Esek marketplace sync.
 *
 * No I/O, no logger, no DB: safe to import from an offline verify script.
 *
 * Rule: an entry from ESEK_BLOCKED_WORDS blocks a product when it matches as a WHOLE
 * word / phrase (case-insensitive) in the product TITLE only. Tags, productType, vendor
 * and the description are intentionally NOT inspected. Boundaries are Unicode-aware
 * ((?<![\p{L}\p{N}]) / (?![\p{L}\p{N}]) with the `u` flag) because \b is ASCII-only and
 * would misbehave on Hebrew text.
 */

/**
 * Row shape callers pass (EsekRow satisfies it structurally). Only `title` is inspected;
 * the other fields are accepted for caller compatibility and deliberately ignored.
 */
export interface FilterableRow {
  title: string;
  productType: string | null;
  vendor: string | null;
  tags: string[] | null;
}

export interface BlockedMatcher {
  word: string; // normalized entry, as configured (trimmed, inner whitespace collapsed)
  regex: RegExp;
}

export interface BlockedRow<T> {
  row: T;
  word: string;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');
}

/**
 * Parse the raw env value: comma-separated, entries trimmed, inner whitespace collapsed,
 * empties dropped, de-duplicated case-insensitively. Unset/blank → [].
 */
export function parseBlockedWords(raw: string | undefined | null): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const word = part.normalize('NFC').trim().replace(/\s+/g, ' ');
    if (!word) continue;
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(word);
  }
  return out;
}

/** Compile each entry to a Unicode-aware whole-word/phrase regex. Entries are regex-escaped. */
export function buildBlockedMatchers(words: string[]): BlockedMatcher[] {
  return words.map((word) => {
    const body = word.split(' ').map(escapeRegex).join('\\s+');
    return {
      word,
      regex: new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, 'iu'),
    };
  });
}

/** Return the first blocked entry matching the row's TITLE, else null. */
export function findBlockedWord(
  row: FilterableRow,
  matchers: BlockedMatcher[],
): string | null {
  if (matchers.length === 0 || !row.title) return null;
  const title = row.title.normalize('NFC');
  for (const m of matchers) {
    if (m.regex.test(title)) return m.word;
  }
  return null;
}

/**
 * Split rows into kept vs blocked using the raw ESEK_BLOCKED_WORDS value.
 * Unset/empty → everything kept, nothing blocked.
 */
export function filterBlockedRows<T extends FilterableRow>(
  rows: T[],
  rawBlockedWords: string | undefined | null,
): { kept: T[]; blocked: BlockedRow<T>[] } {
  const matchers = buildBlockedMatchers(parseBlockedWords(rawBlockedWords));
  if (matchers.length === 0) return { kept: rows, blocked: [] };
  const kept: T[] = [];
  const blocked: BlockedRow<T>[] = [];
  for (const row of rows) {
    const word = findBlockedWord(row, matchers);
    if (word === null) kept.push(row);
    else blocked.push({ row, word });
  }
  return { kept, blocked };
}
