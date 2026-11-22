/**
 * esekBlockedCheck — pure helpers for scripts/esek-blocked-check.ts.
 *
 * No I/O, no logger, no DB: safe to import from an offline verify script.
 * All matching is delegated to esekFilter.findBlockedWord (no duplicated regex logic).
 */

import {
  findBlockedWord,
  type BlockedMatcher,
  type FilterableRow,
} from './esekFilter';

export interface CheckRow extends FilterableRow {
  shopifyId: string; // bigint comes back from pg as a string
  handle: string;
}

export type MatchField = 'title' | 'product_type' | 'vendor' | 'tags';

export interface MatchEntry {
  shopifyId: string;
  title: string;
  word: string;
  field: MatchField;
}

export interface CliArgs {
  words: string | undefined; // raw --words value, undefined when not passed
  apply: boolean;
  yes: boolean;
  allowAll: boolean;
}

/** Parse argv (already sliced past node + script). Returns an error string for bad input. */
export function parseCliArgs(argv: string[]): { args: CliArgs } | { error: string } {
  const args: CliArgs = { words: undefined, apply: false, yes: false, allowAll: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') args.apply = true;
    else if (a === '--yes') args.yes = true;
    else if (a === '--allow-all') args.allowAll = true;
    else if (a === '--words') {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) return { error: '--words requires a value, e.g. --words "a,b,c"' };
      args.words = v;
      i++;
    } else if (a.startsWith('--words=')) {
      args.words = a.slice('--words='.length);
    } else {
      return { error: `Unknown argument: ${a}` };
    }
  }
  if (args.yes && !args.apply) return { error: '--yes only makes sense together with --apply' };
  if (args.allowAll && !args.apply) return { error: '--allow-all only makes sense together with --apply' };
  return { args };
}

/** "host:port" of a connection string, never credentials. Unparseable → a safe placeholder. */
export function dbHostLabel(connectionString: string | undefined): string {
  if (!connectionString) return '(DATABASE_URL not set)';
  try {
    const u = new URL(connectionString);
    return u.port ? `${u.hostname}:${u.port}` : u.hostname;
  } catch {
    return '(unparseable DATABASE_URL)';
  }
}

const FIELD_ORDER: Array<{ field: MatchField; only: (r: FilterableRow) => FilterableRow }> = [
  { field: 'title', only: (r) => ({ title: r.title, productType: null, vendor: null, tags: null }) },
  { field: 'product_type', only: (r) => ({ title: '', productType: r.productType, vendor: null, tags: null }) },
  { field: 'vendor', only: (r) => ({ title: '', productType: null, vendor: r.vendor, tags: null }) },
  { field: 'tags', only: (r) => ({ title: '', productType: null, vendor: null, tags: r.tags }) },
];

/** Which field the (already matched) word hit, using the same matcher on single-field views of the row. */
function matchedField(row: FilterableRow, matcher: BlockedMatcher): MatchField {
  for (const { field, only } of FIELD_ORDER) {
    if (findBlockedWord(only(row), [matcher]) !== null) return field;
  }
  return 'title'; // unreachable when findBlockedWord matched; defensive default
}

/** Run every row through findBlockedWord; return one entry per blocked row. */
export function classifyRows(rows: CheckRow[], matchers: BlockedMatcher[]): MatchEntry[] {
  const out: MatchEntry[] = [];
  for (const row of rows) {
    const word = findBlockedWord(row, matchers);
    if (word === null) continue;
    const matcher = matchers.find((m) => m.word === word)!;
    out.push({ shopifyId: row.shopifyId, title: row.title, word, field: matchedField(row, matcher) });
  }
  return out;
}

/** Per-word match counts, most frequent first (ties alphabetical). */
export function countByWord(matches: MatchEntry[]): Array<[string, number]> {
  const counts = new Map<string, number>();
  for (const m of matches) counts.set(m.word, (counts.get(m.word) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/** Fixed-width text table: shopify_id | title | matched word | field. */
export function formatMatchTable(matches: MatchEntry[], maxTitle = 60): string {
  const clip = (s: string) => (s.length > maxTitle ? `${s.slice(0, maxTitle - 1)}…` : s);
  const rows = matches.map((m) => [m.shopifyId, clip(m.title), m.word, m.field]);
  const header = ['shopify_id', 'title', 'matched word', 'field'];
  const all = [header, ...rows];
  const widths = header.map((_, c) => Math.max(...all.map((r) => r[c].length)));
  const line = (r: string[]) => r.map((cell, c) => cell.padEnd(widths[c])).join('  ').trimEnd();
  return [line(header), widths.map((w) => '-'.repeat(w)).join('  '), ...rows.map(line)].join('\n');
}
