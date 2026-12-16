-- Keep the same statement-level transition tables and affected scopes as list sync.
CREATE FUNCTION capture_sticker_preview_changes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    WITH changed AS (
        SELECT n.id FROM old_rows o JOIN new_rows n USING (id)
        WHERE (o.emoji, o.name) IS DISTINCT FROM (n.emoji, n.name)
    )
    INSERT INTO list_sync_pending (chat_id, thread_root_id)
    SELECT m.chat_id, COALESCE(m.reply_root_id, 0) FROM changed c JOIN messages m ON m.sticker_id = c.id
    WHERE m.is_published
    UNION
    SELECT m.chat_id, m.id FROM changed c JOIN messages m ON m.sticker_id = c.id
    WHERE m.is_published AND m.reply_root_id IS NULL AND m.has_thread;
    RETURN NULL;
END;
$$;

CREATE OR REPLACE TRIGGER list_sync_stickers_update AFTER UPDATE ON stickers
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION capture_sticker_preview_changes();
