DROP INDEX idx_thread_meta_chat_active_until;
ALTER TABLE thread_meta DROP COLUMN active_window, DROP COLUMN warm_until, DROP COLUMN hot_until;
