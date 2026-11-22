// Offline fixture check for the pure helpers behind scripts/esek-blocked-check.ts.
//
// Imports ONLY pure modules — no database module, no logger, no network:
//   npx tsx scripts/verify-esek-blocked-check.ts
import { buildBlockedMatchers, parseBlockedWords } from '../src/services/esek/esekFilter';
import {
  classifyRows,
  countByWord,
  dbHostLabel,
  formatMatchTable,
  parseCliArgs,
  type CheckRow,
} from '../src/services/esek/esekBlockedCheck';

let passCount = 0;
const failedIds: string[] = [];

function check(id: string, ok: boolean, actual?: unknown): void {
  if (ok) {
    passCount++;
    console.log(`PASS ${id}`);
    return;
  }
  failedIds.push(id);
  console.log(`FAIL ${id} actual=${JSON.stringify(actual)}`);
}

const row = (shopifyId: string, p: Partial<CheckRow> & { title: string }): CheckRow => ({
  shopifyId,
  handle: `h-${shopifyId}`,
  productType: null,
  vendor: null,
  tags: null,
  ...p,
});

// ── parseCliArgs ──
{
  const r = parseCliArgs([]);
  check('args-default', 'args' in r && !r.args.apply && !r.args.yes && r.args.words === undefined, r);
  const w = parseCliArgs(['--words', 'a,b c']);
  check('args-words', 'args' in w && w.args.words === 'a,b c', w);
  const w2 = parseCliArgs(['--words=x,y']);
  check('args-words-eq', 'args' in w2 && w2.args.words === 'x,y', w2);
  check('args-words-missing', 'error' in parseCliArgs(['--words']));
  check('args-words-next-flag', 'error' in parseCliArgs(['--words', '--apply']));
  const ap = parseCliArgs(['--apply', '--yes', '--allow-all']);
  check('args-apply-all', 'args' in ap && ap.args.apply && ap.args.yes && ap.args.allowAll, ap);
  check('args-unknown', 'error' in parseCliArgs(['--nope']));
  check('args-yes-alone', 'error' in parseCliArgs(['--yes']));
  check('args-allowall-alone', 'error' in parseCliArgs(['--allow-all']));
}

// ── dbHostLabel (no credentials ever) ──
{
  const label = dbHostLabel('postgres://user:s3cret@db.example.com:25061/app?sslmode=require');
  check('host-label', label === 'db.example.com:25061', label);
  check('host-no-creds', !label.includes('s3cret') && !label.includes('user'), label);
  check('host-no-port', dbHostLabel('postgres://u:p@host.internal/db') === 'host.internal');
  check('host-unset', dbHostLabel(undefined).includes('not set'));
  check('host-garbage', !dbHostLabel('not a url :: s3cret').includes('s3cret'));
}

// ── classifyRows / countByWord / formatMatchTable ──
{
  const matchers = buildBlockedMatchers(parseBlockedWords('bacon, שרימפ, pork chop'));
  const rows: CheckRow[] = [
    row('1', { title: 'Bacon Bits' }),
    row('2', { title: 'Nice Hat', tags: ['kids', 'Bacon'] }), // tag only → NOT matched
    row('3', { title: 'Mug', vendor: 'Pork  Chop Co' }), // vendor only → NOT matched
    row('4', { title: 'Cap', productType: 'שרימפ' }), // productType only → NOT matched
    row('5', { title: 'Baconator' }), // substring, not whole word → no match
    row('6', { title: 'Plain' }),
    row('7', { title: 'Pork  Chop Platter' }), // phrase across multiple spaces
    row('8', { title: 'שרימפ מיוחד' }), // Hebrew title
  ];
  const m = classifyRows(rows, matchers);
  check('classify-count', m.length === 3, m);
  const by = (id: string) => m.find((x) => x.shopifyId === id);
  check('classify-title', by('1')?.word === 'bacon', by('1'));
  check('classify-tags-ignored', by('2') === undefined, by('2'));
  check('classify-vendor-ignored', by('3') === undefined, by('3'));
  check('classify-product-type-ignored', by('4') === undefined, by('4'));
  check('classify-phrase-title', by('7')?.word === 'pork chop', by('7'));
  check('classify-hebrew-title', by('8')?.word === 'שרימפ', by('8'));
  check('classify-no-substring', by('5') === undefined && by('6') === undefined);
  const counts = countByWord(m);
  check('count-by-word', JSON.stringify(counts) === JSON.stringify([['bacon', 1], ['pork chop', 1], ['שרימפ', 1]]), counts);
  const table = formatMatchTable(m);
  check('table-header', table.split('\n')[0].startsWith('shopify_id'), table);
  check('table-no-field-column', !table.split('\n')[0].includes('field'), table);
  check('table-rows', table.split('\n').length === 2 + m.length, table);
  const long = formatMatchTable([{ shopifyId: '9', title: 'x'.repeat(100), word: 'w' }], 10);
  check('table-clips-title', long.includes('xxxxxxxxx…') && !long.includes('x'.repeat(11)), long);
  check('classify-empty-matchers', classifyRows(rows, []).length === 0);
}

console.log(`\n${passCount} passed, ${failedIds.length} failed`);
if (failedIds.length > 0) {
  console.log(`Failed: ${failedIds.join(', ')}`);
  process.exit(1);
}
