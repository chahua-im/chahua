ALTER TABLE thread_meta
    ADD COLUMN active_window tstzrange,
    ADD COLUMN warm_until timestamptz,
    ADD COLUMN hot_until timestamptz;

-- Only recent, published replies can contribute at rollout. A late audio
-- publication can leave thread_meta.last_reply_at older than other replies.
WITH authors AS (
    SELECT m.chat_id, m.reply_root_id, m.sender_uid, max(m.created_at) AS latest
    FROM messages m JOIN groups g ON g.id = m.chat_id
    WHERE g.kind = 'group' AND m.reply_root_id IS NOT NULL
      AND m.is_published AND m.message_type <> 'system'
      AND m.created_at > now() - interval '30 minutes'
    GROUP BY m.chat_id, m.reply_root_id, m.sender_uid
), recent AS (
    SELECT chat_id, reply_root_id, array_agg(latest ORDER BY latest DESC) AS times
    FROM authors GROUP BY chat_id, reply_root_id
)
UPDATE thread_meta t
-- Keep the actual reply time independent of the surviving reply count.
SET active_window = tstzrange(r.times[1], r.times[1] + interval '1 microsecond' * CASE
        WHEN t.reply_count <= 10 THEN 300000000
        WHEN t.reply_count <= 100 THEN 300000000 + (t.reply_count - 10) * 600000000 / 90
        WHEN t.reply_count < 500 THEN 900000000 + (t.reply_count - 100) * 2250000
        ELSE 1800000000 END),
    warm_until = r.times[3] + interval '5 minutes',
    hot_until = r.times[6] + interval '5 minutes'
FROM recent r
WHERE t.chat_id = r.chat_id AND t.thread_root_id = r.reply_root_id AND t.reply_count > 0;

CREATE INDEX idx_thread_meta_chat_active_until ON thread_meta(chat_id, upper(active_window) DESC);
