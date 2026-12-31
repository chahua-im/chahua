CREATE INDEX idx_messages_unread_visible_old
    ON messages (chat_id, id DESC)
    WHERE deleted_at IS NULL AND is_published = true AND reply_root_id IS NULL;

CREATE INDEX idx_messages_thread_reply_stats_old
    ON messages (reply_root_id, id DESC)
    WHERE deleted_at IS NULL AND is_published = true;

CREATE INDEX idx_messages_thread_participants_old
    ON messages (reply_root_id, sender_uid)
    WHERE deleted_at IS NULL AND is_published = true;

CREATE INDEX idx_messages_chat_reply_root_created_old
    ON messages (chat_id, reply_root_id, created_at);

CREATE INDEX idx_messages_reply_root_id_old ON messages (reply_root_id);

CREATE INDEX idx_group_membership_uid ON group_membership (uid);
CREATE INDEX idx_thread_subs_thread ON thread_user_states (chat_id, thread_root_id);

DROP INDEX idx_messages_unread_visible, idx_messages_thread_reply_stats,
    idx_messages_thread_participants, idx_messages_chat_reply_root_created,
    idx_messages_reply_root_id;
ALTER INDEX idx_messages_unread_visible_old RENAME TO idx_messages_unread_visible;
ALTER INDEX idx_messages_thread_reply_stats_old RENAME TO idx_messages_thread_reply_stats;
ALTER INDEX idx_messages_thread_participants_old RENAME TO idx_messages_thread_participants;
ALTER INDEX idx_messages_chat_reply_root_created_old RENAME TO idx_messages_chat_reply_root_created;
ALTER INDEX idx_messages_reply_root_id_old RENAME TO idx_messages_reply_root_id;
