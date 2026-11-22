// Phase 45-01: pins the Shabbat / Yom Tov window builder, location resolution and the
// fail-open provider against RECORDED Hebcal responses (scripts/fixtures/hebcal-*.json).
//
// Fully offline and DB-free. Run with:
//   DATABASE_URL=postgres://fixture-no-db.invalid:1/none npx tsx scripts/verify-shabbat-windows.ts
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';

// Phase 47-01: never let this offline script reach Redis, Postgres or Hebcal. ANY socket
// connect is blocked and counted; the final check asserts the counter is 0.
for (const k of ['REDIS_URL', 'REDIS_URL_DEV', 'ANDROID_FCM_ENABLED', 'FIREBASE_SERVICE_ACCOUNT', 'EXPO_ACCESS_TOKEN']) {
  delete process.env[k];
}
let socketAttempts = 0;
(net.Socket.prototype as any).connect = function () {
  socketAttempts++;
  throw new Error('verify-shabbat-windows: outbound sockets are blocked');
};

import {
  buildShabbatWindows,
  holidayName,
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

  // ── Phase 47-01: window kind / holiday / place / tzid ─────────────────────
  await kindChecks();

  check('K8 zero outbound socket attempts', socketAttempts === 0, socketAttempts);

  console.log(failedIds.length === 0 ? `SHABBAT_WINDOWS_OK ${passCount}/${total}` : `SHABBAT_WINDOWS_FAIL ${passCount}/${total}`);
  process.exit(failedIds.length === 0 ? 0 : 1);
}

async function locationAndProviderChecks(): Promise<void> {
  // Never let this offline script reach a real Redis.
  delete process.env.REDIS_URL;
  delete process.env.REDIS_URL_DEV;
  const { resolveShabbatLocation } = await import('../src/services/shabbat/location');
  const provider = await import('../src/services/shabbat/windowProvider');

  const base = { candleGeonameid: null, candleLat: null, candleLon: null, candleLabel: null, timezone: null };

  // L1: geonameid wins over lat/lon.
  const l1 = resolveShabbatLocation({
    ...base, candleGeonameid: 281184, candleLat: 40.7, candleLon: -74, candleLabel: 'Jerusalem', timezone: 'America/New_York',
  });
  check('L1 geonameid wins', l1.source === 'city' && l1.key === 'gid:281184' && l1.label === 'Jerusalem' && 'geonameid' in l1.query, l1);

  // L2: lat/lon gets a tz-lookup tzid (not the profile timezone).
  const l2 = resolveShabbatLocation({ ...base, candleLat: 32.08, candleLon: 34.78, timezone: 'America/New_York' });
  check(
    'L2 gps tzid from tz-lookup',
    l2.source === 'gps' && 'tzid' in l2.query && l2.query.tzid === 'Asia/Jerusalem' && l2.key === 'll:32.08,34.78' && l2.label === 'your saved location',
    l2,
  );

  // L3: Los Angeles timezone -> LA principal city, not NYC.
  const l3 = resolveShabbatLocation({ ...base, timezone: 'America/Los_Angeles' });
  check(
    'L3 LA timezone principal city',
    l3.source === 'timezone' && l3.label === 'Los Angeles' && l3.key === 'tz:America/Los_Angeles' &&
      'lat' in l3.query && Math.abs(l3.query.lat - 34.05) < 0.1 && Math.abs(l3.query.lon + 118.24) < 0.1 && l3.query.tzid === 'America/Los_Angeles',
    l3,
  );

  // L4: alias missing from zone.tab -> region geonameid fallback (NYC for US/Eastern).
  const l4 = resolveShabbatLocation({ ...base, timezone: 'US/Eastern' });
  check('L4 alias falls back to region geonameid', l4.source === 'timezone' && 'geonameid' in l4.query && l4.key.startsWith('gid:'), l4);

  // L5: null timezone -> geonameid fallback.
  const l5 = resolveShabbatLocation(base);
  check('L5 null timezone falls back to geonameid', l5.source === 'timezone' && 'geonameid' in l5.query && l5.label === 'your timezone', l5);

  // L6: Asia/Jerusalem zone resolves to Jerusalem lat/lon with the Israel tzid.
  const l6 = resolveShabbatLocation({ ...base, timezone: 'Asia/Jerusalem' });
  check('L6 Israel timezone', l6.label === 'Jerusalem' && 'tzid' in l6.query && l6.query.tzid === 'Asia/Jerusalem', l6);

  // L7: out-of-range lat/lon with a valid profile timezone does not throw.
  const l7 = resolveShabbatLocation({ ...base, candleLat: 999, candleLon: 999, timezone: 'Europe/London' });
  check('L7 bad coords do not throw', l7.key.length > 0, l7);

  // U1-U4: URL shape follows the candle-card convention.
  const s = new Date('2026-09-24T00:00:00Z');
  const e = new Date('2026-10-15T00:00:00Z');
  const urlGid = provider.hebcalRangeUrl(l1, s, e);
  check('U1 M=on and c=on present', urlGid.includes('&M=on') && urlGid.includes('&c=on'), urlGid);
  check('U2 no i= / b= params', !urlGid.includes('i=on') && !urlGid.includes('&b='), urlGid);
  check('U3 geonameid + date range', urlGid.includes('&geonameid=281184') && urlGid.includes('&start=2026-09-24') && urlGid.includes('&end=2026-10-15'), urlGid);
  const urlLl = provider.hebcalRangeUrl(l3, s, e);
  check('U4 lat/lon url carries tzid', urlLl.includes('&latitude=') && urlLl.includes('&longitude=') && urlLl.includes('&tzid=America%2FLos_Angeles'), urlLl);

  // P1: provider fail-open — fetch throws -> [] and no throw.
  const now = new Date('2026-09-26T12:00:00Z');
  provider.__clearMemCacheForTest();
  provider.__setFetchForTest(async () => {
    throw new Error('network down');
  });
  let threw = false;
  let failOpen: ShabbatWindow[] | null = null;
  try {
    failOpen = await provider.getShabbatWindows(l1, now);
  } catch {
    threw = true;
  }
  check('P1 fail-open on fetch error', !threw && Array.isArray(failOpen) && failOpen.length === 0, { threw, failOpen });

  // P2: non-200 -> [].
  provider.__clearMemCacheForTest();
  provider.__setFetchForTest(async () => ({ ok: false, status: 503, json: async () => ({}) }));
  check('P2 fail-open on HTTP 503', (await provider.getShabbatWindows(l1, now)).length === 0);

  // P3: success path returns windows and the second call is served from cache.
  provider.__clearMemCacheForTest();
  let calls = 0;
  const jerusalemJson = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'hebcal-jerusalem-sukkot-2026.json'), 'utf8'));
  provider.__setFetchForTest(async () => {
    calls++;
    return { ok: true, status: 200, json: async () => jerusalemJson };
  });
  const first = await provider.getShabbatWindows(l1, now);
  const second = await provider.getShabbatWindows(l1, now);
  check('P3 success returns windows', first.length === 2 && first[0].end === '2026-09-26T19:07:00+03:00', first);
  check('P3b one fetch per location key (cached)', calls === 1 && second.length === 2, { calls });

  // P4: a failure is negative-cached (no hammering of Hebcal).
  provider.__clearMemCacheForTest();
  calls = 0;
  provider.__setFetchForTest(async () => {
    calls++;
    throw new Error('boom');
  });
  await provider.getShabbatWindows(l1, now);
  await provider.getShabbatWindows(l1, now);
  check('P4 negative cache', calls === 1, { calls });

  // P5: hostile JSON body does not throw.
  provider.__clearMemCacheForTest();
  provider.__setFetchForTest(async () => ({ ok: true, status: 200, json: async () => ({ items: 'nope' }) }));
  check('P5 hostile JSON -> []', (await provider.getShabbatWindows(l1, now)).length === 0);

  provider.__setFetchForTest(null);
}

function localDow(iso: string): number {
  // Day of week of the location-local calendar date (first 10 chars of the offset ISO).
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

async function kindChecks(): Promise<void> {
  const view = (ws: ShabbatWindow[]): Array<[string, string | undefined, string | undefined]> =>
    ws.map((x) => [x.start, x.kind, x.holiday]);

  // K1: NYC Rosh Hashana / Shabbat / Yom Kippur 2027.
  const rh = buildShabbatWindows(fixture('hebcal-nyc-rh-yk-2027.json'));
  check(
    'K1 nyc rh/shabbat/yk kinds + holidays',
    JSON.stringify(view(rh)) ===
      JSON.stringify([
        ['2027-10-01T18:20:00-04:00', 'yomtov', 'Rosh Hashana'],
        ['2027-10-08T18:08:00-04:00', 'shabbat', undefined],
        ['2027-10-10T18:05:00-04:00', 'yomtov', 'Yom Kippur'],
      ]),
    view(rh),
  );
  check('K1b shabbat window has no holiday key', !('holiday' in rh[1]), rh[1]);

  // K2: NYC Sukkot 2026 — holiday is the day-after item, never the candle memo.
  const nyc = buildShabbatWindows(fixture('hebcal-nyc-sukkot-2026.json'));
  check(
    'K2 nyc sukkot / shmini atzeret',
    JSON.stringify(view(nyc)) ===
      JSON.stringify([
        ['2026-09-25T18:30:00-04:00', 'yomtov', 'Sukkot'],
        ['2026-10-02T18:18:00-04:00', 'yomtov', 'Shmini Atzeret'],
      ]),
    view(nyc),
  );

  // K3: Jerusalem + Tel Aviv lat/lon.
  const jer = buildShabbatWindows(fixture('hebcal-jerusalem-sukkot-2026.json'));
  check('K3 jerusalem kinds', jer[0]?.holiday === 'Sukkot' && jer[1]?.holiday === 'Shmini Atzeret' && jer.every((x) => x.kind === 'yomtov'), view(jer));
  const tlv = buildShabbatWindows(fixture('hebcal-telaviv-latlon-sukkot-2026.json'));
  check('K3b tel aviv lat/lon kinds', tlv[0]?.holiday === 'Sukkot' && tlv[1]?.holiday === 'Shmini Atzeret' && tlv.every((x) => x.kind === 'yomtov'), view(tlv));

  // K4: Erev Pesach 2025 — Shabbat flows into Yom Tov; the next day is Erev Pesach (not yomtov).
  const pesach = buildShabbatWindows(fixture('hebcal-nyc-pesach-2025.json'));
  sameWindows('K4 pesach 2025 windows', pesach, [
    ['2025-04-11T19:13:00-04:00', '2025-04-14T20:17:00-04:00'],
    ['2025-04-18T19:20:00-04:00', '2025-04-20T20:24:00-04:00'],
  ]);
  check(
    'K4b pesach kinds',
    pesach[0]?.kind === 'shabbat' && !('holiday' in pesach[0]) && pesach[1]?.kind === 'yomtov' && pesach[1]?.holiday === 'Pesach',
    view(pesach),
  );

  // K5: holidayName cleanup.
  const names: Array<[string, string]> = [
    ['Pesach VII', 'Pesach'],
    ['Rosh Hashana 5788', 'Rosh Hashana'],
    ['Sukkot I', 'Sukkot'],
    ['Shavuot II', 'Shavuot'],
    ['Yom Kippur', 'Yom Kippur'],
    ['Shmini Atzeret', 'Shmini Atzeret'],
  ];
  check('K5 holidayName table', names.every(([i, o]) => holidayName(i) === o), names.map(([i]) => holidayName(i)));

  // K6 (CANDLE-02): no window starts on a Saturday; absorbed candle lightings are never starts.
  const all = [...rh, ...nyc, ...jer, ...tlv, ...pesach];
  check('K6 no window start is a Saturday', all.every((x) => localDow(x.start) !== 6), all.map((x) => x.start));
  const absorbed = [
    '2026-09-26T19:27:00-04:00', '2026-10-03T19:15:00-04:00', '2027-10-02T19:17:00-04:00',
    '2025-04-12T20:15:00-04:00', '2025-04-13T20:16:00-04:00', '2025-04-19T20:23:00-04:00',
  ];
  check('K6b absorbed lightings are not starts', absorbed.every((a) => !all.some((x) => x.start === a)), all.map((x) => x.start));

  // K7: provider stamps place (geoname only) and tzid (both geo types); cache v2.
  delete process.env.REDIS_URL;
  delete process.env.REDIS_URL_DEV;
  const { resolveShabbatLocation } = await import('../src/services/shabbat/location');
  const provider = await import('../src/services/shabbat/windowProvider');
  const base = { candleGeonameid: null, candleLat: null, candleLon: null, candleLabel: null, timezone: null };
  const now = new Date('2026-09-26T12:00:00Z');
  const serve = (name: string, mutate?: (j: any) => void) => {
    const j = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));
    if (mutate) mutate(j);
    provider.__clearMemCacheForTest();
    provider.__setFetchForTest(async () => ({ ok: true, status: 200, json: async () => j }));
  };

  const locNyc = resolveShabbatLocation({ ...base, candleGeonameid: 5128581 });
  serve('hebcal-nyc-sukkot-2026.json');
  const wNyc = await provider.getShabbatWindows(locNyc, now);
  check('K7 nyc place + tzid', wNyc.length === 2 && wNyc.every((x) => x.place === 'New York City' && x.tzid === 'America/New_York'), wNyc);
  check('K7b nyc kind survives provider', wNyc[0]?.kind === 'yomtov' && wNyc[0]?.holiday === 'Sukkot', wNyc[0]);

  const locJer = resolveShabbatLocation({ ...base, candleGeonameid: 281184 });
  serve('hebcal-jerusalem-sukkot-2026.json');
  const wJer = await provider.getShabbatWindows(locJer, now);
  check('K7c jerusalem place + tzid', wJer.length === 2 && wJer.every((x) => x.place === 'Jerusalem' && x.tzid === 'Asia/Jerusalem'), wJer);

  const locTlv = resolveShabbatLocation({ ...base, candleLat: 32.08, candleLon: 34.78 });
  serve('hebcal-telaviv-latlon-sukkot-2026.json');
  const wTlv = await provider.getShabbatWindows(locTlv, now);
  check('K7d lat/lon: no place, tzid stamped', wTlv.length === 2 && wTlv.every((x) => x.place === undefined && x.tzid === 'Asia/Jerusalem'), wTlv);

  serve('hebcal-nyc-sukkot-2026.json', (j) => { j.location.city = '   '; });
  const wEmpty = await provider.getShabbatWindows(locNyc, now);
  check('K7e blank city -> no place', wEmpty.length === 2 && wEmpty.every((x) => x.place === undefined), wEmpty);

  serve('hebcal-nyc-sukkot-2026.json', (j) => { j.location.city = 'x'.repeat(81); });
  const wLong = await provider.getShabbatWindows(locNyc, now);
  check('K7f >80 char city -> no place', wLong.length === 2 && wLong.every((x) => x.place === undefined), wLong);

  serve('hebcal-nyc-sukkot-2026.json', (j) => { j.location.tzid = 'Bad Zone; drop'; });
  const wBadTz = await provider.getShabbatWindows(locNyc, now);
  check('K7g malformed tzid -> no tzid', wBadTz.length === 2 && wBadTz.every((x) => x.tzid === undefined), wBadTz);

  provider.__setFetchForTest(null);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
