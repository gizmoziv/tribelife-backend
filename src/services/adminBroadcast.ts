// Operator-only System broadcast: a bell notification (type 'system') plus an
// optional push for every registered, approved, non-banned, non-seed user.
// Driven by POST /api/admin/notifications/broadcast (routes/admin.ts).
import { db } from '../db';
import { users, userProfiles, notifications } from '../db/schema';
import { eq } from 'drizzle-orm';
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

// ── Entry point ─────────────────────────────────────────────────────────────

/** Run (or preview) a System broadcast. See routes/admin.ts for the contract. */
export async function runAdminBroadcast(input: AdminBroadcastInput): Promise<AdminBroadcastResult> {
  const { title, body, push, dryRun, testUserId, broadcastId } = input;

  if (testUserId === undefined) {
    throw new Error('audience broadcast not wired');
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
