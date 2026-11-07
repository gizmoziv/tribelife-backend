import { Server, Socket } from 'socket.io';
import logger from '../lib/logger';
import { db } from '../db';

const log = logger.child({ module: 'socket:room' });
import { messages, userProfiles } from '../db/schema';
import type { MessageAttachment, OrderedMention } from '../db/schema';
import { eq } from 'drizzle-orm';
import { moderateMessageImages } from '../services/imageModeration';
import { moderateVoiceMessage } from '../services/voiceModeration';
import { cdnUrlToKey } from '../services/storage';
import { MESSAGE_MAX_LENGTH, MESSAGE_TOO_LONG_REASON, ackSend, rejectSend } from '../lib/messageSend';
import {
  resolveRoomTarget,
  checkTextModeration,
  resolveRoomMentions,
  insertRoomMessage,
  emitRoomMessage,
  notifyRoomMessage,
} from '../services/roomMessage';
import type { RoomSender } from '../services/roomMessage';

// Phase 30 D-07: old-client fallback line for a document message. New clients render
// the document card from `attachments` and suppress this string; pre-30 clients show
// it so they always get a readable bubble (no MIN_CLIENT_VERSION bump).
const DOC_FALLBACK = (h: string): string => `📄 @${h} sent a PDF — update the app to view it.`;

// Phase 30 D-05: attachments validation shared shape. Keep an entry ONLY if it is an
// owned docs/ URL (cdnUrlToKey starts with {PREFIX}/docs/{userId}/), a positive size
// ≤ 25 MB, name is a string, and type === 'pdf'. Normalize + slice to 1 (D-01a).
function parseDocAttachments(raw: unknown, userId: number): MessageAttachment[] {
  const docKeyPrefix = `${process.env.DO_SPACES_PREFIX || 'prod'}/docs/${userId}/`;
  return (Array.isArray(raw) ? raw : [])
    .filter((a): a is MessageAttachment => {
      if (!a || typeof a.url !== 'string' || typeof a.name !== 'string') return false;
      if (typeof a.size !== 'number' || a.size <= 0 || a.size > 25 * 1024 * 1024) return false;
      if (a.type !== 'pdf') return false;
      const key = cdnUrlToKey(a.url);
      return !!key && key.startsWith(docKeyPrefix);
    })
    .map((a) => ({ url: a.url, name: a.name.slice(0, 255), size: a.size, type: 'pdf' as const }))
    .slice(0, 1);
}

export function registerRoomHandlers(io: Server, socket: Socket): void {
  const userId: number = socket.data.userId;
  const timezone: string = socket.data.timezone;
  const handle: string = socket.data.handle;
  const avatarUrl: string | null = socket.data.avatarUrl;

  // Phase 15 D-01 (RESEARCH §I3): derive the canonical zone slug ONCE from the
  // user's IANA timezone, then reuse it for the auto-join room key, every
  // `room:message` persistence, and every broadcast emit. Notification payload
  // fields `entityId` + `timezoneIana` STAY raw IANA (RESEARCH §I5 + Phase 10
  // D-01 — those are mobile routing hints, not room keys).
  const target = resolveRoomTarget(timezone);
  const { zoneSlug, timezoneRoom } = target;
  const sender: RoomSender = { userId, handle, avatarUrl, timezone };

  // Auto-join the user's timezone room for location-based chat
  socket.join(timezoneRoom);

  // ── Send a message to a timezone room ─────────────────────────────────
  socket.on('room:message', async (data: { content: string; replyToId?: number; mediaUrls?: string[]; attachments?: MessageAttachment[] }, ack?: unknown) => {
    let content = data.content?.trim() ?? '';
    let mediaUrls = Array.isArray(data.mediaUrls)
      ? data.mediaUrls.filter((u): u is string => typeof u === 'string').slice(0, 4)
      : [];

    // Phase 30 D-05: additive PDF attachments (validated, one per message D-01a).
    const attachments = parseDocAttachments(data.attachments, userId);
    const hasAttachment = attachments.length > 0;
    // Standalone-document rule (D-01a): a document is its own bubble — never
    // interleaved with the photo grid. Ignore mediaUrls when an attachment is present.
    if (hasAttachment) mediaUrls = [];

    if (!content && mediaUrls.length === 0 && !hasAttachment) {
      ackSend(ack, { ok: false, reason: 'empty' });
      return;
    }
    if (content.length > MESSAGE_MAX_LENGTH) {
      log.warn({ event: 'room_rejected_too_long', userId, contentLen: content.length }, 'room:message rejected — content over the message cap');
      rejectSend(socket, ack, MESSAGE_TOO_LONG_REASON);
      return;
    }
    // Only a caption-less document gets the server fallback line (below); a captioned
    // document keeps the user's text as content (quick 261002-vk5 D-1).
    const usesDocFallback = hasAttachment && content.length === 0;

    // Content moderation check (skipped only for media-only and caption-less document
    // messages — plain text, image captions and PDF captions are all moderated).
    if (content) {
      const mod = checkTextModeration(content, { senderId: userId, roomId: timezoneRoom });
      if (!mod.allowed) {
        rejectSend(socket, ack, mod.reason);
        return;
      }
    }

    // Quick 261002-vk5 D-1: a PDF caption is kept as `content` and shown under the
    // document card; this supersedes the Phase 30 D-01a caption-discard rule.
    // The D-07 fallback line is used only when there is no caption, so caption-less
    // PDFs behave as before.
    // Accepted old-client tradeoff: clients from before Phase 31 don't know
    // `attachments`, so for a captioned PDF they render just the caption text without
    // the "update the app" hint. No schema change, no MIN_CLIENT_VERSION bump.
    if (usesDocFallback) content = DOC_FALLBACK(handle);

    // Parse @mentions (not from the server fallback line, which embeds the sender's own
    // @handle; PDF captions are parsed like any user text).
    const { mentionedUserIds, orderedMentions }: { mentionedUserIds: number[]; orderedMentions: OrderedMention[] } = usesDocFallback
      ? { mentionedUserIds: [], orderedMentions: [] }
      : await resolveRoomMentions(content, zoneSlug);

    // Persist message
    const msg = await insertRoomMessage(db, {
      content,
      senderId: userId,
      roomId: timezoneRoom,
      mentionedUserIds,
      orderedMentions,
      replyToId: data.replyToId ?? null,
      mediaUrls,
      attachments,
    });

    // Reply preview + broadcast to room
    const { replyToSenderId } = await emitRoomMessage(io, {
      sender,
      target,
      msg,
      content,
      mentionedUserIds,
      orderedMentions,
      replyToId: data.replyToId ?? null,
      mediaUrls,
      attachments,
    });
    // Ack lets a split send emit its next part only after this one is persisted and broadcast (ordering, quick 261002-w9b).
    ackSend(ack, { ok: true, id: msg.id });

    // Fire-and-forget image moderation. PDFs are intentionally NOT scanned on send
    // (D-06, operator-locked) — because a document message empties mediaUrls above,
    // image moderation is structurally skipped for it; the only safety lever is the
    // reactive report→quarantine path (30-04).
    if (mediaUrls.length > 0) {
      moderateMessageImages(msg.id, mediaUrls, userId, io, timezoneRoom)
        .catch(err => log.error({ err }, 'Room image check failed'));
    }

    // Directed @mention/reply notifications, then the deferred zone fan-out (default = full, D-17).
    await notifyRoomMessage(io, { sender, target, messageId: msg.id, content, mediaUrls, mentionedUserIds, replyToSenderId });
  });

  // ── Send a voice message to a timezone room ────────────────────────────
  // D-11: new send event; D-12: broadcast on existing room:message event with
  // old-client fallback string so pre-voice clients always render a sensible bubble.
  // VOICE-16: content is the fallback string (NOT NULL column invariant — Pitfall 6).
  const VOICE_FALLBACK = '🎤 Voice message — update to listen';

  socket.on('room:voice', async (data: { cdnUrl: string; durationMs: number; waveform: number[]; replyToId?: number }) => {
    // D-14: enforce valid range server-side (positive, ≤ 2 min)
    if (
      !data.cdnUrl ||
      typeof data.durationMs !== 'number' ||
      data.durationMs <= 0 ||
      data.durationMs > 120_000
    ) return;

    // CR-01: validate cdnUrl belongs to this user's voice prefix (T-25-11 mitigation)
    const voiceKeyPrefix = `${process.env.DO_SPACES_PREFIX || 'prod'}/voice/${userId}/`;
    const voiceKey = cdnUrlToKey(data.cdnUrl);
    if (!voiceKey || !voiceKey.startsWith(voiceKeyPrefix)) return;

    // Persist message — content = fallback string (NOT NULL), voice columns set, no mediaUrls
    const [msg] = await db
      .insert(messages)
      .values({
        content: VOICE_FALLBACK,
        senderId: userId,
        roomId: timezoneRoom,
        mentions: [],
        replyToId: data.replyToId ?? null,
        voiceUrl: data.cdnUrl,
        voiceDurationMs: data.durationMs,
        voiceWaveform: data.waveform,
      })
      .returning();

    // Build replyTo preview if this is a reply
    let replyTo: { id: number; content: string; senderHandle: string; voiceDurationMs: number | null } | null = null;
    if (data.replyToId) {
      const [original] = await db
        .select({
          id: messages.id,
          content: messages.content,
          voiceDurationMs: messages.voiceDurationMs,
          senderHandle: userProfiles.handle,
        })
        .from(messages)
        .leftJoin(userProfiles, eq(userProfiles.userId, messages.senderId))
        .where(eq(messages.id, data.replyToId))
        .limit(1);
      if (original) {
        replyTo = { id: original.id, content: original.content ?? '', senderHandle: original.senderHandle ?? 'Unknown', voiceDurationMs: original.voiceDurationMs ?? null };
      }
    }

    // Broadcast on the EXISTING room:message event (D-12) with additive voice fields
    io.to(timezoneRoom).emit('room:message', {
      id: msg.id,
      content: VOICE_FALLBACK,
      senderId: userId,
      senderHandle: handle,
      roomId: timezoneRoom,
      createdAt: msg.createdAt,
      mentions: [],
      replyToId: data.replyToId ?? null,
      replyTo,
      kind: 'user' as const,
      // Additive voice fields — old clients ignore these
      voiceUrl: data.cdnUrl,
      voiceDurationMs: data.durationMs,
      voiceWaveform: data.waveform,
    });

    // Fire-and-forget async moderation (mirrors image call site)
    moderateVoiceMessage(msg.id, data.cdnUrl, userId, io, timezoneRoom)
      .catch(err => log.error({ err }, 'Room voice moderation failed'));
  });
}
