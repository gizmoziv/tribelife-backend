-- Phase 44 (Chats intro gate) read-only checks A-G.
--
-- HUMAN-RUN only, never by an agent. Run AFTER migration 0048 is applied.
-- Paste the whole file as ONE block, on the direct port 25060 or the pool.
-- Read-only by construction: everything sits inside BEGIN READ ONLY ... COMMIT.
-- Never add a session-level SET statement (a SET leaked through the PgBouncer
-- pool once and broke production news ingestion).
--
-- Counting rule (identical to backfill-has-posted-in-chat.sql): a message counts
-- when it is not deleted, has kind 'user' (NULL treated as 'user'), and lives in
-- a room or in a group conversation. DMs (is_group NULL), system lines and
-- deleted messages never count.

BEGIN READ ONLY;

-- A. Column shape. EXPECT 1 row: has_posted_in_chat | boolean | NO | false
SELECT column_name, data_type, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'user_profiles' AND column_name = 'has_posted_in_chat';

-- B. Flag distribution. EXPECT before backfill #1: a single "false" row equal to all profiles.
--    After backfill #1: a "true" row (about N from check C, plus any intros) and a "false" row.
SELECT has_posted_in_chat, count(*) AS users FROM user_profiles GROUP BY 1 ORDER BY 1;

-- C. How many rows the backfill WILL set to true (unflagged users with at least one countable message).
--    Record N. EXPECT after backfill #1: 0.
SELECT count(*) AS backfill_will_flag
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

-- D. Messages with a NULL kind. EXPECT 0 (if more, the COALESCE is what keeps them counted).
SELECT count(*) AS null_kind_messages FROM messages WHERE kind IS NULL;

-- E. How many existing users would see the popup (flag-independent: valid before AND after backfill #1).
--    Reachable = onboarded, approved or ungated, not banned, not a seed account, no countable message.
--    EXPECT roughly 218 total / 39 active in 30d / 19 active in 7d (operator sizing on 2026-11-07, CONTEXT D-17).
SELECT
  count(*)                                                                AS would_see_popup,
  count(*) FILTER (WHERE up.last_active_at > now() - interval '30 days') AS of_which_active_30d,
  count(*) FILTER (WHERE up.last_active_at > now() - interval '7 days')  AS of_which_active_7d
FROM user_profiles up
JOIN users u ON u.id = up.user_id
WHERE up.accepted_terms_at IS NOT NULL
  AND left(up.handle, 6) <> '_temp_'
  AND (up.access_status IS NULL OR up.access_status = 'approved')
  AND u.banned_at IS NULL
  AND u.is_seed = false
  AND NOT EXISTS (
    SELECT 1
    FROM messages m
    LEFT JOIN conversations c ON c.id = m.conversation_id
    WHERE m.sender_id = up.user_id
      AND m.deleted_at IS NULL
      AND COALESCE(m.kind, 'user') = 'user'
      AND (m.room_id IS NOT NULL OR c.is_group = true)
  );

-- E2. Same reachable-user filter, but on the stored flag instead of the NOT EXISTS.
--     EXPECT E2 = E after backfill #1 (minus users who posted an intro since).
SELECT
  count(*)                                                                AS flag_false_would_see_popup,
  count(*) FILTER (WHERE up.last_active_at > now() - interval '30 days') AS of_which_active_30d,
  count(*) FILTER (WHERE up.last_active_at > now() - interval '7 days')  AS of_which_active_7d
FROM user_profiles up
JOIN users u ON u.id = up.user_id
WHERE up.accepted_terms_at IS NOT NULL
  AND left(up.handle, 6) <> '_temp_'
  AND (up.access_status IS NULL OR up.access_status = 'approved')
  AND u.banned_at IS NULL
  AND u.is_seed = false
  AND up.has_posted_in_chat = false;

-- F1. Intro log size. EXPECT 0 right after the migration; grows as users introduce themselves.
SELECT count(*) AS intros FROM user_intros;

-- F2. Newest 5 intros joined to their message. EXPECT kind 'user', room_matches true, deleted_at NULL.
SELECT ui.user_id, ui.room_id, ui.created_at, m.kind, m.room_id = ui.room_id AS room_matches, m.deleted_at
FROM user_intros ui
JOIN messages m ON m.id = ui.message_id
ORDER BY ui.created_at DESC
LIMIT 5;

-- G. Intro rows whose profile flag is still false. EXPECT 0 (D-11: the intro route flips the flag in the same transaction).
SELECT count(*) AS intro_without_flag
FROM user_intros ui
JOIN user_profiles up ON up.user_id = ui.user_id
WHERE up.has_posted_in_chat = false;

COMMIT;
