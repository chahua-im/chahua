ALTER TABLE message_reactions
    ADD COLUMN chat_id BIGINT,
    ADD COLUMN thread_id BIGINT;

UPDATE message_reactions r
SET chat_id = m.chat_id, thread_id = m.reply_root_id
FROM messages m
WHERE m.id = r.message_id;

ALTER TABLE message_reactions ALTER COLUMN chat_id SET NOT NULL;

DROP INDEX idx_message_reactions_msg_user;
DROP INDEX idx_message_reactions_msg_emoji;
DROP INDEX idx_message_reactions_author_created;

CREATE INDEX idx_message_reactions_author_scope_created
    ON message_reactions (message_author_uid, chat_id, thread_id, created_at);
