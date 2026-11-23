// Operator-only System broadcast: a bell notification (type 'system') plus an
// optional push for every registered, approved, non-banned, non-seed user.
// Driven by POST /api/admin/notifications/broadcast (routes/admin.ts).
import { db } from '../db';
import { users, userProfiles, notifications } from '../db/schema';
import { and, asc, eq, isNotNull, isNull, or, sql } from 'drizzle-orm';
import logger from '../lib/logger';
import { getIO } from '../lib/socketRegistry';
import { sendPushToUser, androidFcmEnabled } from './pushNotifications';

const log = logger.child({ module: 'admin-broadcast' });

// ── Types ───────────────────────────────────────────────────────────────────

export interface AdminBroadcastInput {
  title: string;
  body: string;
  push: boolean;
  dryRun: boolean;
  testUserId?: number;
  broadcastId: string;
}

export type AdminBroadcastResult =
  | { kind: 'not_found' }
  | { kind: 'conflict' }
  | { kind: 'dry_run'; recipients: number; sample: string[] }
  | { kind: 'sent'; recipients: number; pushed: number; test: boolean };

interface Recipient {
  userId: number;
  handle: string | null;
  expoPushToken: string | null;
}

// ── Constants ───────────────────────────────────────────────────────────────

const BROADCAST_INSERT_BATCH = 500;
// Half of the candle-reminder SEND_CONCURRENCY (10): leaves pg pool headroom
// (max 20, behind PgBouncer) for live traffic, since each sendPushToUser runs
// ~2-3 sequential queries (Shabbat gate, bell summary, tokens) plus an Expo call.
const BROADCAST_PUSH_CONCURRENCY = 5;

// ── Helpers ─────────────────────────────────────────────────────────────────

/** Shape stored in notifications.data and in the notification:new payload. */
function rowData(broadcastId: string, test: boolean): Record<string, unknown> {
  const data: Record<string, unknown> = { source: 'system', kind: 'broadcast', broadcastId };
  if (test) data.test = true;
  return data;
}

/**
 * Who a push can be attempted for. With the Android FCM flag ON, sendPushToUser
 * may reach users through device_tokens, so everyone is a target. With it OFF,
 * sendPushToUser returns early without an Expo token, so skip those users.
 */
function selectPushTargets(recipients: Recipient[]): Recipient[] {
  if (androidFcmEnabled()) return recipients;
  return recipients.filter((r) => !!r.expoPushToken);
}

/** Realtime bell update for foregrounded clients (same payload as imageModeration). */
async function emitBellRows(
  rows: { id: number; userId: number }[],
  title: string,
  body: string,
  data: Record<string, unknown>,
): Promise<void> {
  const io = getIO();
  if (!io) {
    log.warn('socket server not ready — skipping notification:new emits');
    return;
  }
  for (let i = 0; i < rows.length; i += BROADCAST_INSERT_BATCH) {
    for (const row of rows.slice(i, i + BROADCAST_INSERT_BATCH)) {
      io.to(`user:${row.userId}`).emit('notification:new', {
        id: row.id,
        type: 'system',
        title,
        body,
        data,
        isRead: false,
      });
    }
    // Yield the event loop between chunks.
    await new Promise((r) => setImmediate(r));
  }
}

/** One push through the non-person (system) path: Shabbat gate, bell-total badge, FCM notification message. */
async function pushOne(
  target: Recipient,
  notificationId: number,
  title: string,
  body: string,
  data: Record<string, unknown>,
): Promise<void> {
  await sendPushToUser(
    target.expoPushToken,
    title,
    body,
    { ...data, type: 'system', notificationId },
    target.userId,
  );
}

/**
 * Full audience: completed registration (handle set and not the '_temp_<id>'
 * onboarding handle), not banned, not a seed/demo account (users.is_seed), and
 * APPROVED per the app's own access gate (requireApprovedAccess): access_status
 * NULL (legacy/grandfathered, never gated) or 'approved'. 'pending' and
 * 'rejected' are excluded. `q` is `db` or a transaction.
 */
function selectAudience(q: Pick<typeof db, 'select'>): Promise<Recipient[]> {
  return q
    .select({
      userId: users.id,
      handle: userProfiles.handle,
      expoPushToken: userProfiles.expoPushToken,
    })
    .from(users)
    .innerJoin(userProfiles, eq(userProfiles.userId, users.id))
    .where(
      and(
        isNull(users.bannedAt),
        eq(users.isSeed, false),
        isNotNull(userProfiles.handle),
        sql`${userProfiles.handle} <> ('_temp_' || ${users.id}::text)`,
        or(isNull(userProfiles.accessStatus), eq(userProfiles.accessStatus, 'approved')),
      ),
    )
    .orderBy(asc(users.id));
}

/** Background push fan-out at bounded concurrency. Never throws. */
async function runBroadcastPush(
  broadcastId: string,
  targets: Recipient[],
  idMap: Map<number, number>,
  title: string,
  body: string,
  data: Record<string, unknown>,
): Promise<void> {
  const startedAt = Date.now();
  let sent = 0;
  let failed = 0;
  try {
    for (let i = 0; i < targets.length; i += BROADCAST_PUSH_CONCURRENCY) {
      const slice = targets.slice(i, i + BROADCAST_PUSH_CONCURRENCY);
      const results = await Promise.allSettled(
        slice.map((t) => pushOne(t, idMap.get(t.userId)!, title, body, data)),
      );
      results.forEach((r, idx) => {
        if (r.status === 'fulfilled') {
          sent++;
          return;
        }
        failed++;
        if (failed <= 5) {
          log.warn({ err: r.reason, userId: slice[idx].userId, broadcastId }, 'broadcast push failed');
        }
      });
    }
    log.info(
      {
        event: 'admin_broadcast_push_complete',
        broadcastId,
        queued: targets.length,
        sent,
        failed,
        durationMs: Date.now() - startedAt,
      },
      'broadcast push fan-out complete',
    );
  } catch (err) {
    log.error({ event: 'admin_broadcast_push_crashed', err, broadcastId, sent, failed }, 'broadcast push fan-out crashed');
  }
}

// ── Entry point ─────────────────────────────────────────────────────────────

/** Run (or preview) a System broadcast. See routes/admin.ts for the contract. */
export async function runAdminBroadcast(input: AdminBroadcastInput): Promise<AdminBroadcastResult> {
  const { title, body, push, dryRun, testUserId, broadcastId } = input;

  if (testUserId === undefined) {
    return runAudienceBroadcast(input);
  }

  // ── Test send: one explicitly targeted user, repeatable, no 409 ───────────
  const [target] = await db
    .select({
      userId: users.id,
      handle: userProfiles.handle,
      expoPushToken: userProfiles.expoPushToken,
    })
    .from(users)
    .leftJoin(userProfiles, eq(userProfiles.userId, users.id))
    .where(eq(users.id, testUserId))
    .limit(1);
  if (!target) return { kind: 'not_found' };

  if (dryRun) {
    return { kind: 'dry_run', recipients: 1, sample: target.handle ? [target.handle] : [] };
  }

  const data = rowData(broadcastId, true);
  const [inserted] = await db
    .insert(notifications)
    .values({ userId: target.userId, type: 'system', title, body, data })
    .returning({ id: notifications.id, userId: notifications.userId });

  await emitBellRows([inserted], title, body, data);

  let pushed = 0;
  if (push && selectPushTargets([target]).length > 0) {
    await pushOne(target, inserted.id, title, body, data);
    pushed = 1;
  }

  log.warn(
    { event: 'admin_broadcast_test_sent', broadcastId, userId: target.userId, push, pushed },
    'test broadcast sent',
  );
  return { kind: 'sent', recipients: 1, pushed, test: true };
}

// ── Full-audience branch ────────────────────────────────────────────────────

async function runAudienceBroadcast(input: AdminBroadcastInput): Promise<AdminBroadcastResult> {
  const { title, body, push, dryRun, broadcastId } = input;

  if (dryRun) {
    const rows = await selectAudience(db);
    log.info({ event: 'admin_broadcast_dry_run', broadcastId, recipients: rows.length }, 'broadcast dry run');
    return {
      kind: 'dry_run',
      recipients: rows.length,
      sample: rows
        .slice(0, 5)
        .map((r) => r.handle)
        .filter((h): h is string => !!h),
    };
  }

  const data = rowData(broadcastId, false);

  // One transaction: lock → 409 check → audience → batched inserts. A failure
  // rolls everything back, so a retry with the same broadcastId works.
  const outcome = await db.transaction(async (tx) => {
    // Transaction-scoped advisory lock only (released at COMMIT/ROLLBACK, so it
    // cannot leak across the PgBouncer transaction pool). Never a session lock.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'admin-broadcast:' + broadcastId}))`);

    const [existing] = await tx
      .select({ id: notifications.id })
      .from(notifications)
      .where(
        and(
          eq(notifications.type, 'system'),
          sql`${notifications.data}->>'broadcastId' = ${broadcastId}`,
          sql`coalesce(${notifications.data}->>'test', '') <> 'true'`,
        ),
      )
      .limit(1);
    if (existing) return 'conflict' as const;

    const recipients = await selectAudience(tx);
    const inserted: { id: number; userId: number }[] = [];
    for (let i = 0; i < recipients.length; i += BROADCAST_INSERT_BATCH) {
      const batch = recipients.slice(i, i + BROADCAST_INSERT_BATCH);
      const rows = await tx
        .insert(notifications)
        .values(batch.map((r) => ({ userId: r.userId, type: 'system', title, body, data })))
        .returning({ id: notifications.id, userId: notifications.userId });
      inserted.push(...rows);
    }
    return { recipients, inserted };
  });

  if (outcome === 'conflict') {
    log.warn({ event: 'admin_broadcast_conflict', broadcastId }, 'broadcast already sent — refused');
    return { kind: 'conflict' };
  }

  // Committed: only now emit and push.
  const { recipients, inserted } = outcome;
  await emitBellRows(inserted, title, body, data);

  const pushTargets = push ? selectPushTargets(recipients) : [];
  const idMap = new Map(inserted.map((r) => [r.userId, r.id] as const));
  log.warn(
    { event: 'admin_broadcast_sent', broadcastId, recipients: inserted.length, push, pushQueued: pushTargets.length },
    'broadcast rows inserted',
  );

  if (pushTargets.length > 0) {
    void runBroadcastPush(broadcastId, pushTargets, idMap, title, body, data);
  }

  return { kind: 'sent', recipients: inserted.length, pushed: pushTargets.length, test: false };
}
