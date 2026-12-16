CREATE OR REPLACE TRIGGER list_sync_stickers_update AFTER UPDATE ON stickers
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION capture_list_sync_changes();

DROP FUNCTION capture_sticker_preview_changes();
