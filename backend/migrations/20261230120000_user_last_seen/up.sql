ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen_at TEXT;

-- Approximate the value for existing users from the activity already recorded.
-- Consumed login links are included because logging out deletes the session row.
-- All timestamps share the same fixed-width UTC format, so they sort as text,
-- and GREATEST ignores NULLs.
UPDATE users u
SET last_seen_at = GREATEST(
    (SELECT MAX(s.created_at) FROM user_sessions s WHERE s.user_id = u.id),
    (SELECT MAX(l.consumed_at) FROM user_login_links l WHERE l.user_id = u.id),
    (SELECT MAX(p.updated_at) FROM user_music_track_playtime p WHERE p.user_id = u.id)
)
WHERE u.last_seen_at IS NULL;
