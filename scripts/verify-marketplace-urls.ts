// Fixture check for the TribeLife marketplace URL validators (MKT-03).
//
// Imports ONLY the pure module under test — no database module, no Express
// module, no logger — so it is safe to run anywhere:
//   npx tsx scripts/verify-marketplace-urls.ts
import { normalizeEtsyUrl, normalizeHttpsUrl } from '../src/lib/marketplaceUrls';

const TOTAL_CASES = 24;
let passCount = 0;
const failedIds: string[] = [];

function check(id: string, ok: boolean, actual?: unknown): void {
  if (ok) {
    passCount++;
    return;
  }
  failedIds.push(id);
  console.log(`FAIL ${id} actual=${JSON.stringify(actual)}`);
}

// ── normalizeEtsyUrl: accepted ────────────────────────────────────────────
{
  const actual = normalizeEtsyUrl('https://www.etsy.com/listing/123/x');
  check('E1', actual === 'https://www.etsy.com/listing/123/x', actual);
}
{
  const actual = normalizeEtsyUrl('https://jointribelife.etsy.com/listing/1');
  check('E2', actual !== null, actual);
}
{
  const actual = normalizeEtsyUrl('https://etsy.com/listing/9');
  check('E3', actual !== null, actual);
}
{
  const actual = normalizeEtsyUrl('https://WWW.ETSY.COM/listing/5');
  check('E4', actual === 'https://www.etsy.com/listing/5', actual);
}

// ── normalizeEtsyUrl: rejected (each must return null) ────────────────────
const etsyRejects: Array<[string, string]> = [
  ['E5', 'https://etsy.com.evil.com/x'],
  ['E6', 'https://evil-etsy.com/x'],
  ['E7', 'https://etsy.com@evil.com/x'],
  ['E8', 'http://www.etsy.com/x'],
  ['E9', 'https://etsy.me/abc'], // operator decision: short links rejected
  ['E10', 'javascript:alert(1)'],
  ['E11', 'https://ETSY.COM./x'], // trailing dot
  ['E12', 'https://user:pw@www.etsy.com/x'],
  ['E13', 'https://www.etsy.com:8443/listing/1'],
  ['E14', 'not a url'],
  ['E15', ''],
  ['E16', 'data:text/html,hi'],
  ['E17', '//www.etsy.com/listing/1'],
];
for (const [id, input] of etsyRejects) {
  const actual = normalizeEtsyUrl(input);
  check(id, actual === null, actual);
}

// ── normalizeHttpsUrl ─────────────────────────────────────────────────────
{
  const actual = normalizeHttpsUrl('https://cdn.example.com/a.jpg');
  check('I1', actual === 'https://cdn.example.com/a.jpg', actual);
}
const httpsRejects: Array<[string, string]> = [
  ['I2', 'http://cdn.example.com/a.jpg'],
  ['I3', 'javascript:alert(1)'],
  ['I4', 'data:image/png;base64,AAAA'],
  ['I5', 'https://u:p@cdn.example.com/a.jpg'],
  ['I6', 'garbage'],
  ['I7', 'https://cdn.example.com:8443/a.jpg'],
];
for (const [id, input] of httpsRejects) {
  const actual = normalizeHttpsUrl(input);
  check(id, actual === null, actual);
}

if (failedIds.length > 0) {
  console.log(`FAIL ${failedIds.length}/${TOTAL_CASES} cases failed: ${failedIds.join(', ')}`);
  process.exit(1);
}

console.log(`MARKETPLACE_URLS_OK ${passCount}/${TOTAL_CASES}`);
