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

  // ── Isolation proof ───────────────────────────────────────────────────
  check('z no stray fetch, no socket opened (no DB / Redis / network)', strayFetch === 0 && socketAttempts === 0, { strayFetch, socketAttempts });
  console.log(failedIds.length === 0 ? `CANDLE_REMINDER_OK ${passCount}/${total}` : `CANDLE_REMINDER_FAIL ${passCount}/${total}`);
  process.exit(failedIds.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('verify script crashed:', err);
  process.exit(2);
});
