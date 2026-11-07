// Phase 44 dedicated intro endpoint (D-05).
//
//   POST /api/intro  { content }  → { ok: true, hasPostedInChat: true, message: { id, roomId, createdAt } }
//
// Posts the user's one-time introduction as an ordinary kind 'user' message into
// their server-derived timezone room. This route is the ONLY writer of
// user_profiles.has_posted_in_chat besides the human-run backfill (D-11); no
// socket send path touches the flag.
//
// Order: validate → onboarding guard → 503 → moderate → mentions → one
// transaction (claim flag, insert message, insert user_intros) → broadcast →
// respond → notify. Nothing is emitted or notified inside the transaction.

import { Router, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { and, eq } from 'drizzle-orm';
import { db } from '../db';
import { userProfiles, userIntros } from '../db/schema';
import { requireAuth, requireApprovedAccess, needsOnboarding } from '../middleware/auth';
import type { AuthRequest } from '../middleware/auth';
import { getIO } from '../lib/socketRegistry';
import { introBodySchema } from '../lib/introGate';
import logger from '../lib/logger';
import {
  resolveRoomTarget,
  checkTextModeration,
  resolveRoomMentions,
  insertRoomMessage,
  emitRoomMessage,
  notifyRoomMessage,
} from '../services/roomMessage';
import type { RoomSender } from '../services/roomMessage';

const log = logger.child({ module: 'intro' });

const router = Router();

router.use(requireAuth);
router.use(requireApprovedAccess);

// 5 attempts/min per user, keyed on the user id.
const introLimiter = rateLimit({
  windowMs: 60_000,
  max: 5,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => String((req as AuthRequest).user?.id ?? req.ip),
  handler: (_req, res) => res.status(429).json({ error: 'Too many attempts. Please wait a moment.' }),
});

// Drizzle wraps pg errors; the pg code/constraint sit on err.cause.
function isIntroUniqueViolation(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth++) {
    const e = current as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (e.code === '23505' && e.constraint === 'user_intros_user_id_unique') return true;
    current = e.cause;
  }
  return false;
}

router.post('/', introLimiter, async (req: AuthRequest, res: Response): Promise<void> => {
  const parse = introBodySchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: parse.error.errors[0].message });
    return;
  }
  // Only content is read from the client; the room is server-derived (D-04).
  const { content } = parse.data;

  const user = req.user!;
  const handle = user.handle;
  if (!handle || needsOnboarding(user)) {
    res.status(403).json({ error: 'Finish setting up your profile first.', code: 'onboarding_required' });
    return;
  }

  // 503 before any write: a committed intro that never broadcasts is worse than a retry.
  const io = getIO();
  if (!io) {
    res.status(503).json({ error: 'Chat is starting up. Please try again in a moment.' });
    return;
  }

  const target = resolveRoomTarget(user.timezone);
  const sender: RoomSender = { userId: user.id, handle, avatarUrl: user.avatarUrl, timezone: user.timezone ?? 'UTC' };

  // Same shared moderation as the socket path; a rejection leaves the flag false so the user can retry (D-08).
  const mod = checkTextModeration(content, { senderId: user.id, roomId: target.timezoneRoom });
  if (!mod.allowed) {
    res.status(422).json({ error: mod.reason ?? 'This message is not allowed.', code: 'moderation_rejected' });
    return;
  }

  const { mentionedUserIds, orderedMentions } = await resolveRoomMentions(content, target.zoneSlug);

  let msg: Awaited<ReturnType<typeof insertRoomMessage>> | null = null;
  try {
    msg = await db.transaction(async (tx) => {
      // First statement: atomic claim. A concurrent request re-evaluates after the row lock and gets 0 rows.
      const claimed = await tx
        .update(userProfiles)
        .set({ hasPostedInChat: true })
        .where(and(eq(userProfiles.userId, user.id), eq(userProfiles.hasPostedInChat, false)))
        .returning({ userId: userProfiles.userId });
      if (claimed.length === 0) return null;

      const inserted = await insertRoomMessage(tx, {
        content,
        senderId: user.id,
        roomId: target.timezoneRoom,
        mentionedUserIds,
        orderedMentions,
        replyToId: null,
        mediaUrls: [],
        attachments: [],
      });
      await tx.insert(userIntros).values({ userId: user.id, messageId: inserted.id, roomId: target.timezoneRoom });
      return inserted;
    });
  } catch (err) {
    if (isIntroUniqueViolation(err)) {
      res.status(409).json({ error: 'You have already introduced yourself.', code: 'already_posted' });
      return;
    }
    throw err;
  }

  if (!msg) {
    res.status(409).json({ error: 'You have already introduced yourself.', code: 'already_posted' });
    return;
  }

  // Never log the intro content.
  log.info({ event: 'intro_posted', userId: user.id, messageId: msg.id, roomId: target.timezoneRoom }, 'intro posted');

  try {
    await emitRoomMessage(io, { sender, target, msg, content, mentionedUserIds, orderedMentions, replyToId: null, mediaUrls: [], attachments: [] });
  } catch (err) {
    log.error({ err, userId: user.id }, '[intro] broadcast failed');
  }

  res.json({ ok: true, hasPostedInChat: true, message: { id: msg.id, roomId: target.timezoneRoom, createdAt: msg.createdAt } });

  // Phase 44 D-17: intros notify exactly like a normal room message (full zone fan-out).
  // Flip zoneFanout to false here to suppress the zone-wide step later.
  void notifyRoomMessage(io, { sender, target, messageId: msg.id, content, mediaUrls: [], mentionedUserIds, replyToSenderId: null }, { zoneFanout: true }).catch((err) => log.error({ err, userId: user.id }, '[intro] notify failed'));
});

export default router;
