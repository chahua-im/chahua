ALTER TABLE thread_user_states ADD COLUMN muted BOOLEAN NOT NULL DEFAULT false;

-- Inserts and removals already produce list changes. A preference-only update
-- needs a full personal row, even when the effective mute stays on in archive.
CREATE FUNCTION capture_thread_mute_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO list_sync_pending (uid, chat_id, thread_root_id, full_projection)
    VALUES (NEW.uid, NEW.chat_id, NEW.thread_root_id, true);
    RETURN NULL;
END;
$$;

CREATE TRIGGER list_sync_thread_mute
AFTER UPDATE OF muted ON thread_user_states
FOR EACH ROW WHEN (OLD.muted IS DISTINCT FROM NEW.muted)
EXECUTE FUNCTION capture_thread_mute_change();
