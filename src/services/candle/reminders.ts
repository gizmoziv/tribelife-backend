/**
 * Candle-lighting reminder engine (Phase 47, CANDLE-01..06).
 *
 * Once a minute (jobs/candleReminder.ts) every eligible user whose next weekday candle
 * lighting is `lead` minutes away gets ONE push, exactly once across restarts and instances.
 *
 * - Lightings come from the Phase 45 cached Hebcal window provider (same params as the candle
 *   card). A window's start IS the lighting; lightings inside an ongoing Shabbat / Yom Tov are
 *   never a window start, and a reminder whose send time lands inside a window is dropped.
 * - Exactly-once: one atomic INSERT ... ON CONFLICT DO NOTHING RETURNING claims
 *   (user_id, candle_date, test_key) BEFORE any send. Only the instance whose insert returned
 *   the row sends. That is a single autocommit statement, so it is safe on the PgBouncer
 *   transaction pool; no session-level locks and no session settings are used. A failed claim
 *   sends nothing; a failed send is never retried (a missed reminder beats a duplicate).
 * - Push only (D-08): the normal sendPushToUser path, no notifications row, no socket event.
 *
 * Every DB / network dependency sits behind CandleDeps so scripts/verify-candle-reminder.ts can
 * prove the behaviour with zero database, Redis or Expo access.
 */
import { and, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { db } from '../../db';
import { candleReminderLog, notificationPreferences, userProfiles, users } from '../../db/schema';
import logger from '../../lib/logger';
import { sendPushToUser } from '../pushNotifications';
import { resolveShabbatLocation, type ShabbatLocation } from '../shabbat/location';
import { getShabbatWindows } from '../shabbat/windowProvider';
import { activeWindow, type ShabbatWindow } from '../shabbat/windows';
import { formatIsoToWallClock } from '../tribe/todayWire';
import { normalizeCandleLead, type CandleLead } from './prefs';

const log = logger.child({ module: 'candle-reminder' });

// ── Types ────────────────────────────────────────────────────────────────

/** A tick may be late (restart, slow Hebcal); a reminder older than this is stale and dropped. */
export const CANDLE_GRACE_MS = 15 * 60_000;

const FETCH_CONCURRENCY = 5;
const SEND_CONCURRENCY = 10;
const CLAIM_CHUNK = 500;

export interface CandleCandidate {
  userId: number;
  expoPushToken: string | null;
  candleGeonameid: number | null;
  candleLat: number | null;
  candleLon: number | null;
  candleLabel: string | null;
  timezone: string | null;
  /** null when the user has no notification_preferences row (default lead applies). */
  leadMinutes: number | null;
}

export interface CandleClaimRow {
  userId: number;
  candleDate: string;
  /** '' for a real lighting. */
  testKey: string;
  candleAt: Date;
  leadMinutes: CandleLead;
}

export interface CandleDeps {
  loadCandidates(onlyUserIds?: number[]): Promise<CandleCandidate[]>;
  getWindows(loc: ShabbatLocation, now: Date): Promise<ShabbatWindow[]>;
  /** Returns `${userId}|${testKey}` for the rows THIS call inserted. */
  claim(rows: CandleClaimRow[]): Promise<Set<string>>;
  send(
    token: string | null,
    title: string,
    body: string,
    data: Record<string, unknown>,
    userId: number,
  ): Promise<void>;
}

// ── Default (production) dependencies ────────────────────────────────────

const defaultDeps: CandleDeps = {
  async loadCandidates(onlyUserIds) {
    if (onlyUserIds && onlyUserIds.length === 0) return [];
    const conditions = [
      or(
        isNotNull(userProfiles.candleGeonameid),
        and(isNotNull(userProfiles.candleLat), isNotNull(userProfiles.candleLon)),
      ),
      // NULL (no explicit choice, or no prefs row at all) follows the default: ON.
      sql`COALESCE(${notificationPreferences.candleReminderEnabled}, true) = true`,
      isNull(users.bannedAt),
      or(isNull(userProfiles.accessStatus), eq(userProfiles.accessStatus, 'approved')),
    ];
    if (onlyUserIds) conditions.push(inArray(userProfiles.userId, onlyUserIds));

    return db
      .select({
        userId: userProfiles.userId,
        expoPushToken: userProfiles.expoPushToken,
        candleGeonameid: userProfiles.candleGeonameid,
        candleLat: userProfiles.candleLat,
        candleLon: userProfiles.candleLon,
        candleLabel: userProfiles.candleLabel,
        timezone: userProfiles.timezone,
        leadMinutes: notificationPreferences.candleReminderLeadMinutes,
      })
      .from(userProfiles)
      .innerJoin(users, eq(users.id, userProfiles.userId))
      .leftJoin(notificationPreferences, eq(notificationPreferences.userId, userProfiles.userId))
      .where(and(...conditions));
  },

  getWindows: getShabbatWindows,

  async claim(rows) {
    const won = new Set<string>();
    for (let i = 0; i < rows.length; i += CLAIM_CHUNK) {
      const chunk = rows.slice(i, i + CLAIM_CHUNK);
      const inserted = await db
        .insert(candleReminderLog)
        .values(chunk)
        .onConflictDoNothing({
          target: [candleReminderLog.userId, candleReminderLog.candleDate, candleReminderLog.testKey],
        })
        .returning({ userId: candleReminderLog.userId, testKey: candleReminderLog.testKey });
      for (const r of inserted) won.add(`${r.userId}|${r.testKey ?? ''}`);
    }
    return won;
  },

  async send(token, title, body, data, userId) {
    await sendPushToUser(token, title, body, data, userId);
  },
};

let deps: CandleDeps = defaultDeps;

/** Test hook: override any subset of the dependencies (pass null to restore the defaults). */
export function __setCandleDepsForTest(d: Partial<CandleDeps> | null): void {
  deps = d ? { ...defaultDeps, ...d } : defaultDeps;
}

// ── Due-time logic ───────────────────────────────────────────────────────

/**
 * Windows whose candle lighting (window start) is due a reminder right now: with
 * remindAt = start - lead, remindAt <= now < remindAt + grace, now < start, and remindAt is
 * not inside any window (no pushes during Shabbat / Yom Tov; in-holiday lightings are not
 * window starts at all because the builder merges back-to-back days).
 */
export function dueReminders(windows: ShabbatWindow[], lead: CandleLead, nowMs: number): ShabbatWindow[] {
  const out: ShabbatWindow[] = [];
  for (const w of windows) {
    const startMs = Date.parse(w.start);
    if (!Number.isFinite(startMs) || nowMs >= startMs) continue;
    const remindAt = startMs - lead * 60_000;
    if (remindAt > nowMs || nowMs - remindAt >= CANDLE_GRACE_MS) continue;
    if (activeWindow(windows, new Date(remindAt)) !== null) continue;
    out.push(w);
  }
  return out;
}

// ── Copy ─────────────────────────────────────────────────────────────────

const LEAD_LABEL: Record<CandleLead, string> = { 30: '30 minutes', 60: '1 hour', 120: '2 hours' };

/**
 * The place to name in the push: the first comma segment of the saved candle label
 * ('Tel Aviv, Israel' -> 'Tel Aviv') unless it is empty or 'Current location', else the
 * window's Hebcal city, else null (the " in {place}" part is then omitted, never guessed).
 */
export function placeName(candleLabel: string | null, windowPlace: string | undefined): string | null {
  const label = (candleLabel ?? '').trim();
  if (label && label.toLowerCase() !== 'current location') {
    const first = label.split(',')[0].trim();
    if (first) return first;
  }
  const place = (windowPlace ?? '').trim();
  return place || null;
}

export function buildReminderCopy(input: {
  lead: CandleLead;
  window: ShabbatWindow;
  place: string | null;
}): { title: string; body: string } {
  const { lead, window: w, place } = input;
  const title = `\u{1F56F}\u{FE0F} Candle lighting in ${LEAD_LABEL[lead]}`;
  const time = formatIsoToWallClock(w.start);
  const where = place ? ` in ${place}` : '';
  let body: string;
  if (w.kind === 'yomtov' && w.holiday === 'Yom Kippur') {
    body = `Yom Kippur candles at ${time}${where}. G'mar Chatima Tova and an easy fast!`;
  } else if (w.kind === 'yomtov' && w.holiday) {
    body = `${w.holiday} candles at ${time}${where}. Chag Sameach!`;
  } else {
    body = `Shabbat candles at ${time}${where}. Shabbat Shalom!`;
  }
  return { title, body };
}

// ── D-13 test switch ─────────────────────────────────────────────────────
//
// For a listed user (otherwise eligible: location saved, reminder ON) each process fakes ONE
// Shabbat candle lighting at the first 5-minute boundary at least lead + 3 minutes after it
// first evaluates the user, so the reminder arrives 3-8 minutes later on any day. The fake
// lighting never joins the real window list (it cannot suppress a real reminder) and its claim
// uses test_key 'test:HH:MM', so it can never consume a real lighting's claim.

export const CANDLE_TEST_SLOT_MS = 5 * 60_000;

const testLightings = new Map<number, number>();

/** Memoised per process per user: the first call fixes the fake lighting instant. */
export function testLightingMs(userId: number, lead: CandleLead, nowMs: number): number {
  const existing = testLightings.get(userId);
  if (existing !== undefined) return existing;
  const at = Math.ceil((nowMs + (lead + 3) * 60_000) / CANDLE_TEST_SLOT_MS) * CANDLE_TEST_SLOT_MS;
  testLightings.set(userId, at);
  return at;
}

/** Test hook: forget every memoised fake lighting (a "restart" or a second pod). */
export function __resetCandleTestStateForTest(): void {
  testLightings.clear();
}

/** 'YYYY-MM-DDTHH:MM:00+hh:mm' wall time of `ms` in `tzid`; null for an invalid zone. */
export function localIsoMinute(ms: number, tzid: string): string | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tzid,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'longOffset',
    }).formatToParts(new Date(ms));
    const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
    const m = /^GMT(?:([+\-\u2212])(\d{1,2})(?::?(\d{2}))?)?$/.exec(get('timeZoneName'));
    if (!m) return null;
    const offset = m[1] ? `${m[1] === '+' ? '+' : '-'}${m[2].padStart(2, '0')}:${m[3] ?? '00'}` : '+00:00';
    const hh = get('hour') === '24' ? '00' : get('hour');
    const date = `${get('year')}-${get('month')}-${get('day')}`;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}$/.test(hh) || !/^\d{2}$/.test(get('minute'))) return null;
    return `${date}T${hh}:${get('minute')}:00${offset}`;
  } catch {
    return null;
  }
}

function buildTestReminder(
  row: CandleCandidate,
  g: LocationGroup,
  lead: CandleLead,
  now: Date,
): PendingReminder | null {
  const real = g.windows ?? [];
  const tzid = real.find((w) => w.tzid)?.tzid ?? ('tzid' in g.loc.query ? g.loc.query.tzid : null) ?? row.timezone;
  if (!tzid) {
    log.warn({ userId: row.userId, event: 'candle_reminder_test_no_tz' }, 'test lighting skipped: no timezone');
    return null;
  }
  const at = testLightingMs(row.userId, lead, now.getTime());
  const fakeIso = localIsoMinute(at, tzid);
  if (!fakeIso) {
    log.warn({ userId: row.userId, event: 'candle_reminder_test_bad_tz' }, 'test lighting skipped: unusable timezone');
    return null;
  }
  const fake: ShabbatWindow = {
    start: fakeIso,
    end: fakeIso,
    kind: 'shabbat',
    place: real.find((w) => w.place)?.place,
    tzid,
  };
  if (dueReminders([fake], lead, now.getTime()).length === 0) return null;
  // No test pushes while a real Shabbat / Yom Tov is in progress at the send time.
  if (activeWindow(real, new Date(at - lead * 60_000)) !== null) return null;
  const copy = buildReminderCopy({ lead, window: fake, place: placeName(row.candleLabel, fake.place) });
  return {
    claim: {
      userId: row.userId,
      candleDate: fakeIso.slice(0, 10),
      testKey: `test:${fakeIso.slice(11, 16)}`,
      candleAt: new Date(at),
      leadMinutes: lead,
    },
    token: row.expoPushToken,
    title: copy.title,
    body: copy.body,
    candleAtIso: fakeIso,
    isTest: true,
  };
}

// ── Run ──────────────────────────────────────────────────────────────────

export interface CandleRunResult {
  candidates: number;
  locations: number;
  skippedNoLocation: number;
  due: number;
  claimed: number;
  sent: number;
  failed: number;
  /** Of `sent`, how many were D-13 test reminders. */
  test: number;
}

interface PendingReminder {
  claim: CandleClaimRow;
  token: string | null;
  title: string;
  body: string;
  candleAtIso: string;
  isTest: boolean;
}

interface LocationGroup {
  loc: ShabbatLocation;
  rows: CandleCandidate[];
  windows: ShabbatWindow[] | null;
}

/**
 * One tick. Never throws: any failure is logged and reported through the counts.
 * Order matters: windows -> due -> CLAIM -> send only what this instance claimed.
 */
export async function runCandleReminders(
  now: Date = new Date(),
  opts: { onlyUserIds?: number[]; testUserIds?: number[] } = {},
): Promise<CandleRunResult> {
  const result: CandleRunResult = {
    candidates: 0,
    locations: 0,
    skippedNoLocation: 0,
    due: 0,
    claimed: 0,
    sent: 0,
    failed: 0,
    test: 0,
  };
  const testIds = new Set(opts.testUserIds ?? []);

  try {
    const candidates = await deps.loadCandidates(opts.onlyUserIds);
    result.candidates = candidates.length;

    // Group by resolved location so the provider is asked once per place.
    const groups = new Map<string, LocationGroup>();
    for (const row of candidates) {
      const loc = resolveShabbatLocation(row);
      if (loc.source === 'timezone') {
        // Only an explicitly saved candle location counts (D-01); the timezone fallback does not.
        result.skippedNoLocation++;
        continue;
      }
      const g = groups.get(loc.key);
      if (g) g.rows.push(row);
      else groups.set(loc.key, { loc, rows: [row], windows: null });
    }
    result.locations = groups.size;

    const list = [...groups.values()];
    for (let i = 0; i < list.length; i += FETCH_CONCURRENCY) {
      await Promise.all(
        list.slice(i, i + FETCH_CONCURRENCY).map(async (g) => {
          try {
            g.windows = await deps.getWindows(g.loc, now);
          } catch (err) {
            g.windows = null;
            log.warn({ err, source: g.loc.source, event: 'candle_reminder_windows_failed' }, 'window fetch failed for a location group');
          }
        }),
      );
    }

    const pending: PendingReminder[] = [];
    const seen = new Set<string>();
    for (const g of list) {
      for (const row of g.rows) {
        const lead = normalizeCandleLead(row.leadMinutes);
        for (const w of dueReminders(g.windows ?? [], lead, now.getTime())) {
          const candleDate = w.start.slice(0, 10);
          const key = `${row.userId}|${candleDate}|`;
          if (seen.has(key)) continue;
          seen.add(key);
          const copy = buildReminderCopy({ lead, window: w, place: placeName(row.candleLabel, w.place) });
          pending.push({
            claim: { userId: row.userId, candleDate, testKey: '', candleAt: new Date(w.start), leadMinutes: lead },
            token: row.expoPushToken,
            title: copy.title,
            body: copy.body,
            candleAtIso: w.start,
            isTest: false,
          });
        }

        // ── D-13 test switch: one faked Shabbat lighting for listed users ──
        if (testIds.has(row.userId)) {
          const t = buildTestReminder(row, g, lead, now);
          if (t) pending.push(t);
        }
      }
    }
    result.due = pending.length;
    if (pending.length === 0) return result;

    let won: Set<string>;
    try {
      won = await deps.claim(pending.map((p) => p.claim));
    } catch (err) {
      log.error({ err, due: pending.length, event: 'candle_reminder_claim_failed' }, 'claim failed; sending nothing this tick');
      return result;
    }

    const toSend = pending.filter((p) => won.has(`${p.claim.userId}|${p.claim.testKey}`));
    result.claimed = toSend.length;

    for (let i = 0; i < toSend.length; i += SEND_CONCURRENCY) {
      const settled = await Promise.allSettled(
        toSend.slice(i, i + SEND_CONCURRENCY).map((p) =>
          deps.send(p.token, p.title, p.body, { type: 'candle_reminder', candleAt: p.candleAtIso }, p.claim.userId),
        ),
      );
      settled.forEach((s, idx) => {
        if (s.status === 'fulfilled') {
          result.sent++;
          if (toSend[i + idx].isTest) result.test++;
          return;
        }
        result.failed++;
        log.warn(
          { err: s.reason, userId: toSend[i + idx].claim.userId, event: 'candle_reminder_send_failed' },
          'reminder push failed (not retried)',
        );
      });
    }

    log.info({ event: 'candle_reminder_run', ...result }, 'candle reminder run complete');
  } catch (err) {
    log.error({ err, event: 'candle_reminder_run_failed' }, 'candle reminder run failed');
  }
  return result;
}
