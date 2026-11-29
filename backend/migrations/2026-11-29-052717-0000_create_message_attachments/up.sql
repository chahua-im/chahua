CREATE TABLE message_attachments (
    message_id BIGINT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    attachment_id BIGINT NOT NULL REFERENCES attachments(id),
    position SMALLINT NOT NULL CHECK (position >= 0),
    PRIMARY KEY (message_id, position),
    UNIQUE (attachment_id, message_id)
);

INSERT INTO message_attachments (message_id, attachment_id, position)
SELECT message_id, id,
       (row_number() OVER (PARTITION BY message_id ORDER BY "order", id) - 1)::SMALLINT
FROM attachments
WHERE message_id IS NOT NULL;

ALTER TABLE attachments DROP COLUMN message_id, DROP COLUMN "order";
-- The original capture function still handles the other list dependencies.
-- Attachment metadata now affects every message linked to that attachment.
CREATE FUNCTION capture_list_sync_attachment_changes() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
    old_sql TEXT;
    new_sql TEXT;
    affected_sql TEXT;
BEGIN
    old_sql := CASE WHEN TG_OP = 'INSERT' THEN format('SELECT * FROM %I WHERE false', TG_TABLE_NAME)
                    ELSE 'SELECT * FROM old_rows' END;
    new_sql := CASE WHEN TG_OP = 'DELETE' THEN format('SELECT * FROM %I WHERE false', TG_TABLE_NAME)
                    ELSE 'SELECT * FROM new_rows' END;
    IF TG_TABLE_NAME = 'attachments' THEN
        affected_sql := $q$
            SELECT ma.message_id FROM (
                SELECT COALESCE(o.id, n.id) id
                FROM o FULL JOIN n USING (id)
                WHERE o.id IS NULL OR n.id IS NULL OR
                    ROW(o.kind, o.deleted_at) IS DISTINCT FROM ROW(n.kind, n.deleted_at)
            ) changed JOIN message_attachments ma ON ma.attachment_id = changed.id$q$;
    ELSE
        affected_sql := $q$
            SELECT message_id FROM o
            UNION SELECT message_id FROM n$q$;
    END IF;
    EXECUTE format($q$
        WITH o AS (%s), n AS (%s), affected AS (%s)
        INSERT INTO list_sync_pending (chat_id, thread_root_id)
        SELECT DISTINCT m.chat_id, COALESCE(m.reply_root_id, 0)
        FROM affected a JOIN messages m ON m.id = a.message_id
        WHERE m.is_published
        UNION
        SELECT DISTINCT m.chat_id, m.id
        FROM affected a JOIN messages m ON m.id = a.message_id
        WHERE m.is_published AND m.reply_root_id IS NULL AND m.has_thread$q$,
        old_sql, new_sql, affected_sql);
    RETURN NULL;
END;
$$;

DROP TRIGGER list_sync_attachments_insert ON attachments;
DROP TRIGGER list_sync_attachments_update ON attachments;
DROP TRIGGER list_sync_attachments_delete ON attachments;

DO $$
DECLARE
    source TEXT;
    operation TEXT;
    transition TEXT;
BEGIN
    FOREACH source IN ARRAY ARRAY['attachments', 'message_attachments'] LOOP
        FOREACH operation IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE'] LOOP
            transition := CASE operation
                WHEN 'INSERT' THEN 'NEW TABLE AS new_rows'
                WHEN 'DELETE' THEN 'OLD TABLE AS old_rows'
                ELSE 'OLD TABLE AS old_rows NEW TABLE AS new_rows' END;
            EXECUTE format('CREATE TRIGGER %I AFTER %s ON %I REFERENCING %s FOR EACH STATEMENT EXECUTE FUNCTION capture_list_sync_attachment_changes()',
                           'list_sync_' || source || '_' || lower(operation), operation, source, transition);
        END LOOP;
    END LOOP;
END;
$$;
