// ── Shared room-post steps ───────────────────────────────────────────────
// Used by socket/roomHandler.ts (room:message) and, from plan 44-03,
// routes/intro.ts (Phase 44 D-06/D-19). Callers keep the order:
// checkTextModeration → resolveRoomMentions → insertRoomMessage →
// emitRoomMessage → (socket ack) → notifyRoomMessage.
import type { Server } from 'socket.io';
import { eq, inArray } from 'drizzle-orm';
import logger from '../lib/logger';
import { db } from '../db';
import { messages, userProfiles, notifications } from '../db/schema';
import type { MessageAttachment, OrderedMention } from '../db/schema';
import { parseMentionHandles, buildOrderedMentions } from '../utils/mentionParse';
import { moderateMessage } from './claude';
import { logModerationEvent } from '../lib/moderationLog';
import { moderationEnforced } from '../lib/moderationEnforcement';
import { shouldSendPush, getUnreadBadgeCounts, messageNotificationBody, resolveSenderAvatar, deliverPersonPush, deliverPersonPushBatch } from './pushNotifications';
import type { PushMessage } from './pushNotifications';
import { isUserActivelyViewing, canonicalViewingKey } from '../socket/activeViewing';
import type { ChatNotificationPayload } from '../types/chatNotification';
import { getZoneForTimezone, getZoneMemberIds } from '../config/timezoneZones';
import type { RoomTarget } from '../lib/roomTarget';

const log = logger.child({ module: 'roomMessage' });

export { resolveRoomTarget } from '../lib/roomTarget';
export type { RoomTarget } from '../lib/roomTarget';

export type DbExecutor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface RoomSender {
  userId: number;
  handle: string;
  avatarUrl: string | null;
  // RAW IANA string, already defaulted to 'UTC' (socket.data.timezone semantics).
  timezone: string;
}

export type TextModerationResult = { allowed: true } | { allowed: false; reason: string | undefined };

export interface RoomMentions {
  mentionedUserIds: number[];
  orderedMentions: OrderedMention[];
}

export interface RoomMessageInput {
  content: string;
  senderId: number;
  roomId: string;
  mentionedUserIds: number[];
  orderedMentions: OrderedMention[];
  replyToId: number | null;
  mediaUrls: string[];
  attachments: MessageAttachment[];
}

export interface NotifyRoomOptions {
  zoneFanout?: boolean;
}

// ── Text moderation ──────────────────────────────────────────────────────
/** Moderate room text. The caller decides whether content is empty (media-only skips this). */
export function checkTextModeration(content: string, ctx: { senderId: number; roomId: string }): TextModerationResult {
  const modResult = moderateMessage(content);
  if (!modResult.isAllowed) {
    if (moderationEnforced() || modResult.alwaysEnforce) {
      logModerationEvent({ surface: 'text', action: 'rejected', reason: modResult.reason, senderId: ctx.senderId, roomId: ctx.roomId });
      return { allowed: false, reason: modResult.reason };
    }
    // Shadow mode: log what we would have blocked, then let the message proceed.
    logModerationEvent({ surface: 'text', action: 'shadow_would_block', reason: modResult.reason, senderId: ctx.senderId, roomId: ctx.roomId });
  }
  return { allowed: true };
}

// ── Mentions ─────────────────────────────────────────────────────────────
/** Resolve @handles in room text. No handles means no database read. */
export async function resolveRoomMentions(content: string, zoneSlug: string): Promise<RoomMentions> {
  const mentionedHandles = parseMentionHandles(content);

  let mentionedUserIds: number[] = [];
  let orderedMentions: OrderedMention[] = [];

  if (mentionedHandles.length > 0) {
    const mentionedProfiles = await db
      .select({ userId: userProfiles.userId, handle: userProfiles.handle, timezone: userProfiles.timezone })
      .from(userProfiles)
      .where(inArray(userProfiles.handle, mentionedHandles));

    // NOTIF-03: a timezone room's membership is the set of users whose profile
    // timezone maps to the same zoneSlug. Filter out mentions of users in other
    // zones — they cannot see this Local Chat and must not be notified.
    mentionedUserIds = mentionedProfiles
      .filter((p) => getZoneForTimezone(p.timezone ?? 'UTC') === zoneSlug)
      .map((p) => p.userId);

    // Phase 38.1 D-00b: NOT zone-filtered — tap-navigation is independent of
    // room membership, unlike the notification-targeting mentionedUserIds above.
    const mentionLookup = new Map(mentionedProfiles.map((p) => [p.handle, p.userId]));
    orderedMentions = buildOrderedMentions(mentionedHandles, mentionLookup);
  }

  return { mentionedUserIds, orderedMentions };
}

// ── Persist ──────────────────────────────────────────────────────────────
/** Insert a room message. `kind` is never set: the column default 'user' keeps every app version rendering it (D-04). */
export async function insertRoomMessage(exec: DbExecutor, input: RoomMessageInput): Promise<typeof messages.$inferSelect> {
  const [msg] = await exec
    .insert(messages)
    .values({
      content: input.content,
      senderId: input.senderId,
      roomId: input.roomId,
      mentions: input.mentionedUserIds,
      orderedMentions: input.orderedMentions,
      replyToId: input.replyToId,
      mediaUrls: input.mediaUrls.length > 0 ? input.mediaUrls : null,
      attachments: input.attachments.length > 0 ? input.attachments : null,
    })
    .returning();
  return msg;
}

// ── Broadcast ────────────────────────────────────────────────────────────
/** Build the reply preview and broadcast the message to the room. Reads with `db`, never a tx. */
export async function emitRoomMessage(io: Server, args: {
  sender: RoomSender;
  target: RoomTarget;
  msg: { id: number; createdAt: Date | null };
  content: string;
  mentionedUserIds: number[];
  orderedMentions: OrderedMention[];
  replyToId: number | null;
  mediaUrls: string[];
  attachments: MessageAttachment[];
}): Promise<{ replyToSenderId: number | null }> {
  const { sender, target, msg, content, mentionedUserIds, orderedMentions, replyToId, mediaUrls, attachments } = args;
  const { timezoneRoom } = target;

  // Build replyTo preview if this is a reply, and capture the original sender
  let replyTo: { id: number; content: string; senderHandle: string; voiceDurationMs: number | null } | null = null;
  let replyToSenderId: number | null = null;
  if (replyToId) {
    const [original] = await db
      .select({
        id: messages.id,
        content: messages.content,
        voiceDurationMs: messages.voiceDurationMs,
        senderHandle: userProfiles.handle,
        senderId: messages.senderId,
      })
      .from(messages)
      .leftJoin(userProfiles, eq(userProfiles.userId, messages.senderId))
      .where(eq(messages.id, replyToId))
      .limit(1);
    if (original) {
      replyTo = { id: original.id, content: original.content ?? '', senderHandle: original.senderHandle ?? 'Unknown', voiceDurationMs: original.voiceDurationMs ?? null };
      replyToSenderId = original.senderId;
    }
  }

  // Broadcast to room
  const payload = {
    id: msg.id,
    content,
    senderId: sender.userId,
    senderHandle: sender.handle,
    roomId: timezoneRoom,
    createdAt: msg.createdAt,
    mentions: mentionedUserIds,
    orderedMentions,
    replyToId,
    replyTo,
    mediaUrls: mediaUrls.length > 0 ? mediaUrls : undefined,
    attachments: attachments.length > 0 ? attachments : undefined,
    kind: 'user' as const,
  };

  io.to(timezoneRoom).emit('room:message', payload);

  return { replyToSenderId };
}

// ── Notifications ────────────────────────────────────────────────────────
/** Directed @mention/reply notifications (awaited), then the deferred zone-wide fan-out. */
export async function notifyRoomMessage(io: Server, args: {
  sender: RoomSender;
  target: RoomTarget;
  messageId: number;
  content: string;
  mediaUrls: string[];
  mentionedUserIds: number[];
  replyToSenderId: number | null;
}, options: NotifyRoomOptions = {}): Promise<void> {
  const { sender, target, messageId, content, mediaUrls, mentionedUserIds, replyToSenderId } = args;
  const { userId, handle, avatarUrl, timezone } = sender;
  const { zoneSlug, timezoneRoom } = target;

  // Never-null avatar for the sender's person pushes (Phase A). Resolved once
  // per send; reused across the mention + group fan-out push sites.
  const senderAvatarUrl = resolveSenderAvatar(avatarUrl, { userId, handle });

  // Build the full set of directed targets: explicit @mentions + the reply target
  const directedTargets = new Set<number>(mentionedUserIds);
  if (replyToSenderId && replyToSenderId !== userId) {
    directedTargets.add(replyToSenderId);
  }
  const explicitMentions = new Set(mentionedUserIds);

  // ── Mention / reply notifications (directed targets only) ─────────────
  // Each directed target gets a stored type:'mention' row (DMs tab) + push.
  // M5: they do NOT also get a type:'group' row — that would double-notify.
  // 260621-un7: canonical viewing key for this timezone surface. Mobile
  // normalizes timezone/local to `globe:<slug>`, so collapse the
  // `timezone:<slug>` roomId here to match exactly.
  const viewingRoomKey = canonicalViewingKey(timezoneRoom);

  for (const notifyId of directedTargets) {
    if (notifyId === userId) continue;
    // 260621-un7: skip emit + row + push if actively viewing this zone.
    if (await isUserActivelyViewing(io, notifyId, viewingRoomKey)) continue;

    const isReplyTarget = notifyId === replyToSenderId && !explicitMentions.has(notifyId);
    const title = isReplyTarget ? `@${handle} replied to you` : `@${handle} mentioned you`;

    const [inserted] = await db.insert(notifications).values({
      userId: notifyId,
      type: 'mention',
      title,
      body: messageNotificationBody(content, mediaUrls),
      data: {
        messageId,
        roomId: timezoneRoom,
        senderHandle: handle,
        // Phase 10 D-01 additive (10-CONTEXT.md): source discriminator + entityId
        // for /api/chats row identity.
        source: 'local_chat' as const,
        entityId: timezone,
        timezoneIana: timezone,
        timezoneZone: zoneSlug,
      },
    }).returning({ id: notifications.id });

    // Phase 10 D-03: chat-type notifications fan to `chat:notification`.
    // Bell-summary refresh happens via the mobile chat:notification listener
    // (Plan 10-03), which triggers `notificationsApi.summary()` so the bell's
    // mention count keeps updating without a separate notification:new emit.
    io.to(`user:${notifyId}`).emit('chat:notification', {
      source: 'local_chat',
      entityId: timezone,
      timezoneIana: timezone,
      timezoneZone: zoneSlug,
      notificationId: inserted.id,
      messageId, // Phase 14 D-04
      title,
      body: messageNotificationBody(content, mediaUrls),
      senderHandle: handle,
    } satisfies ChatNotificationPayload);

    // Push notification (respects mentions preference)
    const [mentionedProfile] = await db
      .select({ expoPushToken: userProfiles.expoPushToken })
      .from(userProfiles)
      .where(eq(userProfiles.userId, notifyId))
      .limit(1);

    if (await shouldSendPush(notifyId, 'mention')) {
      const token = mentionedProfile?.expoPushToken;
      try {
        await deliverPersonPush({
          recipientId: notifyId,
          legacyToken: token,
          message: {
            to: token ?? '',
            title,
            body: messageNotificationBody(content, mediaUrls),
            mutableContent: true,
            categoryId: 'message',
            data: {
              type: 'chat',
              source: 'local_chat',
              entityId: timezone,
              timezoneIana: timezone,
              timezoneZone: zoneSlug,
              notificationId: inserted.id,
              messageId, // Phase 14 D-04
              senderHandle: handle,
              sender: { id: userId, name: handle, avatarUrl: senderAvatarUrl },
              conversation: { id: timezoneRoom, title: zoneSlug, isGroup: true },
            },
            sound: 'default',
          },
        });
      } catch (err) {
        log.error({ err }, '[room mention] push delivery failed');
      }
    }
  }

  // Phase 44 D-17: intros use the default full fan-out; a caller may pass zoneFanout: false
  // to skip only the zone-wide step (directed @mention notifications still fire).
  if (options.zoneFanout === false) return;

  // ── Plain-message group fan-out (D-13/D-14) ───────────────────────────
  // Runs AFTER the live broadcast (post-broadcast deferral for chat latency,
  // M6). All zone members EXCEPT sender (D-17) and directed targets (M5)
  // get a stored type:'group' row + groupsPush-gated push.
  // D-16: only user (kind 'user') sends reach this function, from the socket
  // room:message handler and the Phase 44 intro route; system lines never call
  // it, so no group rows are created for join/system events — the silence is
  // structural, not guarded.
  setImmediate(async () => {
    try {
      // Fetch all zone members (sender already excluded via helper param).
      const zoneMembers = await getZoneMemberIds(zoneSlug, userId);
      if (zoneMembers.length === 0) return;

      // M5: exclude directed targets — they already got a mention row.
      const groupCandidates = zoneMembers.filter((id) => !directedTargets.has(id));
      if (groupCandidates.length === 0) return;

      // 260621-un7: drop members actively viewing this zone so no row is
      // inserted and no emit/push fires (all 3 channels skipped together).
      const groupRecipients: number[] = [];
      for (const rid of groupCandidates) {
        if (await isUserActivelyViewing(io, rid, viewingRoomKey)) continue;
        groupRecipients.push(rid);
      }
      if (groupRecipients.length === 0) return;

      // Batched token + push-pref fetch in ONE query (M6 — no N selects).
      const profileRows = await db
        .select({ userId: userProfiles.userId, expoPushToken: userProfiles.expoPushToken })
        .from(userProfiles)
        .where(inArray(userProfiles.userId, groupRecipients));
      const tokenMap = new Map<number, string | null>(
        profileRows.map((r) => [r.userId, r.expoPushToken ?? null]),
      );

      // Batch-check groupsPush preferences (reuses shouldSendPush per user,
      // but the prefs fetch is already O(1) per user via the DB — acceptable
      // since this is deferred via setImmediate).
      const notifBody = messageNotificationBody(content, mediaUrls);
      const groupTitle = `@${handle}`;

      // MANDATORY batched notification INSERT (single multi-row insert, M6).
      const insertValues = groupRecipients.map((recipientId) => ({
        userId: recipientId,
        type: 'group' as const,
        title: groupTitle,
        body: notifBody,
        data: {
          messageId,
          roomId: timezoneRoom,
          senderHandle: handle,
          source: 'local_chat' as const,
          entityId: timezone,
          timezoneIana: timezone,
          timezoneZone: zoneSlug,
        },
      }));

      const insertedRows = await db
        .insert(notifications)
        .values(insertValues)
        .returning({ id: notifications.id, userId: notifications.userId });

      // Map userId → notificationId for the socket emit.
      const notifIdMap = new Map<number, number>(
        insertedRows.map((r) => [r.userId, r.id]),
      );

      // Emit chat:notification to each recipient's personal room.
      for (const recipientId of groupRecipients) {
        const notifId = notifIdMap.get(recipientId);
        if (notifId === undefined) continue;
        io.to(`user:${recipientId}`).emit('chat:notification', {
          source: 'local_chat',
          entityId: timezone,
          timezoneIana: timezone,
          timezoneZone: zoneSlug,
          notificationId: notifId,
          messageId,
          title: groupTitle,
          body: notifBody,
          senderHandle: handle,
        } satisfies ChatNotificationPayload);
      }

      // MANDATORY chunked push — gate on groupsPush, batch via array path (M6).
      // Fetch unread badge counts in a single query for all group recipients.
      const badgeCounts = await getUnreadBadgeCounts(groupRecipients);

      // Route each recipient through the chokepoint (LOCKED DECISION 4).
      // Token-prefix filter + 100-item Expo chunking now live inside
      // deliverPersonPushBatch; flag-OFF output is byte-identical.
      const pushItems: { recipientId: number; legacyToken: string | null | undefined; message: PushMessage }[] = [];
      for (const recipientId of groupRecipients) {
        const canPush = await shouldSendPush(recipientId, 'group');
        if (!canPush) continue;
        const token = tokenMap.get(recipientId);
        const notifId = notifIdMap.get(recipientId);
        if (notifId === undefined) continue;
        pushItems.push({
          recipientId,
          legacyToken: token,
          message: {
            to: token ?? '',
            title: groupTitle,
            body: notifBody,
            mutableContent: true,
            categoryId: 'message',
            data: {
              type: 'chat',
              source: 'local_chat',
              entityId: timezone,
              timezoneIana: timezone,
              timezoneZone: zoneSlug,
              notificationId: notifId,
              messageId,
              senderHandle: handle,
              sender: { id: userId, name: handle, avatarUrl: senderAvatarUrl },
              conversation: { id: timezoneRoom, title: zoneSlug, isGroup: true },
            },
            sound: 'default',
            badge: (badgeCounts.get(recipientId) ?? 0),
            channelId: 'default',
          },
        });
      }

      await deliverPersonPushBatch(pushItems);
    } catch (err) {
      log.error({ err }, '[room fan-out] group notification fan-out failed');
    }
  });
}
