/**
 * Shabbat / Yom Tov push gate (Phase 45, SHAB-02/03, D-01/D-02/D-14).
 *
 * A pure filter that sits in FRONT of the existing push send code. For the users it is
 * handed it answers "is this user opted in AND inside their Shabbat/Yom Tov window right
 * now?". Held pushes are counted in the shabbat_holds ledger (one row per user, bucketed by
 * push type) and never sent; the summary job (shabbat/summary.ts) sends ONE push after
 * Havdalah. Notification rows, socket emits, the bell and unread counts are untouched (D-03).
 *
 * Fail-open everywhere: any throw while deciding means the push is delivered exactly as it
 * would have been without this phase (a missed pause beats swallowed notifications).
 *
 * D-14 silent badge: when a push is held the gate also sends ONE badge-only Expo push to the
 * user's iOS tokens (no title/body/sound), coalesced to at most one per user per 60 s. These
 * bypass the gate, are never ledgered and never create a summary on their own.
 *
 * Every DB/network dependency sits behind GateDeps so scripts/verify-shabbat-gate.ts can
 * prove the behaviour with zero database/Redis/Expo access.
 */
import { eq, inArray, and, sql } from 'drizzle-orm';
import { db } from '../../db';
import { notificationPreferences, userProfiles, shabbatHolds } from '../../db/schema';
import { redisGet, redisSet } from '../../lib/redisCache';
import logger from '../../lib/logger';
import { resolveShabbatLocation, type ShabbatLocation } from './location';
import { getShabbatWindows } from './windowProvider';
import { activeWindow, nextWindow, type ShabbatWindow } from './windows';

const log = logger.child({ module: 'shabbat' });

// ── Types ────────────────────────────────────────────────────────────────

export type HeldBucket = 'messages' | 'mentions' | 'beacon_matches' | 'news' | 'other';

export interface OptedInRow {
  userId: number;
  candleGeonameid: number | null;
  candleLat: number | null;
  candleLon: number | null;
  candleLabel: string | null;
  timezone: string | null;
}

/** Narrow badge-only push (D-14): no title / body / sound / data. */
export interface BadgeOnlyMessage {
  to: string;
  badge: number;
}

export interface DeviceTokenLike {
  token: string;
  tokenType: 'expo' | 'fcm';
  platform: string;
}

export interface HeldPush {
  userId: number;
  /** ISO instant (window.end). */
  windowEnd: string;
  /** The push's `data.type`, bucketed by summaryBucket. */
  dataType: unknown;
}

export interface GateDeps {
  /** Opted-in users among `userIds` (notification_preferences.shabbat_mode_enabled = true) with location inputs. */
  loadOptedIn(userIds: number[]): Promise<OptedInRow[]>;
  getWindows(loc: ShabbatLocation, now: Date): Promise<ShabbatWindow[]>;
  /** Atomic per-user upsert: counts[bucket] += n, window_end_at = GREATEST(existing, new). */
  upsertHold(row: { userId: number; windowEnd: Date; counts: Record<string, number> }): Promise<void>;
  /** device_tokens rows per user (the gate itself keeps only iOS Expo tokens, D-14). */
  getDeviceTokens(userIds: number[]): Promise<Map<number, DeviceTokenLike[]>>;
  getBadge(userId: number): Promise<number>;
  sendBadgeOnly(messages: BadgeOnlyMessage[]): Promise<void>;
  /** Cross-pod coalescing check; returns true if the 60 s slot was already taken (best-effort). */
  coalescedElsewhere(userId: number): Promise<boolean>;
}

// ── Bucketing ────────────────────────────────────────────────────────────

/**
 * chat | new_dm | group -> messages; mention -> mentions; beacon_match -> beacon_matches;
 * news_breaking -> news; anything else -> other.
 */
export function summaryBucket(dataType: unknown): HeldBucket {
  switch (dataType) {
    case 'chat':
    case 'new_dm':
    case 'group':
      return 'messages';
    case 'mention':
      return 'mentions';
    case 'beacon_match':
      return 'beacon_matches';
    case 'news_breaking':
      return 'news';
    default:
      return 'other';
  }
}

// ── Default (production) dependencies ────────────────────────────────────

const BADGE_COALESCE_MS = 60_000;
const BADGE_REDIS_NS = 'shabbat:badge:';

const defaultDeps: GateDeps = {
  async loadOptedIn(userIds) {
    return db
      .select({
        userId: notificationPreferences.userId,
        candleGeonameid: userProfiles.candleGeonameid,
        candleLat: userProfiles.candleLat,
        candleLon: userProfiles.candleLon,
        candleLabel: userProfiles.candleLabel,
        timezone: userProfiles.timezone,
      })
      .from(notificationPreferences)
      .leftJoin(userProfiles, eq(userProfiles.userId, notificationPreferences.userId))
      .where(
        and(
          inArray(notificationPreferences.userId, userIds),
          eq(notificationPreferences.shabbatModeEnabled, true),
        ),
      );
  },

  getWindows: getShabbatWindows,

  async upsertHold({ userId, windowEnd, counts }) {
    await db
      .insert(shabbatHolds)
      .values({ userId, windowEndAt: windowEnd, counts })
      .onConflictDoUpdate({
        target: shabbatHolds.userId,
        set: {
          // Merge the per-bucket counters in ONE atomic statement (row-locked by ON CONFLICT).
          counts: sql`(SELECT COALESCE(jsonb_object_agg(k, COALESCE((${shabbatHolds.counts} ->> k)::int, 0) + COALESCE((excluded.counts ->> k)::int, 0)), '{}'::jsonb) FROM jsonb_object_keys(${shabbatHolds.counts} || excluded.counts) AS k)`,
          windowEndAt: sql`GREATEST(${shabbatHolds.windowEndAt}, excluded.window_end_at)`,
          updatedAt: sql`now()`,
        },
      });
  },

  async getDeviceTokens(userIds) {
    const { getDeviceTokens } = await import('../pushNotifications');
    return getDeviceTokens(userIds);
  },

  async getBadge(userId) {
    const { getUnreadBadgeCount } = await import('../pushNotifications');
    return getUnreadBadgeCount(userId);
  },

  async sendBadgeOnly(messages) {
    const { sendBadgeOnlyPushes } = await import('../pushNotifications');
    await sendBadgeOnlyPushes(messages);
  },

  async coalescedElsewhere(userId) {
    // Best-effort cross-pod coalescing (redisCache has no SET NX; a rare double badge push is harmless).
    // redisGet/redisSet are no-ops returning null when REDIS_URL is unset (in-process only then).
    const key = `${BADGE_REDIS_NS}${userId}`;
    if ((await redisGet(key)) !== null) return true;
    await redisSet(key, '1', BADGE_COALESCE_MS / 1000);
    return false;
  },
};

let deps: GateDeps = defaultDeps;

/** Test hook: override any dependency (pass null to restore defaults). */
export function __setGateDepsForTest(d: Partial<GateDeps> | null): void {
  deps = d ? { ...defaultDeps, ...d } : defaultDeps;
}

const badgeLastSent = new Map<number, number>();
const testWindows = new Map<number, { startMs: number; endMs: number }>();

/** Test hook: clear coalescing + forced-window state. */
export function __resetGateStateForTest(): void {
  badgeLastSent.clear();
  testWindows.clear();
}

// ── UAT override (SHABBAT_TEST_WINDOW_USER_IDS / SHABBAT_TEST_WINDOW_MINUTES) ──────────────

function testWindowUserIds(): Set<number> {
  const raw = process.env.SHABBAT_TEST_WINDOW_USER_IDS;
  const ids = new Set<number>();
  if (!raw) return ids;
  for (const part of raw.split(',')) {
    const n = Number(part.trim());
    if (Number.isInteger(n) && n > 0) ids.add(n);
  }
  return ids;
}

function testWindowMinutes(): number {
  const n = Number(process.env.SHABBAT_TEST_WINDOW_MINUTES);
  return Number.isFinite(n) && n >= 1 && n <= 24 * 60 ? n : 15;
}

/**
 * Operator UAT aid. For a listed user, the first evaluation starts a forced window of
 * SHABBAT_TEST_WINDOW_MINUTES (default 15) that lives in this process only. Unset env = null
 * (no effect). Expired forced window = null (real windows apply again).
 */
function forcedWindow(userId: number, now: Date): ShabbatWindow | null {
  if (!testWindowUserIds().has(userId)) return null;
  let w = testWindows.get(userId);
  if (!w) {
    w = { startMs: now.getTime(), endMs: now.getTime() + testWindowMinutes() * 60_000 };
    testWindows.set(userId, w);
  }
  const t = now.getTime();
  if (t >= w.startMs && t < w.endMs) {
    return { start: new Date(w.startMs).toISOString(), end: new Date(w.endMs).toISOString() };
  }
  return null;
}

// ── Window evaluation ────────────────────────────────────────────────────

/**
 * Active + next window for one user at `loc`. Shared by the gate and GET /shabbat-status so
 * "Paused now" in the UI always matches what the gate does (incl. the UAT override).
 * `force: false` skips the override (used for users with the mode off).
 */
export async function resolveUserWindow(
  userId: number,
  loc: ShabbatLocation,
  now: Date,
  opts: { force?: boolean } = {},
): Promise<{ active: ShabbatWindow | null; next: ShabbatWindow | null }> {
  let windows: ShabbatWindow[] = [];
  try {
    windows = await deps.getWindows(loc, now);
  } catch (err) {
    log.warn({ err, locationKey: loc.key, event: 'shabbat_gate_windows_failed' }, 'window lookup failed; treating as no window');
  }
  const forced = opts.force === false ? null : forcedWindow(userId, now);
  const active = forced ?? activeWindow(windows, now);
  return { active, next: active ?? nextWindow(windows, now) };
}

/**
 * userId -> active window, for users who are opted in AND inside a window (or test-forced).
 * One batched query for opted-in rows only. NEVER throws: any failure returns an empty map
 * (= deliver everyone, fail-open).
 */
export async function filterShabbatHeld(userIds: number[], now: Date = new Date()): Promise<Map<number, ShabbatWindow>> {
  const held = new Map<number, ShabbatWindow>();
  try {
    const ids = [...new Set(userIds)].filter((n) => Number.isInteger(n));
    if (ids.length === 0) return held;

    const rows = await deps.loadOptedIn(ids);
    if (rows.length === 0) return held;

    // Group by location so each distinct location hits the (cached) provider once.
    const byLoc = new Map<string, { loc: ShabbatLocation; users: number[] }>();
    for (const r of rows) {
      const loc = resolveShabbatLocation({
        candleGeonameid: r.candleGeonameid ?? null,
        candleLat: r.candleLat ?? null,
        candleLon: r.candleLon ?? null,
        candleLabel: r.candleLabel ?? null,
        timezone: r.timezone ?? null,
      });
      const g = byLoc.get(loc.key);
      if (g) g.users.push(r.userId);
      else byLoc.set(loc.key, { loc, users: [r.userId] });
    }

    await Promise.all(
      [...byLoc.values()].map(async ({ loc, users }) => {
        for (const uid of users) {
          const { active } = await resolveUserWindow(uid, loc, now);
          if (active) held.set(uid, active);
        }
      }),
    );
    return held;
  } catch (err) {
    log.warn({ err, event: 'shabbat_gate_failed' }, 'gate failed; delivering (fail-open)');
    return new Map();
  }
}

// ── Ledger ───────────────────────────────────────────────────────────────

/**
 * Record held pushes: one atomic upsert per user (counts[bucket] += n, window_end_at =
 * GREATEST(existing, new)). Returns the userIds that were successfully ledgered; a user whose
 * upsert failed is NOT in the set, so the caller delivers that push (fail-open).
 */
export async function recordHeldPushes(held: HeldPush[]): Promise<Set<number>> {
  const perUser = new Map<number, { windowEnd: number; counts: Record<string, number> }>();
  for (const h of held) {
    const end = Date.parse(h.windowEnd);
    if (!Number.isFinite(end)) continue;
    const cur = perUser.get(h.userId) ?? { windowEnd: end, counts: {} };
    const bucket = summaryBucket(h.dataType);
    cur.counts[bucket] = (cur.counts[bucket] ?? 0) + 1;
    cur.windowEnd = Math.max(cur.windowEnd, end);
    perUser.set(h.userId, cur);
  }

  const ok = new Set<number>();
  await Promise.all(
    [...perUser.entries()].map(async ([userId, v]) => {
      try {
        await deps.upsertHold({ userId, windowEnd: new Date(v.windowEnd), counts: v.counts });
        ok.add(userId);
      } catch (err) {
        log.warn({ err, userId, event: 'shabbat_hold_record_failed' }, 'could not ledger held push; delivering (fail-open)');
      }
    }),
  );
  return ok;
}

// ── D-14 silent badge ────────────────────────────────────────────────────

/** D-14: only iOS Expo tokens receive the silent badge push (Android has no equivalent). */
export function selectIosExpoTokens(rows: DeviceTokenLike[] | undefined): string[] {
  if (!rows) return [];
  return rows
    .filter((r) => r.platform === 'ios' && r.tokenType === 'expo' && r.token.startsWith('ExponentPushToken['))
    .map((r) => r.token);
}

/**
 * Send ONE badge-only Expo push per held user to their iOS tokens only (Android gets nothing
 * until the summary), badge = getUnreadBadgeCount, coalesced to <= 1 per user per 60 s.
 * Bypasses the gate by construction (it never goes through filterShabbatHeld) and is not
 * ledgered. Never throws.
 */
export async function sendHeldBadgeUpdates(heldUserIds: number[], nowMs: number = Date.now()): Promise<void> {
  try {
    const due: number[] = [];
    for (const uid of new Set(heldUserIds)) {
      const last = badgeLastSent.get(uid);
      if (last !== undefined && nowMs - last < BADGE_COALESCE_MS) continue;
      badgeLastSent.set(uid, nowMs); // claim the slot before awaiting so concurrent pushes coalesce
      due.push(uid);
    }
    if (badgeLastSent.size > 5_000) {
      for (const [uid, t] of badgeLastSent) if (nowMs - t >= BADGE_COALESCE_MS) badgeLastSent.delete(uid);
    }
    if (due.length === 0) return;

    const fresh: number[] = [];
    for (const uid of due) {
      if (!(await deps.coalescedElsewhere(uid))) fresh.push(uid);
    }
    if (fresh.length === 0) return;

    const tokens = await deps.getDeviceTokens(fresh);
    const messages: BadgeOnlyMessage[] = [];
    for (const uid of fresh) {
      const iosTokens = selectIosExpoTokens(tokens.get(uid));
      if (iosTokens.length === 0) continue;
      const badge = await deps.getBadge(uid);
      for (const to of iosTokens) messages.push({ to, badge });
    }
    if (messages.length > 0) await deps.sendBadgeOnly(messages);
  } catch (err) {
    log.warn({ err, event: 'shabbat_badge_failed' }, 'silent badge update failed');
  }
}

/**
 * Ledger the held pushes, then fire the silent badge updates for the users that were ledgered.
 * Returns the userIds whose push the caller must SUPPRESS (ledgered); anything not returned is
 * delivered normally. Never throws.
 */
export async function holdPushes(held: HeldPush[]): Promise<Set<number>> {
  try {
    const ledgered = await recordHeldPushes(held);
    if (ledgered.size > 0) await sendHeldBadgeUpdates([...ledgered]);
    return ledgered;
  } catch (err) {
    log.warn({ err, event: 'shabbat_hold_failed' }, 'hold failed; delivering (fail-open)');
    return new Set();
  }
}
