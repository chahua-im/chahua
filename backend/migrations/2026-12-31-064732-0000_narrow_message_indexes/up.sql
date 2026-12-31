-- Build replacements before DROP INDEX takes an exclusive table lock.
CREATE INDEX idx_messages_unread_visible_new
    ON messages (chat_id, id DESC)
    WHERE deleted_at IS NULL AND is_published AND reply_root_id IS NULL
      AND system_kind IS NULL;

-- History includes system replies. Unread counts can filter them in the index.
CREATE INDEX idx_messages_thread_reply_stats_new
    ON messages (reply_root_id, id DESC) INCLUDE (system_kind)
    WHERE deleted_at IS NULL AND is_published AND reply_root_id IS NOT NULL;

CREATE INDEX idx_messages_thread_participants_new
    ON messages (reply_root_id, sender_uid)
    WHERE deleted_at IS NULL AND is_published AND reply_root_id IS NOT NULL;

-- Topic activity includes recalled replies. Foreign key checks need all replies.
CREATE INDEX idx_messages_chat_reply_root_created_new
    ON messages (chat_id, reply_root_id, created_at)
    WHERE reply_root_id IS NOT NULL;

CREATE INDEX idx_messages_reply_root_id_new
    ON messages (reply_root_id)
    WHERE reply_root_id IS NOT NULL;

DROP INDEX idx_messages_unread_visible, idx_messages_thread_reply_stats,
    idx_messages_thread_participants, idx_messages_chat_reply_root_created,
    idx_messages_reply_root_id;
ALTER INDEX idx_messages_unread_visible_new RENAME TO idx_messages_unread_visible;
ALTER INDEX idx_messages_thread_reply_stats_new RENAME TO idx_messages_thread_reply_stats;
ALTER INDEX idx_messages_thread_participants_new RENAME TO idx_messages_thread_participants;
ALTER INDEX idx_messages_chat_reply_root_created_new RENAME TO idx_messages_chat_reply_root_created;
ALTER INDEX idx_messages_reply_root_id_new RENAME TO idx_messages_reply_root_id;

-- Left prefixes of list_sync_membership_uid_chat_idx and thread_subscriptions_pkey.
DROP INDEX idx_group_membership_uid, idx_thread_subs_thread;
