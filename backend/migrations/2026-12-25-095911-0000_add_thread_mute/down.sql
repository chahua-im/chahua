DROP TRIGGER list_sync_thread_mute ON thread_user_states;
DROP FUNCTION capture_thread_mute_change();
ALTER TABLE thread_user_states DROP COLUMN muted;
