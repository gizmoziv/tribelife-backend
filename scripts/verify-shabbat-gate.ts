// Phase 45-02: proves the Shabbat/Yom Tov push gate, hold ledger, D-14 silent badge, summary
// text/claim/cron and the "no bypass path" grep guard.
//
// Fully offline: DATABASE_URL points at an invalid host, Redis is disabled, global fetch is
// replaced (Expo is never contacted) and the pg pool's query() is stubbed so even a stray DB
// call cannot leave the process. Run with:
//   DATABASE_URL=postgres://fixture-no-db.invalid:1/none npx tsx scripts/verify-shabbat-gate.ts
import * as fs from 'fs';
import * as path from 'path';

// ── Hard isolation BEFORE any app import ─────────────────────────────────
import * as net from 'net';
process.env.DATABASE_URL = 'postgres://fixture-no-db.invalid:1/none';

/**
 * src/db/index.ts runs dotenv.config(), which would re-populate REDIS_URL / REDIS_URL_DEV /
 * FIREBASE_* from a developer's .env AFTER our deletes (and src/lib/redisCache.ts reads the URL
 * once at import). So: import db FIRST (lets dotenv run), THEN scrub, and only then import
 * anything that can reach Redis/FCM.
 */
function scrubEnv(): void {
  for (const k of [
    'REDIS_URL', 'REDIS_URL_DEV', 'ANDROID_FCM_ENABLED', 'FIREBASE_SERVICE_ACCOUNT', 'EXPO_ACCESS_TOKEN',
    'SHABBAT_TEST_WINDOW_USER_IDS', 'SHABBAT_TEST_WINDOW_MINUTES',
  ]) delete process.env[k];
}
scrubEnv();

// Belt and braces: ANY socket connect (Redis, Postgres, ...) is blocked and counted.
let socketAttempts = 0;
(net.Socket.prototype as any).connect = function () {
  socketAttempts++;
  throw new Error('verify-shabbat-gate: outbound sockets are blocked');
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

function sentMessages(): any[] {
  return expoCalls.flatMap((c) => c.body);
}
function reset(): void {
  expoCalls = [];
  poolQueries = [];
  poolResponder = () => [];
}

// ── Fakes for the gate's dependencies ────────────────────────────────────
type LedgerRow = { windowEnd: number; counts: Record<string, number> };
const ledger = new Map<number, LedgerRow>();
let optedIn: number[] = [];
let windowsMode: 'active' | 'outside' | 'throw' | 'empty' = 'active';
let tokenRows = new Map<number, { token: string; tokenType: 'expo' | 'fcm'; platform: string }[]>();
let loadThrows = false;

function activeWindowAround(now: Date): { start: string; end: string } {
  return { start: new Date(now.getTime() - 3600_000).toISOString(), end: new Date(now.getTime() + 3600_000).toISOString() };
}

const tok = (n: number): string => `ExponentPushToken[user${n}]`;

async function main(): Promise<void> {
  const { pool } = await import('../src/db'); // dotenv.config() runs here ...
  scrubEnv(); // ... so scrub BEFORE redisCache / fcm are first imported
  check('s0 redis disabled for this run', !process.env.REDIS_URL && !process.env.REDIS_URL_DEV);
  const gate = await import('../src/services/shabbat/gate');
  const push = await import('../src/services/pushNotifications');
  const summary = await import('../src/services/shabbat/summary');

  (pool as any).query = async (q: any, values?: unknown[]) => {
    const text = typeof q === 'string' ? q : q.text;
    const vals = typeof q === 'string' ? values ?? [] : q.values ?? values ?? [];
    const entry = { text, values: vals };
    poolQueries.push(entry);
    return { rows: poolResponder(entry), rowCount: 0, fields: [] };
  };
  (pool as any).connect = async () => {
    throw new Error('pool.connect must not be called');
  };

  reinstallFakes(gate);

  const fresh = (): void => {
    reset();
    ledger.clear();
    optedIn = [];
    windowsMode = 'active';
    tokenRows = new Map();
    loadThrows = false;
    gate.__resetGateStateForTest();
    delete process.env.SHABBAT_TEST_WINDOW_USER_IDS;
    delete process.env.SHABBAT_TEST_WINDOW_MINUTES;
  };

  const personMsg = (n: number, type = 'chat') => ({
    to: tok(n),
    title: 'Dana',
    body: 'hi',
    data: { type },
    sound: 'default' as const,
  });
  const personPush = (n: number, type = 'chat') => ({ recipientId: n, legacyToken: tok(n), message: personMsg(n, type) });

  // ── summaryBucket ────────────────────────────────────────────────────
  check('B1 chat->messages', gate.summaryBucket('chat') === 'messages');
  check('B2 new_dm->messages', gate.summaryBucket('new_dm') === 'messages');
  check('B3 group->messages', gate.summaryBucket('group') === 'messages');
  check('B4 mention->mentions', gate.summaryBucket('mention') === 'mentions');
  check('B5 beacon_match->beacon_matches', gate.summaryBucket('beacon_match') === 'beacon_matches');
  check('B6 news_breaking->news', gate.summaryBucket('news_breaking') === 'news');
  check('B7 org_invite->other', gate.summaryBucket('org_invite') === 'other');
  check('B8 undefined->other', gate.summaryBucket(undefined) === 'other');

  // ── a) opted-in + active window: deliverPersonPush sends nothing, ledger +1 ─
  fresh();
  optedIn = [1];
  await push.deliverPersonPush(personPush(1));
  check('a1 held user: 0 expo messages', sentMessages().length === 0, sentMessages());
  check('a2 ledger messages=1', ledger.get(1)?.counts.messages === 1, [...ledger]);
  check('a3 ledger window_end = active window end', ledger.get(1)!.windowEnd > Date.now(), ledger.get(1));
  check('a4 gate touched no DB (injected deps only)', poolQueries.length === 0, poolQueries);

  // ── b) mode off: delivered, ledger empty ──────────────────────────────
  fresh();
  await push.deliverPersonPush(personPush(1));
  check('b1 mode off: 1 message sent', sentMessages().length === 1, sentMessages());
  check('b2 mode off: ledger empty', ledger.size === 0);

  // ── c) outside window: delivered ──────────────────────────────────────
  fresh();
  optedIn = [1];
  windowsMode = 'outside';
  await push.deliverPersonPush(personPush(1));
  check('c1 outside window: 1 sent', sentMessages().length === 1, sentMessages());
  check('c2 outside window: ledger empty', ledger.size === 0);

  // ── d) batch of 3 with 1 held ─────────────────────────────────────────
  fresh();
  optedIn = [2];
  await push.deliverPersonPushBatch([personPush(1), personPush(2, 'chat'), personPush(3)]);
  const dSent = sentMessages();
  check('d1 batch: 2 sent', dSent.length === 2, dSent);
  check('d2 batch: held user 2 not sent', !dSent.some((m) => m.to === tok(2)), dSent);
  check('d3 batch: 1 and 3 sent', dSent.some((m) => m.to === tok(1)) && dSent.some((m) => m.to === tok(3)));
  check('d4 batch: held recorded for 2 only', ledger.size === 1 && ledger.get(2)?.counts.messages === 1, [...ledger]);

  fresh();
  optedIn = [1, 2, 3];
  await push.deliverPersonPushBatch([personPush(1), personPush(2), personPush(3)]);
  check('d5 batch all held: nothing sent', sentMessages().length === 0);
  check('d6 batch all held: 3 ledger rows', ledger.size === 3, [...ledger]);

  // ── e) sendPushToUser, bucket from data.type ──────────────────────────
  fresh();
  optedIn = [4];
  await push.sendPushToUser(tok(4), 'Match', 'reason', { type: 'beacon_match' }, 4);
  check('e1 sendPushToUser held: 0 sent', sentMessages().length === 0, sentMessages());
  check('e2 bucket beacon_matches', ledger.get(4)?.counts.beacon_matches === 1, [...ledger]);

  fresh();
  await push.sendPushToUser(tok(4), 'Match', 'reason', { type: 'beacon_match' }, 4);
  const e3 = sentMessages();
  check('e3 sendPushToUser not held: 1 sent with sound+title', e3.length === 1 && e3[0].title === 'Match' && e3[0].sound === 'default', e3);

  fresh();
  optedIn = [4];
  await push.sendPushToUser(tok(4), 'x', 'y', { type: 'org_invite' });
  check('e4 no userId -> cannot gate -> delivered', sentMessages().length === 1, sentMessages());

  fresh();
  optedIn = [4];
  await push.sendPushToUser(tok(4), 'While you were away', '3 messages', { type: 'shabbat_summary' }, 4, { bypassShabbatGate: true });
  check('e5 bypassShabbatGate delivers + not re-ledgered', sentMessages().length === 1 && ledger.size === 0, { sent: sentMessages(), ledger: [...ledger] });

  // ── f) provider/DB failure -> fail-open ───────────────────────────────
  fresh();
  optedIn = [1, 2];
  windowsMode = 'throw';
  await push.deliverPersonPush(personPush(1));
  await push.deliverPersonPushBatch([personPush(1), personPush(2)]);
  await push.sendPushToUser(tok(1), 't', 'b', { type: 'chat' }, 1);
  check('f1 provider throws: everything delivered (1+2+1)', sentMessages().length === 4, sentMessages().length);
  check('f2 provider throws: nothing ledgered', ledger.size === 0);

  fresh();
  optedIn = [1];
  loadThrows = true;
  await push.deliverPersonPush(personPush(1));
  check('f3 opt-in lookup throws: delivered', sentMessages().length === 1);
  const heldOnThrow = await gate.filterShabbatHeld([1]);
  check('f4 filterShabbatHeld never throws, returns empty', heldOnThrow.size === 0);

  fresh();
  optedIn = [1];
  gate.__setGateDepsForTest({
    upsertHold: async () => {
      throw new Error('ledger write failed');
    },
  });
  await push.deliverPersonPush(personPush(1));
  check('f5 ledger write fails -> push delivered (fail-open)', sentMessages().length === 1, sentMessages());
  gate.__setGateDepsForTest(null);
  // restore the fakes (setGateDeps(null) restored production defaults)
  reinstallFakes(gate);

  // ── g) SHABBAT_TEST_WINDOW_* override ─────────────────────────────────
  fresh();
  optedIn = [5, 6];
  windowsMode = 'empty';
  process.env.SHABBAT_TEST_WINDOW_USER_IDS = '5';
  const t0 = new Date();
  const forced = await gate.filterShabbatHeld([5, 6], t0);
  check('g1 listed user forced, other not', forced.has(5) && !forced.has(6), [...forced.keys()]);
  const w5 = forced.get(5)!;
  check('g2 default 15 minute window starting at first evaluation', Date.parse(w5.end) - Date.parse(w5.start) === 15 * 60_000 && Date.parse(w5.start) === t0.getTime(), w5);
  const later = await gate.filterShabbatHeld([5], new Date(t0.getTime() + 16 * 60_000));
  check('g3 forced window ends on its own', later.size === 0);
  const mid = await gate.filterShabbatHeld([5], new Date(t0.getTime() + 14 * 60_000));
  check('g4 still active inside window (window not restarted)', mid.has(5));
  await push.deliverPersonPush(personPush(5));
  await push.deliverPersonPush(personPush(6));
  check('g5 forced user held, other delivered via the push path', sentMessages().length === 1 && sentMessages()[0].to === tok(6), sentMessages());
  fresh();
  optedIn = [5];
  windowsMode = 'empty';
  process.env.SHABBAT_TEST_WINDOW_USER_IDS = ' 5 ,abc,,-3';
  process.env.SHABBAT_TEST_WINDOW_MINUTES = '30';
  const g6 = await gate.filterShabbatHeld([5], t0);
  check('g6 custom minutes + malformed ids ignored', g6.has(5) && Date.parse(g6.get(5)!.end) - t0.getTime() === 30 * 60_000, g6.get(5));
  fresh();
  optedIn = [5];
  windowsMode = 'empty';
  check('g7 env unset = no effect', (await gate.filterShabbatHeld([5])).size === 0);
  fresh();
  windowsMode = 'empty';
  process.env.SHABBAT_TEST_WINDOW_USER_IDS = '5';
  check('g8 forced window needs the mode ON', (await gate.filterShabbatHeld([5])).size === 0);
  const st = await gate.resolveUserWindow(5, { key: 'x', source: 'timezone', label: 'x', query: { geonameid: 1 } }, new Date(), { force: false });
  check('g9 resolveUserWindow force:false ignores override', st.active === null);

  // ── i) D-14 silent badge ──────────────────────────────────────────────
  fresh();
  optedIn = [7];
  tokenRows.set(7, [
    { token: 'ExponentPushToken[ios7]', tokenType: 'expo', platform: 'ios' },
    { token: 'ExponentPushToken[and7]', tokenType: 'expo', platform: 'android' },
  ]);
  await push.deliverPersonPush(personPush(7));
  const iSent = sentMessages();
  check('i1 exactly 1 badge-only message', iSent.length === 1, iSent);
  check('i2 to the iOS token, badge from getUnreadBadgeCount', iSent[0]?.to === 'ExponentPushToken[ios7]' && iSent[0]?.badge === 7, iSent[0]);
  check('i3 badge-only payload has no title/body/sound/data', JSON.stringify(Object.keys(iSent[0] ?? {}).sort()) === JSON.stringify(['badge', 'to']), Object.keys(iSent[0] ?? {}));
  check('i4 nothing sent to the Android token', !iSent.some((m) => m.to === 'ExponentPushToken[and7]'));
  check('i5 badge push not ledgered (ledger = the 1 held push)', ledger.get(7)?.counts.messages === 1 && Object.keys(ledger.get(7)!.counts).length === 1, ledger.get(7));
  check('i6 selectIosExpoTokens filters platform/tokenType', JSON.stringify(gate.selectIosExpoTokens([
    { token: 'ExponentPushToken[a]', tokenType: 'expo', platform: 'ios' },
    { token: 'fcm-token', tokenType: 'fcm', platform: 'ios' },
    { token: 'ExponentPushToken[b]', tokenType: 'expo', platform: 'android' },
  ])) === JSON.stringify(['ExponentPushToken[a]']));

  // ── j) coalescing ─────────────────────────────────────────────────────
  fresh();
  optedIn = [8];
  tokenRows.set(8, [{ token: 'ExponentPushToken[ios8]', tokenType: 'expo', platform: 'ios' }]);
  await push.deliverPersonPush(personPush(8));
  await push.deliverPersonPush(personPush(8));
  await push.sendPushToUser(tok(8), 't', 'b', { type: 'new_dm' }, 8);
  check('j1 3 held pushes within 60s -> 1 badge-only message', sentMessages().length === 1, sentMessages());
  check('j2 all 3 pushes still ledgered', ledger.get(8)?.counts.messages === 3, ledger.get(8));
  await gate.sendHeldBadgeUpdates([8], Date.now() + 61_000);
  check('j3 after 60s a new badge push is allowed', sentMessages().length === 2, sentMessages().length);

  fresh();
  optedIn = [9];
  await push.deliverPersonPush(personPush(9));
  check('j4 held user with no device_tokens: no badge push, still held', sentMessages().length === 0 && ledger.get(9)?.counts.messages === 1);

  // ── k) ledger upsert SQL shape (production default dep, stubbed pool) ──
  fresh();
  gate.__setGateDepsForTest(null);
  await gate.recordHeldPushes([
    { userId: 11, windowEnd: '2027-10-03T19:16:00-04:00', dataType: 'chat' },
    { userId: 11, windowEnd: '2027-10-03T19:16:00-04:00', dataType: 'beacon_match' },
    { userId: 11, windowEnd: '2027-10-03T19:16:00-04:00', dataType: 'chat' },
  ]);
  const up = poolQueries.find((q) => /insert into "shabbat_holds"/i.test(q.text));
  check('k1 single upsert statement for the user', poolQueries.length === 1 && !!up, poolQueries.map((q) => q.text));
  const upText = up?.text ?? '';
  check('k2 ON CONFLICT (user_id) DO UPDATE', /on conflict \("user_id"\) do update/i.test(upText), upText);
  check('k3 atomic jsonb merge + GREATEST window end', /jsonb_object_agg/.test(upText) && /greatest\(/i.test(upText), upText);
  const upCounts = JSON.parse(String(up?.values?.[2] ?? '{}'));
  check('k4 counts param aggregated per bucket, window end in UTC', upCounts.messages === 2 && upCounts.beacon_matches === 1 && up?.values?.[1] === '2027-10-03T23:16:00.000Z', up?.values);
  console.log('INFO upsert sql:', upText.replace(/\s+/g, ' '));
  reinstallFakes(gate);

  // ── l) summary text ───────────────────────────────────────────────────
  const T = summary.buildSummaryText;
  check('l1 empty -> null', T({}) === null && T({ messages: 0 }) === null);
  check('l2 singular', T({ messages: 1 })?.body === '1 message');
  check('l3 plural messages', T({ messages: 12 })?.body === '12 messages');
  check('l4 full ordered body', T({ news: 3, beacon_matches: 2, mentions: 1, messages: 12 })?.body === '12 messages, 1 mention, 2 beacon matches, 3 news alerts', T({ news: 3, beacon_matches: 2, mentions: 1, messages: 12 }));
  check('l5 singular beacon match', T({ beacon_matches: 1 })?.body === '1 beacon match');
  check('l6 other folded', T({ messages: 2, other: 1 })?.body === '2 messages, 1 other update' && T({ other: 4 })?.body === '4 other updates');
  check('l7 title generic', T({ messages: 1 })?.title === 'While you were away');
  check('l8 hostile counts ignored', T({ messages: -4, news: NaN as any, mentions: 'x' as any }) === null);

  // ── m) claim = single DELETE ... RETURNING with a 10-minute cutoff ────
  fresh();
  poolResponder = () => [[21, { messages: 2 }], [22, { news: 1, other: 1 }]];
  const nowC = new Date('2027-10-03T23:30:00.000Z');
  const claimed = await summary.claimDueHolds(nowC);
  check('m1 one statement only', poolQueries.length === 1, poolQueries.map((q) => q.text));
  const cq = poolQueries[0]?.text ?? '';
  check('m2 DELETE ... WHERE window_end_at <= ... RETURNING', /^delete from "shabbat_holds"/i.test(cq) && /"window_end_at" <= \$1/.test(cq) && /returning/i.test(cq), cq);
  check('m3 cutoff = now - 10 minutes', JSON.stringify(poolQueries[0]?.values) === JSON.stringify(['2027-10-03T23:20:00.000Z']), poolQueries[0]?.values);
  check('m4 rows mapped', claimed.length === 2 && claimed[0].userId === 21 && claimed[0].counts.messages === 2, claimed);

  // ── n) summary job: one summary push per claimed user, gate bypassed ───
  fresh();
  optedIn = [21, 22];
  const job = await import('../src/jobs/shabbatSummary');
  poolResponder = (q) => {
    if (/^delete from "shabbat_holds"/i.test(q.text)) return [[21, { messages: 12, mentions: 2, beacon_matches: 2 }], [22, { other: 0 }]];
    if (/from "user_profiles"/i.test(q.text)) return [[q.values[0] === 21 ? tok(21) : tok(22)]];
    return [];
  };
  const run = await job.runShabbatSummary(new Date());
  const nSent = sentMessages();
  check('n1 claimed 2, summary sent to 1 (all-zero row skipped)', run.claimed === 2 && run.sent === 1 && run.failed === 0, run);
  check('n2 exactly one summary push', nSent.length === 1 && nSent[0].to === tok(21), nSent);
  check('n3 summary text + type + badge key', nSent[0]?.title === 'While you were away' && nSent[0]?.body === '12 messages, 2 mentions, 2 beacon matches' && nSent[0]?.data?.type === 'shabbat_summary' && 'badge' in nSent[0], nSent[0]);
  check('n4 summary bypasses gate: not re-ledgered even though user is opted in + in window', ledger.size === 0, [...ledger]);
  const nonePoolEmpty = await (async () => {
    reset();
    poolResponder = () => [];
    return job.runShabbatSummary(new Date());
  })();
  check('n5 no hold rows -> no summary', nonePoolEmpty.claimed === 0 && sentMessages().length === 0);

  // ── n6+) summary also lands as ONE system bell row (+ socket emit); independent of the push ──
  const { setIO } = await import('../src/lib/socketRegistry');
  const emits: { room: string; event: string; payload: any }[] = [];
  setIO({ to: (room: string) => ({ emit: (event: string, payload: unknown) => { emits.push({ room, event, payload }); } }) } as any);
  const notifInserts = (): PoolQuery[] => poolQueries.filter((q) => /^insert into "notifications"/i.test(q.text));
  const summaryResponder = (failInsert: boolean) => (q: PoolQuery): unknown[][] => {
    if (/^delete from "shabbat_holds"/i.test(q.text)) return [[21, { messages: 12, mentions: 2, beacon_matches: 2 }], [22, { other: 0 }]];
    if (/^insert into "notifications"/i.test(q.text)) {
      if (failInsert) throw new Error('insert boom');
      return [[777]];
    }
    if (/from "user_profiles"/i.test(q.text)) return [[tok(21)]];
    return [];
  };

  fresh();
  optedIn = [21, 22];
  poolResponder = summaryResponder(false);
  const r6 = await job.runShabbatSummary(new Date());
  const ins6 = notifInserts();
  check('n6 claimed row -> exactly one notifications insert (zero-count user 22 gets none)', ins6.length === 1 && r6.notified === 1, ins6.map((q) => q.values));
  check('n7 insert is type system, userId 21, summary title+body, data {source:system,kind:shabbat_summary}', ins6[0]?.values?.includes(21) && ins6[0]?.values?.includes('system') && ins6[0]?.values?.includes('While you were away') && ins6[0]?.values?.includes('12 messages, 2 mentions, 2 beacon matches') && ins6[0]?.values?.some((v) => typeof v === 'string' && v.includes('"kind":"shabbat_summary"') && v.includes('"source":"system"')), ins6[0]?.values);
  check('n8 still exactly one push, data.type shabbat_summary', sentMessages().length === 1 && sentMessages()[0].data?.type === 'shabbat_summary' && sentMessages()[0].body === '12 messages, 2 mentions, 2 beacon matches', sentMessages());
  check('n9 row inserted BEFORE the push (badge counts it)', poolQueries.findIndex((q) => /^insert into "notifications"/i.test(q.text)) < poolQueries.findIndex((q) => /from "notifications"/i.test(q.text) && /filter/i.test(q.text)), poolQueries.map((q) => q.text.slice(0, 40)));
  check('n10 notification:new emitted once to user:21 with id + system type', emits.length === 1 && emits[0].room === 'user:21' && emits[0].event === 'notification:new' && emits[0].payload.id === 777 && emits[0].payload.type === 'system' && emits[0].payload.isRead === false && emits[0].payload.body === '12 messages, 2 mentions, 2 beacon matches', emits);
  check('n11 run result: 1 sent, 0 failed', r6.sent === 1 && r6.failed === 0, r6);

  // zero-count only -> neither a row nor a push
  fresh();
  emits.length = 0;
  poolResponder = (q) => (/^delete from "shabbat_holds"/i.test(q.text) ? [[22, { other: 0, messages: 0 }]] : []);
  const r7 = await job.runShabbatSummary(new Date());
  check('n12 zero-count hold -> no notifications insert, no push, no emit', notifInserts().length === 0 && sentMessages().length === 0 && emits.length === 0 && r7.claimed === 1 && r7.notified === 0 && r7.sent === 0, { r7, q: poolQueries.length });

  // insert failure -> push still sent, no emit, not counted as failed
  fresh();
  emits.length = 0;
  optedIn = [21, 22];
  poolResponder = summaryResponder(true);
  const r8 = await job.runShabbatSummary(new Date());
  check('n13 insert failure -> push still sent', sentMessages().length === 1 && sentMessages()[0].to === tok(21) && sentMessages()[0].data?.type === 'shabbat_summary', sentMessages());
  check('n14 insert failure -> no emit, notified 0, sent 1, failed 0', emits.length === 0 && r8.notified === 0 && r8.sent === 1 && r8.failed === 0, { r8, emits });

  // push failure -> row already stored and not rolled back (no delete/rollback statement)
  fresh();
  emits.length = 0;
  optedIn = [21, 22];
  poolResponder = summaryResponder(false);
  const realFetch = (globalThis as any).fetch;
  (globalThis as any).fetch = async () => { throw new Error('expo down'); };
  const r9 = await job.runShabbatSummary(new Date());
  (globalThis as any).fetch = realFetch;
  check('n15 push failure does not undo the row: insert kept, emit kept, no delete/rollback', notifInserts().length === 1 && emits.length === 1 && !poolQueries.some((q) => /^delete from "notifications"/i.test(q.text) || /rollback/i.test(q.text)), { r9, q: poolQueries.map((q) => q.text.slice(0, 40)) });
  setIO(null as any);

  // ── o) news dispatcher is gated ───────────────────────────────────────
  fresh();
  optedIn = [31];
  const newsTz = pickDaytimeZone();
  poolResponder = (q) => {
    if (/from "news_articles"/i.test(q.text)) return [[501, 'Headline A', null, new Date(), 'Outlet X']];
    if (/from "user_profiles"/i.test(q.text) && /news_push_enabled/.test(q.text)) {
      return [[31, tok(31), newsTz], [32, tok(32), newsTz]];
    }
    if (/count\(\*\)::int/i.test(q.text)) return [[0]];
    if (/max\("sent_at"\)/i.test(q.text)) return [[null]];
    return [];
  };
  const { dispatchBreakingPushes } = await import('../src/services/news/pushDispatcher');
  const logger = (await import('../src/lib/logger')).default;
  const stats = await dispatchBreakingPushes(logger.child({ module: 'verify' }));
  const oSent = sentMessages();
  check('o1 held news user gets nothing, other user gets the breaking push', oSent.length === 1 && oSent[0].to === tok(32) && oSent[0].title === 'Breaking', oSent);
  check('o2 held news ledgered as news', ledger.get(31)?.counts.news === 1, [...ledger]);
  check('o3 stats.shabbatHeld counts the held pair', stats.shabbatHeld === 1 && stats.sent === 1, stats);
  check('o4 held user burned no quota/history (no insert for user 31)', !poolQueries.some((q) => /insert into "news_push_history"/i.test(q.text) && q.values.includes(31)), poolQueries.filter((q) => /news_push_history/i.test(q.text)).map((q) => q.values));

  // ── p) flag ON path is gated too (held -> returns before any routing) ──
  fresh();
  optedIn = [41];
  process.env.ANDROID_FCM_ENABLED = 'true';
  await push.deliverPersonPush(personPush(41));
  await push.deliverPersonPushBatch([personPush(41)]);
  await push.sendPushToUser(tok(41), 't', 'b', { type: 'beacon_match' }, 41);
  check('p1 ANDROID_FCM_ENABLED=true: held user gets nothing, no device_tokens DB read', sentMessages().length === 0 && poolQueries.length === 0 && ledger.get(41)?.counts.messages === 2 && ledger.get(41)?.counts.beacon_matches === 1, { sent: sentMessages(), q: poolQueries.length, ledger: [...ledger] });
  delete process.env.ANDROID_FCM_ENABLED;

  // ── h) bypass grep guard ──────────────────────────────────────────────
  guardChecks();

  check('z no stray fetch, no socket opened (no DB / Redis / network)', strayFetch === 0 && socketAttempts === 0, { strayFetch, socketAttempts });
  console.log(failedIds.length === 0 ? `SHABBAT_GATE_OK ${passCount}/${total}` : `SHABBAT_GATE_FAIL ${passCount}/${total}`);
  process.exit(failedIds.length === 0 ? 0 : 1);
}

function reinstallFakes(gate: typeof import('../src/services/shabbat/gate')): void {
  gate.__setGateDepsForTest({
    loadOptedIn: async (ids) => {
      if (loadThrows) throw new Error('db down');
      return ids
        .filter((id) => optedIn.includes(id))
        .map((userId) => ({ userId, candleGeonameid: 5128581, candleLat: null, candleLon: null, candleLabel: 'New York', timezone: 'America/New_York' }));
    },
    getWindows: async (_loc, now) => {
      if (windowsMode === 'throw') throw new Error('hebcal exploded');
      if (windowsMode === 'empty') return [];
      if (windowsMode === 'outside') {
        return [{ start: new Date(now.getTime() + 2 * 86400_000).toISOString(), end: new Date(now.getTime() + 3 * 86400_000).toISOString() }];
      }
      return [activeWindowAround(now)];
    },
    upsertHold: async ({ userId, windowEnd, counts }) => {
      const cur = ledger.get(userId) ?? { windowEnd: 0, counts: {} };
      for (const [k, v] of Object.entries(counts)) cur.counts[k] = (cur.counts[k] ?? 0) + v;
      cur.windowEnd = Math.max(cur.windowEnd, windowEnd.getTime());
      ledger.set(userId, cur);
    },
    getDeviceTokens: async (ids) => {
      const m = new Map<number, { token: string; tokenType: 'expo' | 'fcm'; platform: string }[]>();
      for (const id of ids) if (tokenRows.has(id)) m.set(id, tokenRows.get(id)!);
      return m;
    },
    getBadge: async () => 7,
  });
}

/** An IANA zone whose local hour is 10-18 right now, so the news quiet-hours gate (22-07) never interferes. */
function pickDaytimeZone(): string {
  for (let off = -12; off <= 12; off++) {
    const zone = off === 0 ? 'Etc/GMT' : `Etc/GMT${off > 0 ? '+' : '-'}${Math.abs(off)}`;
    try {
      const hour = parseInt(
        new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', hourCycle: 'h23' })
          .formatToParts(new Date())
          .find((p) => p.type === 'hour')!.value,
        10,
      );
      if (hour >= 10 && hour <= 18) return zone;
    } catch {
      /* skip */
    }
  }
  return 'Etc/GMT';
}

// ── Bypass grep guard ────────────────────────────────────────────────────
function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

/** Number of top-level arguments in the call whose '(' is at index `open`. */
function countArgs(src: string, open: number): number {
  let depth = 0;
  let args = 0;
  let sawToken = false;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === "'" || c === '"' || c === '`') {
      const q = c;
      i++;
      while (i < src.length && src[i] !== q) {
        if (src[i] === '\\') i++;
        i++;
      }
      sawToken = true;
      continue;
    }
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      i = src.indexOf('*/', i + 2) + 1;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') {
      depth++;
      if (depth > 1) sawToken = true;
      continue;
    }
    if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (depth === 0) return sawToken ? args + 1 : 0;
      continue;
    }
    if (c === ',' && depth === 1) {
      args++;
      continue;
    }
    if (!/\s/.test(c)) sawToken = true;
  }
  return -1;
}

function guardChecks(): void {
  const srcDir = path.join(__dirname, '..', 'src');
  const files = walk(srcDir);
  const rel = (f: string): string => path.relative(srcDir, f).split(path.sep).join('/');

  // 1) Only services/pushNotifications.ts (the chokepoint) and the gated news dispatcher may call sendPushNotifications(.
  const raw = files.filter((f) => /sendPushNotifications\(/.test(fs.readFileSync(f, 'utf8'))).map(rel);
  const offenders = raw.filter((f) => f !== 'services/pushNotifications.ts' && f !== 'services/news/pushDispatcher.ts');
  check('h1 sendPushNotifications( callers limited to the allowlist', offenders.length === 0, offenders);
  check('h2 news dispatcher (the allowlisted direct caller) uses the gate', /filterShabbatHeld\(/.test(fs.readFileSync(path.join(srcDir, 'services/news/pushDispatcher.ts'), 'utf8')));

  // 2) Every sendPushToUser( call passes userId (>= 5 args) so the gate can apply.
  const bad: string[] = [];
  let calls = 0;
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    const re = /\bsendPushToUser\(/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
      const lineStart = src.lastIndexOf('\n', m.index) + 1;
      const prefix = src.slice(lineStart, m.index);
      if (/^\s*(\/\/|\*|\/\*)/.test(prefix)) continue; // comment
      if (/function\s+$/.test(prefix)) continue; // the definition
      calls++;
      const n = countArgs(src, m.index + m[0].length - 1);
      if (n < 5) bad.push(`${rel(f)}:${src.slice(0, m.index).split('\n').length} args=${n}`);
    }
  }
  check('h3 found the known sendPushToUser call sites', calls >= 4, calls);
  check('h4 every sendPushToUser( call passes userId (>=5 args)', bad.length === 0, bad);

  // 3) The three chokepoint functions each consult the gate.
  const pn = fs.readFileSync(path.join(srcDir, 'services/pushNotifications.ts'), 'utf8');
  check('h5 pushNotifications.ts gates all three entry points', (pn.match(/filterShabbatHeld\(/g) ?? []).length >= 3);
  check('h6 arg counter self-check', countArgs('f(a, {b: [1,2], c: "x,y"}, `t,${1}`)', 1) === 3 && countArgs('f()', 1) === 0);
}

main().catch((err) => {
  console.error('verify script crashed:', err);
  process.exit(2);
});
