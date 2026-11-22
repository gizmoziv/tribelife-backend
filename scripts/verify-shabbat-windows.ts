// Phase 45-01: pins the Shabbat / Yom Tov window builder, location resolution and the
// fail-open provider against RECORDED Hebcal responses (scripts/fixtures/hebcal-*.json).
//
// Fully offline and DB-free. Run with:
//   DATABASE_URL=postgres://fixture-no-db.invalid:1/none npx tsx scripts/verify-shabbat-windows.ts
import * as fs from 'fs';
import * as path from 'path';
import {
  buildShabbatWindows,
  activeWindow,
  nextWindow,
  type HebcalRangeItem,
  type ShabbatWindow,
} from '../src/services/shabbat/windows';

let total = 0;
let passCount = 0;
const failedIds: string[] = [];

function check(id: string, ok: boolean, actual?: unknown): void {
  total++;
  if (ok) {
    passCount++;
    return;
  }
  failedIds.push(id);
  console.log(`FAIL ${id} actual=${JSON.stringify(actual)}`);
}

function fixture(name: string): HebcalRangeItem[] {
  const raw = fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
  return JSON.parse(raw).items as HebcalRangeItem[];
}

function pairs(ws: ShabbatWindow[]): string[] {
  return ws.map((w) => `${w.start} -> ${w.end}`);
}

function sameWindows(id: string, actual: ShabbatWindow[], expected: Array<[string, string]>): void {
  const exp = expected.map(([s, e]) => `${s} -> ${e}`);
  check(id, JSON.stringify(pairs(actual)) === JSON.stringify(exp), pairs(actual));
}

async function main(): Promise<void> {
  // ── Window builder against recorded Hebcal responses ──────────────────────
  const jer = buildShabbatWindows(fixture('hebcal-jerusalem-sukkot-2026.json'));
  sameWindows('W1 jerusalem 1-day sukkot', jer, [
    ['2026-09-25T17:52:00+03:00', '2026-09-26T19:07:00+03:00'],
    ['2026-10-02T17:43:00+03:00', '2026-10-03T18:58:00+03:00'],
  ]);

  const tlv = buildShabbatWindows(fixture('hebcal-telaviv-latlon-sukkot-2026.json'));
  check('W2 tel aviv lat/lon is 1-day (2 windows)', tlv.length === 2, tlv.length);
  check('W2b tel aviv first end', tlv[0]?.end === '2026-09-26T19:09:00+03:00', tlv[0]);
  check('W2c tel aviv second end', tlv[1]?.end === '2026-10-03T19:00:00+03:00', tlv[1]);

  const nyc = buildShabbatWindows(fixture('hebcal-nyc-sukkot-2026.json'));
  sameWindows('W3 nyc 2-day sukkot, 2nd-night candles ignored', nyc, [
    ['2026-09-25T18:30:00-04:00', '2026-09-27T19:25:00-04:00'],
    ['2026-10-02T18:18:00-04:00', '2026-10-04T19:13:00-04:00'],
  ]);

  const rh = buildShabbatWindows(fixture('hebcal-nyc-rh-yk-2027.json'));
  sameWindows('W4 nyc rosh hashana + shabbat + yom kippur', rh, [
    ['2027-10-01T18:20:00-04:00', '2027-10-03T19:16:00-04:00'],
    ['2027-10-08T18:08:00-04:00', '2027-10-09T19:06:00-04:00'],
    ['2027-10-10T18:05:00-04:00', '2027-10-11T19:03:00-04:00'],
  ]);

  // ── Builder robustness ────────────────────────────────────────────────────
  const unsorted: HebcalRangeItem[] = [
    { category: 'havdalah', date: '2026-09-26T19:07:00+03:00' },
    { category: 'parashat', date: '2026-09-26' },
    { category: 'candles', date: '2026-09-25T17:52:00+03:00' },
  ];
  sameWindows('B1 unsorted input + foreign categories', buildShabbatWindows(unsorted), [
    ['2026-09-25T17:52:00+03:00', '2026-09-26T19:07:00+03:00'],
  ]);
  const trailing: HebcalRangeItem[] = [
    { category: 'candles', date: '2026-09-25T17:52:00+03:00' },
    { category: 'havdalah', date: '2026-09-26T19:07:00+03:00' },
    { category: 'candles', date: '2026-10-02T17:43:00+03:00' },
  ];
  sameWindows('B2 trailing candles without havdalah dropped', buildShabbatWindows(trailing), [
    ['2026-09-25T17:52:00+03:00', '2026-09-26T19:07:00+03:00'],
  ]);
  const orphanHavdalah: HebcalRangeItem[] = [
    { category: 'havdalah', date: '2026-09-20T19:00:00+03:00' },
    { category: 'candles', date: '2026-09-25T17:52:00+03:00' },
    { category: 'havdalah', date: '2026-09-26T19:07:00+03:00' },
  ];
  check(
    'B3 havdalah with no open window ignored',
    buildShabbatWindows(orphanHavdalah).length === 1,
    buildShabbatWindows(orphanHavdalah),
  );
  const hostile: HebcalRangeItem[] = [
    { category: 'candles', date: 'not-a-date' },
    { category: 'candles', date: '2026-09-25T17:52:00+03:00' },
    { category: 'havdalah', date: '' },
    { category: 'havdalah', date: '2026-09-26T19:07:00+03:00' },
  ];
  check('B4 non-finite dates ignored', buildShabbatWindows(hostile).length === 1, buildShabbatWindows(hostile));
  check('B5 empty input', buildShabbatWindows([]).length === 0);
  check('B6 non-array input does not throw', buildShabbatWindows(null as unknown as HebcalRangeItem[]).length === 0);

  // ── activeWindow / nextWindow edge cases ──────────────────────────────────
  const w = rh;
  const t = (s: string): Date => new Date(s);
  check('A1 exactly at start is active', activeWindow(w, t('2027-10-01T18:20:00-04:00'))?.end === w[0].end);
  check('A2 one ms before start not active', activeWindow(w, t('2027-10-01T18:19:59.999-04:00')) === null);
  check('A3 exactly at end not active', activeWindow(w, t('2027-10-03T19:16:00-04:00')) === null);
  check('A4 one ms before end active', activeWindow(w, t('2027-10-03T19:15:59.999-04:00'))?.start === w[0].start);
  check('A5 between windows -> null', activeWindow(w, t('2027-10-05T12:00:00-04:00')) === null);
  check('N1 between windows -> next is following window', nextWindow(w, t('2027-10-05T12:00:00-04:00'))?.start === w[1].start);
  check('N2 inside a window -> next is that window', nextWindow(w, t('2027-10-02T12:00:00-04:00'))?.start === w[0].start);
  check('N3 at end -> next is following window', nextWindow(w, t('2027-10-03T19:16:00-04:00'))?.start === w[1].start);
  check('N4 after last -> null', nextWindow(w, t('2027-10-12T00:00:00-04:00')) === null);
  check('N5 empty list -> null', nextWindow([], t('2027-10-12T00:00:00-04:00')) === null);

  // ── Location resolution, URL shape, provider fail-open (Task 2) ───────────
  await locationAndProviderChecks();

  console.log(failedIds.length === 0 ? `SHABBAT_WINDOWS_OK ${passCount}/${total}` : `SHABBAT_WINDOWS_FAIL ${passCount}/${total}`);
  process.exit(failedIds.length === 0 ? 0 : 1);
}

async function locationAndProviderChecks(): Promise<void> {
  // placeholder, filled in with Task 2
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
