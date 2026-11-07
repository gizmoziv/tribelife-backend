-- Phase 44 D-13 backfill: flag users who already posted so they are never shown the intro card.
--
-- HUMAN-RUN on the DIRECT port 25060 only. Never in a migration, never by an agent.
-- Run AFTER migration 0048 is applied. Do not paste any session-level SET statement.
--
-- Idempotent: it only ever sets true, and only where the flag is currently false.
-- Backfill #2 (after the MIN_CLIENT_VERSION bump) re-runs this same file.
--
-- Two-step on purpose: paste the whole file, then check that
--   1. "UPDATE N" equals check C (backfill_will_flag) from has-posted-in-chat-checks.sql run just before, and
--   2. still_unflagged_with_countable below is 0,
-- and only then type COMMIT; (otherwise ROLLBACK;) by hand.
-- This file contains no COMMIT, so `psql -f` would roll back at exit. Paste it into an interactive session.
--
-- updated_at is deliberately not touched (it carries profile-edit semantics).
-- Counting rule: not deleted, kind 'user' (NULL treated as 'user'), in a room or a group conversation.
-- DMs (is_group NULL), system lines and deleted messages never count.

BEGIN;

UPDATE user_profiles up SET has_posted_in_chat = true
WHERE up.has_posted_in_chat = false
  AND EXISTS (
    SELECT 1
    FROM messages m
    LEFT JOIN conversations c ON c.id = m.conversation_id
    WHERE m.sender_id = up.user_id
      AND m.deleted_at IS NULL
      AND COALESCE(m.kind, 'user') = 'user'
      AND (m.room_id IS NOT NULL OR c.is_group = true)
  );
-- EXPECT: UPDATE N  (N = check C; run #2 is a small number, possibly UPDATE 0)

-- In-transaction verification. EXPECT 0.
SELECT count(*) AS still_unflagged_with_countable
FROM user_profiles up
WHERE up.has_posted_in_chat = false
  AND EXISTS (
    SELECT 1
    FROM messages m
    LEFT JOIN conversations c ON c.id = m.conversation_id
    WHERE m.sender_id = up.user_id
      AND m.deleted_at IS NULL
      AND COALESCE(m.kind, 'user') = 'user'
      AND (m.room_id IS NOT NULL OR c.is_group = true)
  );

-- If UPDATE N matched check C and the count above is 0, type:  COMMIT;
-- Otherwise type:  ROLLBACK;  and report what you saw.
