DO $$
BEGIN
    IF EXISTS (
        SELECT attachment_id FROM message_attachments
        GROUP BY attachment_id HAVING count(*) > 1
    ) THEN
        RAISE EXCEPTION 'Cannot restore single-message attachment ownership while attachments are shared';
    END IF;
END;
$$;
DROP TRIGGER list_sync_message_attachments_insert ON message_attachments;
DROP TRIGGER list_sync_message_attachments_update ON message_attachments;
DROP TRIGGER list_sync_message_attachments_delete ON message_attachments;
DROP TRIGGER list_sync_attachments_insert ON attachments;
DROP TRIGGER list_sync_attachments_update ON attachments;
DROP TRIGGER list_sync_attachments_delete ON attachments;
DROP FUNCTION capture_list_sync_attachment_changes();

CREATE TRIGGER list_sync_attachments_insert AFTER INSERT ON attachments
    REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION capture_list_sync_changes();
CREATE TRIGGER list_sync_attachments_update AFTER UPDATE ON attachments
    REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION capture_list_sync_changes();
CREATE TRIGGER list_sync_attachments_delete AFTER DELETE ON attachments
    REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION capture_list_sync_changes();

ALTER TABLE attachments
    ADD COLUMN message_id BIGINT REFERENCES messages(id),
    ADD COLUMN "order" SMALLINT NOT NULL DEFAULT 0;

UPDATE attachments AS a
SET message_id = ma.message_id, "order" = ma.position
FROM message_attachments AS ma
WHERE ma.attachment_id = a.id;

DROP TABLE message_attachments;

CREATE INDEX idx_attachments_message_id ON attachments(message_id);
CREATE INDEX idx_attachments_message_id_order_id ON attachments(message_id, "order", id);
