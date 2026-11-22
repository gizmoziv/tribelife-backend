// Phase 47-03: proves the candle-lighting reminder engine, entirely offline.
//
// DATABASE_URL points at an invalid host, Redis is disabled, global fetch is replaced (only
// exp.host is captured, Hebcal is served from RECORDED fixtures through the provider's fetch
// hook), every socket connect is blocked and counted, and the pg pool's query() is stubbed.
// No real push is ever sent. Run with:
//   DATABASE_URL=postgres://fixture-no-db.invalid:1/none npx tsx scripts/verify-candle-reminder.ts
import * as fs from 'fs';
import * as path from 'path';

// ── Hard isolation BEFORE any app import ─────────────────────────────────
import * as net from 'net';
process.env.DATABASE_URL = 'postgres://fixture-no-db.invalid:1/none';

/**
 * src/db/index.ts runs dotenv.config(), which would re-populate REDIS_URL / FIREBASE_* / the
 * CANDLE_* switches from a developer's .env AFTER our deletes. So: import db FIRST (lets dotenv
 * run), THEN scrub, and only then import anything that can reach Redis / FCM / the push path.
 */
function scrubEnv(): void {
  for (const k of [
    'REDIS_URL', 'REDIS_URL_DEV', 'ANDROID_FCM_ENABLED', 'FIREBASE_SERVICE_ACCOUNT', 'EXPO_ACCESS_TOKEN',
    'SHABBAT_TEST_WINDOW_USER_IDS', 'SHABBAT_TEST_WINDOW_MINUTES',
    'CANDLE_REMINDERS_ENABLED', 'CANDLE_REMINDER_TEST_USER_IDS',
  ]) delete process.env[k];
}
scrubEnv();

let socketAttempts = 0;
(net.Socket.prototype as any).connect = function () {
  socketAttempts++;
  throw new Error('verify-candle-reminder: outbound sockets are blocked');
};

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

// ── Stubs: Expo transport (global fetch) and the DB pool ─────────────────
type Sent = { url: string; body: any[] };
let expoCalls: Sent[] = [];
let strayFetch = 0;
(globalThis as any).fetch = async (url: string, init?: { body?: string }) => {
  if (!String(url).includes('exp.host')) {
    strayFetch++;
    throw new Error(`unexpected network call to ${url}`);
  }
  expoCalls.push({ url: String(url), body: JSON.parse(init?.body ?? '[]') });
  return { ok: true, status: 200, json: async () => ({ data: [] }) };
};

type PoolQuery = { text: string; values: unknown[] };
let poolQueries: PoolQuery[] = [];
let poolResponder: (q: PoolQuery) => unknown[][] = () => [];
/** Order of events across the pool and the Expo transport (claim must precede send). */
let events: string[] = [];

function sentMessages(): any[] {
  return expoCalls.flatMap((c) => c.body);
}
function reset(): void {
  expoCalls = [];
  poolQueries = [];
  poolResponder = () => [];
  events = [];
}

const FIXTURES = path.join(__dirname, 'fixtures');
function fixture(name: string): any {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));
}
const tok = (n: number): string => `ExponentPushToken[user${n}]`;

async function main(): Promise<void> {
  const { pool } = await import('../src/db'); // dotenv.config() runs here ...
  scrubEnv(); // ... so scrub BEFORE redisCache / fcm are first imported
  check('s0 redis disabled for this run', !process.env.REDIS_URL && !process.env.REDIS_URL_DEV);

  (pool as any).query = async (q: any, values?: unknown[]) => {
    const text = typeof q === 'string' ? q : q.text;
    const vals = typeof q === 'string' ? values ?? [] : q.values ?? values ?? [];
    const entry = { text, values: vals };
    poolQueries.push(entry);
    events.push(/insert into "candle_reminder_log"/i.test(text) ? 'claim' : 'query');
    return { rows: poolResponder(entry), rowCount: 0, fields: [] };
  };
  (pool as any).connect = async () => {
    throw new Error('pool.connect must not be called');
  };

  const gate = await import('../src/services/shabbat/gate');
  const provider = await import('../src/services/shabbat/windowProvider');
  const reminders = await import('../src/services/candle/reminders');

  // Nobody is opted into Shabbat Mode, so sendPushToUser reaches the stubbed Expo transport.
  gate.__setGateDepsForTest({ loadOptedIn: async () => [] });

  // ── TRACER (t1-t6): one NYC user, real SQL + provider + claim + sendPushToUser ──
  const nycFixture = fixture('hebcal-nyc-rh-yk-2027.json');
  const serveNyc = (): void => {
    provider.__clearMemCacheForTest();
    provider.__setFetchForTest(async () => ({ ok: true, status: 200, json: async () => nycFixture }));
  };
  const user7Row = [7, tok(7), 5128581, null, null, null, 'America/New_York', 60];
  const tracerResponder = (claimRows: unknown[][]) => (q: PoolQuery): unknown[][] => {
    if (/^select/i.test(q.text) && /"user_profiles"/i.test(q.text) && /"candle_geonameid"/i.test(q.text)) return [user7Row];
    if (/insert into "candle_reminder_log"/i.test(q.text)) return claimRows;
    return [];
  };
  // Expo transport events are interleaved by wrapping the fetch stub.
  const baseFetch = (globalThis as any).fetch;
  (globalThis as any).fetch = async (url: string, init?: { body?: string }) => {
    if (String(url).includes('exp.host')) events.push('expo');
    return baseFetch(url, init);
  };

  reset();
  serveNyc();
  poolResponder = tracerResponder([[7]]);
  const now1 = new Date('2027-10-08T21:08:00Z'); // 60 min before NYC's 18:08 -04:00 lighting
  const r1 = await reminders.runCandleReminders(now1);
  const m1 = sentMessages();
  check('t2a exactly one Expo message', m1.length === 1, m1);
  check('t2b addressed to user 7', m1[0]?.to === tok(7), m1[0]);
  check('t2c title', m1[0]?.title === '\u{1F56F}\u{FE0F} Candle lighting in 1 hour', m1[0]?.title);
  check('t2d body', m1[0]?.body === 'Shabbat candles at 6:08 PM in New York City. Shabbat Shalom!', m1[0]?.body);
  check(
    't2e data',
    m1[0]?.data?.type === 'candle_reminder' && m1[0]?.data?.candleAt === '2027-10-08T18:08:00-04:00',
    m1[0]?.data,
  );
  check(
    't3 run result',
    r1.candidates === 1 && r1.due === 1 && r1.claimed === 1 && r1.sent === 1 && r1.failed === 0,
    r1,
  );
  const candSql = (poolQueries.find((q) => /^select/i.test(q.text) && /"candle_geonameid"/i.test(q.text))?.text ?? '').toLowerCase();
  check('t4a candidates query left-joins preferences with COALESCE', candSql.includes('left join "notification_preferences"') && candSql.includes('coalesce('), candSql);
  const claimQ = poolQueries.find((q) => /insert into "candle_reminder_log"/i.test(q.text));
  const claimSql = claimQ?.text ?? '';
  check('t4b claim is INSERT ... ON CONFLICT (user_id, candle_date, test_key) DO NOTHING RETURNING', /on conflict \("user_id",\s*"candle_date",\s*"test_key"\) do nothing/i.test(claimSql) && /returning/i.test(claimSql), claimSql);
  check('t4c claim values carry the local date, empty test_key and lead 60', !!claimQ && claimQ.values.includes('2027-10-08') && claimQ.values.includes('') && claimQ.values.includes(60), claimQ?.values);
  check('t5a claim ran before the first Expo call', events.indexOf('claim') !== -1 && events.indexOf('claim') < events.indexOf('expo'), events);
  check('t5b no notifications row is written (push only)', !poolQueries.some((q) => /insert into "notifications"/i.test(q.text)), poolQueries.map((q) => q.text));

  // t6: another instance won the claim -> nothing sent
  reset();
  serveNyc();
  poolResponder = tracerResponder([]);
  const r6 = await reminders.runCandleReminders(now1);
  check('t6 lost claim -> 0 Expo messages, claimed 0', sentMessages().length === 0 && r6.claimed === 0 && r6.due === 1, { r6, sent: sentMessages().length });

  // ═════════════════════════════════════════════════════════════════════
  // Task 2: due-time matrix, holiday skips, exactly-once, copy, fail-open, D-13, cron
  // ═════════════════════════════════════════════════════════════════════
  const location = await import('../src/services/shabbat/location');
  const nycLoc = location.resolveShabbatLocation({ candleGeonameid: 5128581, candleLat: null, candleLon: null, candleLabel: null, timezone: 'America/New_York' });
  const jlmLoc = location.resolveShabbatLocation({ candleGeonameid: 281184, candleLat: null, candleLon: null, candleLabel: null, timezone: 'Asia/Jerusalem' });
  const windowsFor = async (name: string, loc: any): Promise<any[]> => {
    provider.__clearMemCacheForTest();
    const f = fixture(name);
    provider.__setFetchForTest(async () => ({ ok: true, status: 200, json: async () => f }));
    const w = await provider.getShabbatWindows(loc, new Date());
    provider.__clearMemCacheForTest();
    provider.__setFetchForTest(null);
    return w;
  };
  const W_NYC27: any[] = await windowsFor('hebcal-nyc-rh-yk-2027.json', nycLoc);
  const W_NYC26: any[] = await windowsFor('hebcal-nyc-sukkot-2026.json', nycLoc);
  const W_JLM26: any[] = await windowsFor('hebcal-jerusalem-sukkot-2026.json', jlmLoc);
  const W_PES25: any[] = await windowsFor('hebcal-nyc-pesach-2025.json', nycLoc);
  check('w0 fixtures produce windows with kind/holiday/place/tzid', W_NYC27.length === 3 && W_NYC27[0].kind === 'yomtov' && W_NYC27[0].holiday === 'Rosh Hashana' && W_NYC27[0].place === 'New York City' && W_NYC27[0].tzid === 'America/New_York', W_NYC27[0]);

  const MIN = 60_000;
  const LEADS = [30, 60, 120] as const;
  const winByStart = (ws: any[], startPrefix: string): any => ws.find((w) => String(w.start).startsWith(startPrefix));

  // ── b) due-time matrix ───────────────────────────────────────────────
  const S_ISO = '2027-10-08T18:08:00-04:00';
  const S = Date.parse(S_ISO);
  const dueStarts = (ws: any[], lead: 30 | 60 | 120, ms: number): string[] => reminders.dueReminders(ws, lead, ms).map((w) => w.start);
  for (const lead of LEADS) {
    const at = S - lead * MIN;
    check(`b1 lead ${lead}: due at S-lead`, JSON.stringify(dueStarts(W_NYC27, lead, at)) === JSON.stringify([S_ISO]), dueStarts(W_NYC27, lead, at));
    check(`b2 lead ${lead}: not due 1 min before`, dueStarts(W_NYC27, lead, at - MIN).length === 0);
    check(`b3 lead ${lead}: still due at +14 min`, dueStarts(W_NYC27, lead, at + 14 * MIN).length === 1);
    check(`b4 lead ${lead}: stale at +16 min`, dueStarts(W_NYC27, lead, at + 16 * MIN).length === 0);
    check(`b5 lead ${lead}: not due at the lighting itself`, dueStarts(W_NYC27, lead, S).length === 0);
    check(`b6 lead ${lead}: not due 1 min after`, dueStarts(W_NYC27, lead, S + MIN).length === 0);
  }

  // ── c) lightings inside a holiday are never reminded ─────────────────
  const inHoliday: Array<[string, any[], string]> = [
    ['RH 2027 second night', W_NYC27, '2027-10-02T19:17:00-04:00'],
    ['NYC Sukkot 2026 second night', W_NYC26, '2026-09-26T19:27:00-04:00'],
    ['Pesach 2025 Sat-night lighting', W_PES25, '2025-04-12T20:15:00-04:00'],
    ['Pesach 2025 Sunday-night lighting', W_PES25, '2025-04-13T20:16:00-04:00'],
  ];
  for (const [name, ws, iso] of inHoliday) {
    const all = LEADS.every((lead) => dueStarts(ws, lead, Date.parse(iso) - lead * MIN).length === 0);
    check(`c1 ${name}: nothing due at I-lead for 30/60/120`, all);
    check(`c2 ${name}: the lighting is not a window start`, !ws.some((w) => w.start === iso), iso);
  }
  const synthA = { start: '2027-03-01T10:00:00Z', end: '2027-03-02T10:00:00Z' };
  const synthB = { start: '2027-03-02T10:30:00Z', end: '2027-03-03T10:00:00Z' };
  check('c3 synthetic: reminder time falls in the previous window -> not due', reminders.dueReminders([synthA, synthB], 60, Date.parse(synthB.start) - 60 * MIN).length === 0);

  // ── fake deps harness ────────────────────────────────────────────────
  const store = new Set<string>();
  let claimRows: any[] = [];
  let sends: Array<{ token: string | null; title: string; body: string; data: any; userId: number }> = [];
  let windowCalls: string[] = [];
  let fakeCandidates: any[] = [];
  let windowsByKey: Record<string, any[] | 'throw'> = {};
  let claimThrows = false;
  let sendThrowsFor: number[] = [];
  const cand = (userId: number, over: Record<string, unknown> = {}): any => ({
    userId, expoPushToken: tok(userId), candleGeonameid: 5128581, candleLat: null, candleLon: null,
    candleLabel: null, timezone: 'America/New_York', leadMinutes: 60, ...over,
  });
  const installFakes = (): void => {
    reminders.__setCandleDepsForTest({
      loadCandidates: async (only) => fakeCandidates.filter((c) => !only || only.includes(c.userId)),
      getWindows: async (loc) => {
        windowCalls.push(loc.key);
        const w = windowsByKey[loc.key];
        if (w === 'throw') throw new Error('hebcal exploded');
        return (w as any[]) ?? [];
      },
      claim: async (rows) => {
        if (claimThrows) throw new Error('claim down');
        const won = new Set<string>();
        for (const r of rows) {
          const k = `${r.userId}|${r.candleDate}|${r.testKey}`;
          if (store.has(k)) continue;
          store.add(k);
          claimRows.push(r);
          won.add(`${r.userId}|${r.testKey}`);
        }
        return won;
      },
      send: async (token, title, body, data, userId) => {
        if (sendThrowsFor.includes(userId)) throw new Error('send down');
        sends.push({ token, title, body, data, userId });
      },
    });
  };
  const freshFakes = (): void => {
    store.clear();
    claimRows = [];
    sends = [];
    windowCalls = [];
    fakeCandidates = [];
    windowsByKey = { [nycLoc.key]: W_NYC27 };
    claimThrows = false;
    sendThrowsFor = [];
    reminders.__resetCandleTestStateForTest();
    installFakes();
  };
  const T60 = new Date(S - 60 * MIN);

  // ── d) exactly-once ──────────────────────────────────────────────────
  freshFakes();
  fakeCandidates = [cand(1)];
  await reminders.runCandleReminders(T60);
  check('d1a first run sends once', sends.length === 1, sends.length);
  await reminders.runCandleReminders(T60);
  check('d1b rerun in the same minute (restart) sends nothing more', sends.length === 1, sends.length);
  check('d1c claim key is (user, local date, empty test_key)', claimRows.length === 1 && claimRows[0].candleDate === '2027-10-08' && claimRows[0].testKey === '' && claimRows[0].leadMinutes === 60, claimRows);

  freshFakes();
  fakeCandidates = [cand(1)];
  await Promise.all([reminders.runCandleReminders(T60), reminders.runCandleReminders(T60)]);
  check('d2 two concurrent runs (two instances) send once in total', sends.length === 1, sends.length);

  freshFakes();
  fakeCandidates = [cand(1, { leadMinutes: 60 })];
  await reminders.runCandleReminders(T60);
  fakeCandidates = [cand(1, { leadMinutes: 30 })];
  await reminders.runCandleReminders(new Date(S - 30 * MIN));
  check('d3 lead changed after the claim -> no second send', sends.length === 1, sends.length);

  freshFakes();
  windowsByKey = {
    [jlmLoc.key]: [{ start: '2027-10-08T17:50:00+03:00', end: '2027-10-09T19:00:00+03:00', kind: 'shabbat', place: 'Jerusalem', tzid: 'Asia/Jerusalem' }],
    [nycLoc.key]: W_NYC27,
  };
  fakeCandidates = [cand(1, { candleGeonameid: 281184, timezone: 'Asia/Jerusalem' })];
  await reminders.runCandleReminders(new Date(Date.parse('2027-10-08T17:50:00+03:00') - 60 * MIN));
  fakeCandidates = [cand(1)]; // moved to New York, same Friday
  await reminders.runCandleReminders(T60);
  check('d4 location changed after the claim (same date) -> no second send', sends.length === 1 && sends[0].body.includes('Jerusalem'), sends.map((x) => x.body));

  freshFakes();
  fakeCandidates = [cand(1)];
  claimThrows = true;
  let d5Resolved = false;
  const d5 = await reminders.runCandleReminders(T60).then((r) => { d5Resolved = true; return r; });
  check('d5 claim failure: nothing sent and the run resolves', sends.length === 0 && d5Resolved && d5.claimed === 0 && d5.due === 1, d5);

  freshFakes();
  fakeCandidates = [cand(1), cand(2)];
  sendThrowsFor = [1];
  const d6 = await reminders.runCandleReminders(T60);
  check('d6a one failing send does not block the other', sends.length === 1 && sends[0].userId === 2 && d6.failed === 1 && d6.sent === 1, { d6, sends: sends.length });
  sendThrowsFor = [];
  await reminders.runCandleReminders(new Date(T60.getTime() + MIN));
  check('d6b a failed send is never retried', sends.length === 1, sends.length);

  // ── e) copy ──────────────────────────────────────────────────────────
  const copyOf = (lead: 30 | 60 | 120, w: any, place: string | null) => reminders.buildReminderCopy({ lead, window: w, place });
  const shab = winByStart(W_NYC27, '2027-10-08');
  check('e1 titles 30/60/120', copyOf(30, shab, null).title === '\u{1F56F}\u{FE0F} Candle lighting in 30 minutes' && copyOf(60, shab, null).title === '\u{1F56F}\u{FE0F} Candle lighting in 1 hour' && copyOf(120, shab, null).title === '\u{1F56F}\u{FE0F} Candle lighting in 2 hours');
  check('e2 Rosh Hashana', copyOf(60, winByStart(W_NYC27, '2027-10-01'), 'New York City').body === 'Rosh Hashana candles at 6:20 PM in New York City. Chag Sameach!', copyOf(60, winByStart(W_NYC27, '2027-10-01'), 'New York City').body);
  check('e3 Yom Kippur', copyOf(60, winByStart(W_NYC27, '2027-10-10'), 'New York City').body === "Yom Kippur candles at 6:05 PM in New York City. G'mar Chatima Tova and an easy fast!", copyOf(60, winByStart(W_NYC27, '2027-10-10'), 'New York City').body);
  check('e4 Shmini Atzeret (NYC 2026)', copyOf(60, winByStart(W_NYC26, '2026-10-02'), 'New York City').body === 'Shmini Atzeret candles at 6:18 PM in New York City. Chag Sameach!', copyOf(60, winByStart(W_NYC26, '2026-10-02'), 'New York City').body);
  check('e5 Sukkot (Jerusalem 2026)', copyOf(60, winByStart(W_JLM26, '2026-09-25'), 'Jerusalem').body === 'Sukkot candles at 5:52 PM in Jerusalem. Chag Sameach!', copyOf(60, winByStart(W_JLM26, '2026-09-25'), 'Jerusalem').body);
  check('e6 Pesach VII -> Pesach', copyOf(60, winByStart(W_PES25, '2025-04-18'), 'New York City').body === 'Pesach candles at 7:20 PM in New York City. Chag Sameach!', copyOf(60, winByStart(W_PES25, '2025-04-18'), 'New York City').body);
  check('e7 no place omits " in ..."', copyOf(60, shab, null).body === 'Shabbat candles at 6:08 PM. Shabbat Shalom!', copyOf(60, shab, null).body);
  check('e8 placeName', reminders.placeName('Tel Aviv, Israel', 'x') === 'Tel Aviv' && reminders.placeName('Current location', 'New York City') === 'New York City' && reminders.placeName('  ', undefined) === null && reminders.placeName(null, 'New York City') === 'New York City' && reminders.placeName(null, undefined) === null && reminders.placeName('current LOCATION', undefined) === null);

  // ── h/i) fail-open + eligibility ─────────────────────────────────────
  freshFakes();
  windowsByKey = { [nycLoc.key]: [] };
  fakeCandidates = [cand(1)];
  const h1 = await reminders.runCandleReminders(T60);
  check('h1 no windows -> 0 due, nothing sent', h1.due === 0 && sends.length === 0, h1);

  freshFakes();
  windowsByKey = { [nycLoc.key]: 'throw', 'gid:2': W_NYC27 };
  fakeCandidates = [cand(1), cand(2, { candleGeonameid: 2 })];
  const h2 = await reminders.runCandleReminders(T60);
  check('h2 one location throws -> the other is still sent', sends.length === 1 && sends[0].userId === 2 && h2.failed === 0, { h2, sends: sends.length });

  freshFakes();
  fakeCandidates = [cand(1), cand(2), cand(3, { candleGeonameid: null, timezone: 'America/New_York' })];
  const i1 = await reminders.runCandleReminders(T60);
  check('i1 timezone-only candidate skipped, no provider call for it', i1.skippedNoLocation === 1 && !windowCalls.includes('tz:America/New_York') && sends.every((x) => x.userId !== 3), { i1, windowCalls });
  check('i2 two users on the same key -> one provider call', windowCalls.filter((k) => k === nycLoc.key).length === 1 && i1.locations === 1 && sends.length === 2, { windowCalls, sends: sends.length });

  freshFakes();
  fakeCandidates = [cand(1, { leadMinutes: null }), cand(2, { leadMinutes: 45 })];
  await reminders.runCandleReminders(T60);
  check('i3 lead null or 45 is treated as 60', sends.length === 2 && sends.every((x) => x.title.endsWith('in 1 hour')), sends.map((x) => x.title));

  // ── f2) default candidates SQL ───────────────────────────────────────
  reminders.__setCandleDepsForTest(null);
  reset();
  await reminders.runCandleReminders(T60);
  const sql1 = (poolQueries.find((q) => /^select/i.test(q.text))?.text ?? '').toLowerCase();
  check('f2a banned users excluded', sql1.includes('"banned_at" is null'), sql1);
  check('f2b access_status null/approved only', sql1.includes('"access_status" is null') && sql1.includes('"access_status" = '), sql1);
  check('f2c candle location required', sql1.includes('"candle_geonameid" is not null') && sql1.includes('"candle_lat" is not null'), sql1);
  check('f2d no user-id filter without onlyUserIds', !/"user_id" in \(/.test(sql1), sql1);
  reset();
  await reminders.runCandleReminders(T60, { onlyUserIds: [12, 345] });
  const q2 = poolQueries.find((q) => /^select/i.test(q.text));
  check('f2e onlyUserIds -> IN filter with the ids', /"user_id" in \(/i.test(q2?.text ?? '') && q2!.values.includes(12) && q2!.values.includes(345), q2);

  // ── k) D-13 test switch ──────────────────────────────────────────────
  freshFakes();
  const Z = (iso: string): number => Date.parse(iso);
  check('k1a first call fixes the fake lighting at the next 5-minute boundary', reminders.testLightingMs(7, 60, Z('2026-11-24T15:01:30Z')) === Z('2026-11-24T16:05:00Z'));
  check('k1b later calls return the stored value', reminders.testLightingMs(7, 60, Z('2026-11-24T17:30:00Z')) === Z('2026-11-24T16:05:00Z'));
  reminders.__resetCandleTestStateForTest();
  check('k1c reset forgets it', reminders.testLightingMs(7, 30, Z('2026-11-24T15:00:00Z')) === Z('2026-11-24T15:35:00Z'));
  check('k2a localIsoMinute New York winter', reminders.localIsoMinute(Z('2026-11-24T16:05:00Z'), 'America/New_York') === '2026-11-24T11:05:00-05:00', reminders.localIsoMinute(Z('2026-11-24T16:05:00Z'), 'America/New_York'));
  check('k2b localIsoMinute Jerusalem', reminders.localIsoMinute(Z('2026-11-24T16:05:00Z'), 'Asia/Jerusalem') === '2026-11-24T18:05:00+02:00', reminders.localIsoMinute(Z('2026-11-24T16:05:00Z'), 'Asia/Jerusalem'));
  check('k2c localIsoMinute summer carries -04:00', reminders.localIsoMinute(Z('2027-07-14T16:05:00Z'), 'America/New_York') === '2027-07-14T12:05:00-04:00', reminders.localIsoMinute(Z('2027-07-14T16:05:00Z'), 'America/New_York'));
  check('k2d invalid zone -> null, UTC -> +00:00', reminders.localIsoMinute(Z('2026-11-24T16:05:00Z'), 'Not/AZone') === null && reminders.localIsoMinute(Z('2026-11-24T16:05:00Z'), 'UTC') === '2026-11-24T16:05:00+00:00', reminders.localIsoMinute(Z('2026-11-24T16:05:00Z'), 'UTC'));

  freshFakes();
  fakeCandidates = [cand(7, { leadMinutes: 30 })];
  const opts7 = { testUserIds: [7] };
  const k3a = await reminders.runCandleReminders(new Date('2026-11-24T15:00:00Z'), opts7);
  check('k3a first evaluation stores the slot and sends nothing', sends.length === 0 && k3a.due === 0, k3a);
  const k3b = await reminders.runCandleReminders(new Date('2026-11-24T15:05:00Z'), opts7);
  check('k3b one push at lead before the fake lighting', sends.length === 1 && k3b.test === 1 && k3b.sent === 1, { k3b, sends: sends.length });
  check('k3c Shabbat copy, real place, local time', sends[0]?.title === '\u{1F56F}\u{FE0F} Candle lighting in 30 minutes' && sends[0]?.body === 'Shabbat candles at 10:35 AM in New York City. Shabbat Shalom!', sends[0]);
  check('k3d data type + local ISO candleAt', sends[0]?.data?.type === 'candle_reminder' && sends[0]?.data?.candleAt === '2026-11-24T10:35:00-05:00', sends[0]?.data);
  check('k3e claim row carries date + test key', claimRows[0]?.candleDate === '2026-11-24' && claimRows[0]?.testKey === 'test:10:35', claimRows[0]);
  await reminders.runCandleReminders(new Date('2026-11-24T15:06:00Z'), opts7);
  check('k4a next minute sends nothing', sends.length === 1, sends.length);
  reminders.__resetCandleTestStateForTest(); // second pod: same slot, shared claim store
  await reminders.runCandleReminders(new Date('2026-11-24T15:00:00Z'), opts7);
  await reminders.runCandleReminders(new Date('2026-11-24T15:05:00Z'), opts7);
  check('k4b second pod computing the same slot sends nothing extra', sends.length === 1, sends.length);
  reminders.__resetCandleTestStateForTest(); // restart later: a new slot
  await reminders.runCandleReminders(new Date('2026-11-24T15:20:00Z'), opts7);
  await reminders.runCandleReminders(new Date('2026-11-24T15:25:00Z'), opts7);
  check('k4c restart in a later slot sends a new push with its own key', sends.length === 2 && claimRows[1]?.testKey === 'test:10:55', { n: sends.length, row: claimRows[1] });

  freshFakes();
  fakeCandidates = [cand(7, { leadMinutes: 60 })];
  await reminders.runCandleReminders(new Date('2027-10-08T14:00:00Z'), opts7);
  await reminders.runCandleReminders(new Date('2027-10-08T14:05:00Z'), opts7);
  check('k5a Friday: test push at its own slot', sends.length === 1 && claimRows[0]?.testKey === 'test:11:05' && claimRows[0]?.candleDate === '2027-10-08' && sends[0].data.candleAt === '2027-10-08T11:05:00-04:00', { sends: sends.length, row: claimRows[0] });
  await reminders.runCandleReminders(T60, opts7);
  check('k5b the real Friday reminder still sends (own key)', sends.length === 2 && claimRows[1]?.testKey === '' && sends[1].data.candleAt === S_ISO, { n: sends.length, row: claimRows[1] });

  freshFakes();
  fakeCandidates = [cand(7), cand(8), cand(9, { candleGeonameid: null, timezone: 'America/New_York' })];
  reminders.__resetCandleTestStateForTest();
  await reminders.runCandleReminders(new Date('2026-11-24T15:00:00Z'), { testUserIds: [7, 9, 10] });
  await reminders.runCandleReminders(new Date('2026-11-24T15:05:00Z'), { testUserIds: [7, 9, 10] });
  check('k6 only the listed, eligible user gets a fake lighting', sends.length === 1 && sends[0].userId === 7 && claimRows.every((r) => r.userId === 7), { sends: sends.map((x) => x.userId), claims: claimRows.map((r) => r.userId) });

  // k7: test claim through the default claim SQL (stubbed pool)
  reminders.__setCandleDepsForTest({
    loadCandidates: async () => [cand(7, { leadMinutes: 30 })],
    getWindows: async () => W_NYC27,
    send: async (token, title, body, data, userId) => { sends.push({ token, title, body, data, userId }); },
  });
  reset();
  sends = [];
  reminders.__resetCandleTestStateForTest();
  poolResponder = (q) => (/insert into "candle_reminder_log"/i.test(q.text) ? [[7, 'test:10:35']] : []);
  await reminders.runCandleReminders(new Date('2026-11-24T15:00:00Z'), opts7);
  await reminders.runCandleReminders(new Date('2026-11-24T15:05:00Z'), opts7);
  const k7 = poolQueries.find((q) => /insert into "candle_reminder_log"/i.test(q.text));
  check('k7 test claim SQL uses the 3-column conflict target and the test key', !!k7 && /on conflict \("user_id",\s*"candle_date",\s*"test_key"\) do nothing/i.test(k7.text) && k7.values.includes('test:10:35') && k7.values.includes('2026-11-24') && sends.length === 1, { k7, sends: sends.length });

  // ── j) cron ──────────────────────────────────────────────────────────
  const job = await import('../src/jobs/candleReminder');
  check('j1 parseCandleTestUserIds', JSON.stringify(job.parseCandleTestUserIds('12, 345,abc,-1,12')) === '[12,345]' && job.parseCandleTestUserIds(undefined).length === 0 && job.parseCandleTestUserIds('0, 1.5, 7').join() === '7');
  delete process.env.CANDLE_REMINDERS_ENABLED;
  delete process.env.CANDLE_REMINDER_TEST_USER_IDS;
  check('j2 nothing set -> null', job.startCandleReminderCron() === null);
  process.env.CANDLE_REMINDERS_ENABLED = 'TRUE';
  check('j3 flag must be exactly "true"', job.startCandleReminderCron() === null);
  process.env.CANDLE_REMINDER_TEST_USER_IDS = '7';
  delete process.env.CANDLE_REMINDERS_ENABLED;
  const testTask = job.startCandleReminderCron();
  check('j4 test ids only -> a scheduled task (mode test)', testTask !== null);
  testTask?.stop();
  process.env.CANDLE_REMINDERS_ENABLED = 'true';
  delete process.env.CANDLE_REMINDER_TEST_USER_IDS;
  const allTask = job.startCandleReminderCron();
  check('j5 flag true -> a scheduled task (mode all)', allTask !== null);
  allTask?.stop();
  delete process.env.CANDLE_REMINDERS_ENABLED;

  freshFakes();
  fakeCandidates = [cand(1)];
  let release: () => void = () => {};
  const gateP = new Promise<void>((r) => { release = r; });
  reminders.__setCandleDepsForTest({
    loadCandidates: async () => fakeCandidates,
    getWindows: async () => { await gateP; return W_NYC27; },
    claim: async () => new Set<string>(),
    send: async () => {},
  });
  const tick1 = job.runCandleReminderTick(T60);
  const tick2 = await job.runCandleReminderTick(T60);
  release();
  const tick1Res = await tick1;
  const tick3 = await job.runCandleReminderTick(T60);
  check('j6 overlapping tick is skipped, later ticks run again', tick2 === 'skipped' && tick1Res !== 'skipped' && tick3 !== 'skipped', { tick2, tick3: typeof tick3 });
  reminders.__setCandleDepsForTest(null);

  // ═════════════════════════════════════════════════════════════════════
  // Task 3: preferences helpers + route wiring
  // ═════════════════════════════════════════════════════════════════════
  const prefs = await import('../src/services/candle/prefs');
  const inp = (over: Record<string, unknown> = {}): any => ({ candleGeonameid: null, candleLat: null, candleLon: null, candleLabel: null, timezone: null, ...over });

  // p1 isCandleLocationSet (same resolver as the cron)
  check('p1a geonameid -> set', prefs.isCandleLocationSet(inp({ candleGeonameid: 5128581 })) === true);
  check('p1b lat+lon -> set', prefs.isCandleLocationSet(inp({ candleLat: 32.08, candleLon: 34.78 })) === true);
  check('p1c lat only -> not set', prefs.isCandleLocationSet(inp({ candleLat: 32.08, timezone: 'America/New_York' })) === false);
  check('p1d timezone only -> not set', prefs.isCandleLocationSet(inp({ timezone: 'America/New_York' })) === false && prefs.isCandleLocationSet(inp()) === false);
  check('p1e unusable coordinates + no timezone -> not set', prefs.isCandleLocationSet(inp({ candleLat: 91, candleLon: 0 })) === false);

  // p2 effectiveCandleReminder
  check('p2 effective matrix', prefs.effectiveCandleReminder(true, null) === true && prefs.effectiveCandleReminder(true, false) === false && prefs.effectiveCandleReminder(true, true) === true && prefs.effectiveCandleReminder(false, null) === false && prefs.effectiveCandleReminder(false, true) === false && prefs.effectiveCandleReminder(true, undefined) === true);

  // p3 withCandleFields
  const baseRow = { id: 1, userId: 7, dmsPush: true, candleReminderEnabled: null as boolean | null, candleReminderLeadMinutes: 60 };
  const p3a = prefs.withCandleFields(baseRow, inp({ candleGeonameid: 5128581 }));
  check('p3a null + location -> effective ON, lead 60, row preserved', p3a.candleLocationSet === true && p3a.candleReminder === true && p3a.candleReminderLeadMinutes === 60 && p3a.id === 1 && p3a.dmsPush === true && p3a.candleReminderEnabled === null, p3a);
  const p3b = prefs.withCandleFields({ ...baseRow, candleReminderEnabled: false }, inp({ candleGeonameid: 5128581 }));
  check('p3b stored false -> OFF', p3b.candleReminder === false && p3b.candleLocationSet === true, p3b);
  const p3c = prefs.withCandleFields({ ...baseRow, candleReminderLeadMinutes: 45 }, inp({ candleGeonameid: 5128581 }));
  check('p3c lead 45 in the row -> 60', p3c.candleReminderLeadMinutes === 60, p3c);
  const p3d = prefs.withCandleFields({ ...baseRow, candleReminderEnabled: true }, inp({ timezone: 'America/New_York' }));
  check('p3d no location -> locationSet false and effective OFF even when stored true', p3d.candleLocationSet === false && p3d.candleReminder === false, p3d);
  const p3e = prefs.withCandleFields({ ...baseRow, candleReminderLeadMinutes: 120 }, inp({ candleGeonameid: 1 }));
  check('p3e lead 120 passes through', p3e.candleReminderLeadMinutes === 120);

  // p4 parseCandlePrefsUpdate
  const pp = prefs.parseCandlePrefsUpdate;
  const p4a = pp({}, false);
  check('p4a empty body -> ok, no updates', p4a.ok === true && Object.keys((p4a as any).updates).length === 0, p4a);
  const p4b = pp({ candleReminder: true }, false);
  check('p4b ON without location -> 422', p4b.ok === false && (p4b as any).status === 422 && (p4b as any).error === 'Set your candle-lighting location first', p4b);
  const p4c = pp({ candleReminder: true }, true);
  check('p4c ON with location -> candleReminderEnabled true', p4c.ok === true && (p4c as any).updates.candleReminderEnabled === true, p4c);
  const p4d = pp({ candleReminder: false }, false);
  check('p4d OFF without location is allowed', p4d.ok === true && (p4d as any).updates.candleReminderEnabled === false, p4d);
  const p4e = pp({ candleReminder: 'yes' }, true);
  check('p4e non-boolean candleReminder ignored, not coerced', p4e.ok === true && Object.keys((p4e as any).updates).length === 0, p4e);
  const p4f = pp({ candleReminderLeadMinutes: 120 }, false);
  check('p4f lead 120 accepted', p4f.ok === true && (p4f as any).updates.candleReminderLeadMinutes === 120, p4f);
  for (const bad of [45, '60', null, 0, 61, true, [60]]) {
    const r = pp({ candleReminderLeadMinutes: bad }, true);
    check(`p4g lead ${JSON.stringify(bad)} -> 400`, r.ok === false && (r as any).status === 400 && (r as any).error === 'candleReminderLeadMinutes must be 30, 60 or 120', r);
  }
  const p4h = pp(null, true);
  const p4i = pp('x', true);
  check('p4h non-object body tolerated', p4h.ok === true && p4i.ok === true);
  const p4j = pp({ candleReminder: true, candleReminderLeadMinutes: 45 }, false);
  check('p4j 422 is reported before the lead is looked at (nothing written either way)', p4j.ok === false && (p4j as any).status === 422, p4j);

  // p5 route wiring (source text)
  const routeSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'notifications.ts'), 'utf8');
  const wrapCount = (routeSrc.match(/withCandleFields\(withShabbatFields\(prefs\), req\.user!\)/g) ?? []).length;
  check('p5a GET + both PUT returns wrap with withCandleFields', wrapCount === 3, wrapCount);
  const putStart = routeSrc.indexOf("router.put('/preferences'");
  const putEnd = routeSrc.indexOf('export default router', putStart);
  const putSrc = routeSrc.slice(putStart, putEnd);
  const parseAt = putSrc.indexOf('parseCandlePrefsUpdate(');
  const firstAwait = putSrc.indexOf('await db');
  check('p5b parseCandlePrefsUpdate( runs before the first await db in PUT', parseAt !== -1 && firstAwait !== -1 && parseAt < firstAwait, { parseAt, firstAwait });
  check('p5c PUT keyed by req.user id only (no user id read from the body)', /const userId = req\.user!\.id;/.test(putSrc) && !/req\.body[^;]*userId/.test(putSrc));
  check('p5d no bare withShabbatFields(prefs) response left', !/res\.json\(withShabbatFields\(prefs\)\)/.test(routeSrc));

  // ── Isolation proof ───────────────────────────────────────────────────
  check('z no stray fetch, no socket opened (no DB / Redis / network)', strayFetch === 0 && socketAttempts === 0, { strayFetch, socketAttempts });
  console.log(failedIds.length === 0 ? `CANDLE_REMINDER_OK ${passCount}/${total}` : `CANDLE_REMINDER_FAIL ${passCount}/${total}`);
  process.exit(failedIds.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('verify script crashed:', err);
  process.exit(2);
});
