ALTER TABLE message_reactions
    DROP COLUMN thread_id,
    DROP COLUMN chat_id;

CREATE INDEX idx_message_reactions_msg_user
    ON message_reactions (message_id, user_uid);
CREATE INDEX idx_message_reactions_msg_emoji
    ON message_reactions (message_id, emoji);
CREATE INDEX idx_message_reactions_author_created
    ON message_reactions (message_author_uid, created_at);
