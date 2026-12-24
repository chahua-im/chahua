-- A pin notice could previously supply last_reply_at during reconciliation.
-- Probe the existing (chat_id, reply_root_id, created_at) index once per topic.
WITH latest AS MATERIALIZED (
    SELECT t.chat_id, t.thread_root_id, (
        SELECT m.created_at FROM messages m
        WHERE m.chat_id = t.chat_id AND m.reply_root_id = t.thread_root_id
          AND m.is_published AND m.deleted_at IS NULL AND m.message_type <> 'system'
        ORDER BY m.created_at DESC LIMIT 1
    ) AS replied_at
    FROM thread_meta t WHERE t.reply_count > 0
)
UPDATE thread_meta t SET last_reply_at = l.replied_at
FROM latest l
WHERE (t.chat_id, t.thread_root_id) = (l.chat_id, l.thread_root_id)
  AND t.last_reply_at IS DISTINCT FROM l.replied_at;

CREATE INDEX idx_thread_meta_chat_recent
    ON thread_meta (chat_id, last_reply_at DESC, thread_root_id DESC);
CREATE INDEX idx_thread_meta_chat_replies
    ON thread_meta (chat_id, reply_count DESC, thread_root_id DESC);
