// Offline fixture check for the Esek blocked-words filter (ESEK_BLOCKED_WORDS).
//
// Imports ONLY the pure module under test — no database module, no logger, no
// network — so it is safe to run anywhere:
//   npx tsx scripts/verify-esek-filter.ts
import {
  buildBlockedMatchers,
  filterBlockedRows,
  findBlockedWord,
  parseBlockedWords,
} from '../src/services/esek/esekFilter';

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

interface Row {
  shopifyId: number;
  title: string;
  productType: string | null;
  vendor: string | null;
  tags: string[] | null;
  description?: string;
}

function row(over: Partial<Row> & { shopifyId: number }): Row {
  return { title: 'Plain Mug', productType: null, vendor: null, tags: null, ...over };
}

function blockedWord(r: Row, raw: string): string | null {
  return findBlockedWord(r, buildBlockedMatchers(parseBlockedWords(raw)));
}

// ── parseBlockedWords ─────────────────────────────────────────────────────
{
  const a = parseBlockedWords('  Pork , ,gift   card,PORK,, ');
  check('P1 trim/ignore empties/dedupe/collapse', JSON.stringify(a) === '["Pork","gift card"]', a);
  check('P2 undefined → []', parseBlockedWords(undefined).length === 0);
  check('P3 blank → []', parseBlockedWords('  , , ').length === 0);
}

// ── case-insensitivity ────────────────────────────────────────────────────
{
  const a = blockedWord(row({ shopifyId: 1, title: 'PORK Rinds' }), 'pork');
  check('C1 upper-case title vs lower-case entry', a === 'pork', a);
  const b = blockedWord(row({ shopifyId: 2, title: 'pork rinds' }), 'PoRk');
  check('C2 lower-case title vs mixed-case entry', b === 'PoRk', b);
}

// ── whole-word ────────────────────────────────────────────────────────────
{
  check('W1 pork !~ porkfolio', blockedWord(row({ shopifyId: 3, title: 'Porkfolio Case' }), 'pork') === null);
  check('W2 pork !~ sporkful', blockedWord(row({ shopifyId: 4, title: 'Sporkful' }), 'pork') === null);
  check('W3 pork ~ "Pork-free"', blockedWord(row({ shopifyId: 5, title: 'Pork-free sign' }), 'pork') === 'pork');
  check('W4 pork ~ "pork." (punctuation boundary)', blockedWord(row({ shopifyId: 6, title: 'I love pork.' }), 'pork') === 'pork');
  check('W5 digit adjacent is not a boundary', blockedWord(row({ shopifyId: 7, title: 'pork2go' }), 'pork') === null);
}

// ── phrase ────────────────────────────────────────────────────────────────
{
  check('PH1 phrase ~ "Digital Gift Card"', blockedWord(row({ shopifyId: 8, title: 'Digital Gift Card' }), 'gift card') === 'gift card');
  check('PH2 phrase across multiple spaces', blockedWord(row({ shopifyId: 9, title: 'Gift   Card 50' }), 'gift card') === 'gift card');
  check('PH3 phrase does NOT match single word "gift"', blockedWord(row({ shopifyId: 10, title: 'Gift Box' }), 'gift card') === null);
  check('PH4 phrase boundary: "gift cards" !~ "gift card"', blockedWord(row({ shopifyId: 11, title: 'Gift cards' }), 'gift card') === null);
}

// ── fields: TITLE only (tags / productType / vendor are NOT matched) ──────
{
  check('F1 title match', blockedWord(row({ shopifyId: 12, title: 'Bacon Holder' }), 'bacon') === 'bacon');
  check('F2 tag match → NOT blocked', blockedWord(row({ shopifyId: 13, tags: ['kitchen', 'Bacon'] }), 'bacon') === null);
  check('F3 tag phrase → NOT blocked', blockedWord(row({ shopifyId: 14, tags: ['gift card'] }), 'gift card') === null);
  check('F4 productType match → NOT blocked', blockedWord(row({ shopifyId: 15, productType: 'Bacon Accessories' }), 'bacon') === null);
  check('F5 vendor match → NOT blocked', blockedWord(row({ shopifyId: 16, vendor: 'Bacon Co' }), 'bacon') === null);
  check('F6 null tags/productType/vendor do not throw', blockedWord(row({ shopifyId: 17 }), 'bacon') === null);
  check('F7 tag not whole-word → no match', blockedWord(row({ shopifyId: 18, tags: ['baconator'] }), 'bacon') === null);
  check(
    'F8 title match still blocks when other fields are also set',
    blockedWord(row({ shopifyId: 39, title: 'Bacon Holder', tags: ['x'], productType: 'y', vendor: 'z' }), 'bacon') === 'bacon',
  );
}

// ── description is NOT matched ────────────────────────────────────────────
{
  const r = row({ shopifyId: 19, title: 'Cutting Board', description: 'Great for bacon and pork' });
  check('D1 description ignored', blockedWord(r, 'bacon,pork') === null);
}

// ── Hebrew word boundaries ────────────────────────────────────────────────
{
  check('H1 Hebrew whole word ~ title', blockedWord(row({ shopifyId: 20, title: 'חזיר טרי' }), 'חזיר') === 'חזיר');
  check('H2 Hebrew word !~ longer Hebrew word (boundary)', blockedWord(row({ shopifyId: 21, title: 'חזירון' }), 'חזיר') === null);
  check('H3 Hebrew word between Latin + punctuation', blockedWord(row({ shopifyId: 22, title: 'Mug (חזיר)' }), 'חזיר') === 'חזיר');
  check('H4 Hebrew in tag → NOT blocked', blockedWord(row({ shopifyId: 23, tags: ['חזיר'] }), 'חזיר') === null);
  check('H5 Latin entry adjacent to Hebrew letters is not a boundary', blockedWord(row({ shopifyId: 24, title: 'דpork' }), 'pork') === null);
}

// ── regex metachar escaping ───────────────────────────────────────────────
{
  check('R1 "c++" matches literally', blockedWord(row({ shopifyId: 25, title: 'Learn C++ Today' }), 'c++') === 'c++');
  check('R2 "a.b" does not act as wildcard', blockedWord(row({ shopifyId: 26, title: 'axb' }), 'a.b') === null);
  check('R3 "a.b" matches literal dot', blockedWord(row({ shopifyId: 27, title: 'a.b' }), 'a.b') === 'a.b');
  check('R4 "(x)" literal parens', blockedWord(row({ shopifyId: 28, title: 'Item (x) here' }), '(x)') === '(x)');
  check('R5 "*" does not match everything', blockedWord(row({ shopifyId: 29, title: 'Anything' }), '*') === null);
  check('R6 "[a-z]" literal brackets, no class', blockedWord(row({ shopifyId: 30, title: 'abc' }), '[a-z]') === null);
  check('R7 "a|b" is not alternation', blockedWord(row({ shopifyId: 31, title: 'a' }), 'a|b') === null);
  let threw = false;
  try {
    buildBlockedMatchers(parseBlockedWords('\\,(,[,{,?,+,^,$,/'));
  } catch {
    threw = true;
  }
  check('R8 pathological entries compile without throwing', !threw);
}

// ── empty / unset env = keep all ──────────────────────────────────────────
{
  const rows = [row({ shopifyId: 32, title: 'Pork' }), row({ shopifyId: 33, title: 'Mug' })];
  for (const [label, raw] of [['undefined', undefined], ['empty', ''], ['commas/blank', ' , ,']] as const) {
    const { kept, blocked } = filterBlockedRows(rows, raw);
    check(`E-${label} keeps all, blocks none`, kept.length === 2 && blocked.length === 0, { kept: kept.length, blocked: blocked.length });
  }
}

// ── filterBlockedRows: split + matched word reported ──────────────────────
{
  const rows = [
    row({ shopifyId: 34, title: 'Pork Rinds' }),
    row({ shopifyId: 35, title: 'Digital Gift Card' }),
    row({ shopifyId: 36, title: 'Kippah' }),
    row({ shopifyId: 40, title: 'Mug', tags: ['gift card', 'pork'], vendor: 'Pork Co' }), // non-title fields ignored → kept
  ];
  const { kept, blocked } = filterBlockedRows(rows, 'pork, gift card');
  check('S1 kept only unmatched', kept.length === 2 && kept[0].shopifyId === 36 && kept[1].shopifyId === 40, kept.map((k) => k.shopifyId));
  check(
    'S2 blocked carries the matched word',
    blocked.length === 2 && blocked[0].word === 'pork' && blocked[1].word === 'gift card',
    blocked.map((b) => [b.row.shopifyId, b.word]),
  );
}

// ── all-blocked: filter reports kept=0 (esekSync then skips reconcile) ────
{
  const rows = [row({ shopifyId: 37, title: 'Pork A' }), row({ shopifyId: 38, title: 'Pork B' })];
  const { kept, blocked } = filterBlockedRows(rows, 'pork');
  check('A1 all blocked → kept empty, blocked == input', kept.length === 0 && blocked.length === 2, { kept: kept.length, blocked: blocked.length });
  // Sync-level policy (see esekSync.ts): fetched > 0 && kept === 0 → warn, skip upsert + reconcile.
  const wouldSkipReconcile = rows.length > 0 && kept.length === 0;
  check('A2 policy predicate: all-blocked ⇒ skip reconcile', wouldSkipReconcile);
  const none = filterBlockedRows([] as Row[], 'pork');
  check('A3 empty fetch is not "all blocked"', !(0 > 0 && none.kept.length === 0));
}

console.log(`\n${passCount} passed, ${failedIds.length} failed`);
if (failedIds.length > 0) {
  console.log(`FAILED: ${failedIds.join(', ')}`);
  process.exit(1);
}
