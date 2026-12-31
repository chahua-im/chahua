-- Update list eligibility and thread root invalidations in the installed sync
-- functions. Validate each fragment before replacing it.
DO $migration$
DECLARE
    eligible constant text := ' AND %1$I.system_kind IS NULL';
    definition text;
    source_alias text;
    replacement text;
    source text;
    old_settings text;
    mute_settings text;
BEGIN
    definition := pg_get_functiondef('capture_list_sync_changes()'::regprocedure);
    FOREACH source_alias IN ARRAY ARRAY['o','n'] LOOP
        replacement := format('WHERE %I.is_published', source_alias);
        source := replacement || format(eligible, source_alias);
        old_settings := format('ROW(COALESCE(%1$I.show_membership_messages,true),COALESCE(%1$I.mute_group_chats_by_default,false)', source_alias);
        mute_settings := format('ROW(COALESCE(%I.mute_group_chats_by_default,false)', source_alias);
        IF strpos(definition, source) = 0 OR strpos(definition, mute_settings) = 0 THEN
            RAISE EXCEPTION 'Unexpected capture_list_sync_changes definition';
        END IF;
        definition := replace(definition, source, replacement);
        definition := replace(definition, mute_settings, old_settings);
    END LOOP;
    EXECUTE definition;

    -- Restore both the shared-head check and the final set of shared keys.
    definition := pg_get_functiondef('finalize_sync_pending()'::regprocedure);
    replacement := 'WHERE p.txid = current_txid AND m.is_published';
    source := replacement || format(eligible, 'm');
    IF strpos(definition, source) = 0 THEN
        RAISE EXCEPTION 'Unexpected finalize_sync_pending definition';
    END IF;
    EXECUTE replace(definition, source, replacement);

    -- Restore root updates on all thread messages.
    -- Keep one array element per message so the parallel arrays stay aligned.
    definition := pg_get_functiondef('record_message_sync_changes()'::regprocedure);
    FOREACH source_alias IN ARRAY ARRAY['', 'n.'] LOOP
        source := format('array_agg(CASE WHEN %1$ssystem_kind IS NULL THEN %1$sreply_root_id END) AS roots', source_alias);
        replacement := format('array_agg(%1$sreply_root_id) AS roots', source_alias);
        IF strpos(definition, source) = 0 THEN
            RAISE EXCEPTION 'Unexpected record_message_sync_changes definition';
        END IF;
        definition := replace(definition, source, replacement);
    END LOOP;
    EXECUTE definition;
END;
$migration$;

UPDATE group_membership AS gm
SET joined_at = g.created_at
FROM groups AS g
WHERE g.kind = 'dm' AND gm.chat_id = g.id AND gm.joined_at <> g.created_at;

-- One indexed lookup per chat supplies both the preview and its timestamp.
WITH latest AS MATERIALIZED (
    SELECT g.id, g.kind, m.id AS message_id, m.created_at AS message_at
    FROM groups g LEFT JOIN LATERAL (
        SELECT m.id, m.created_at FROM messages m
        WHERE m.chat_id = g.id AND m.is_published AND m.reply_root_id IS NULL
          AND m.deleted_at IS NULL AND (m.system_kind IS NULL OR m.system_kind NOT IN ('thread_started','thread_revived'))
        ORDER BY m.id DESC LIMIT 1
    ) m ON true
), changed AS (
    UPDATE groups g SET last_message_id = l.message_id, last_message_at = l.message_at
    FROM latest l WHERE g.id = l.id
      AND (g.last_message_id, g.last_message_at) IS DISTINCT FROM (l.message_id, l.message_at)
    RETURNING g.id
)
-- Refresh changed previews, viewer-specific ordering and unread counts even
-- when a newer ordinary message still supplies the preview.
INSERT INTO list_sync_pending (chat_id, thread_root_id)
SELECT id, 0 FROM changed
UNION
SELECT gm.chat_id, 0 FROM group_membership gm JOIN latest g ON g.id = gm.chat_id
WHERE g.message_at IS NULL OR gm.joined_at > g.message_at OR g.kind = 'dm'
UNION
SELECT chat_id, COALESCE(reply_root_id, 0) FROM messages
WHERE is_published AND deleted_at IS NULL
  AND system_kind NOT IN ('thread_started','thread_revived');

CREATE INDEX membership_order_original ON group_membership
    (uid, archived, chat_id, last_read_message_id, muted_until);
DROP INDEX idx_group_membership_uid_chat_last_read;
ALTER INDEX membership_order_original RENAME TO idx_group_membership_uid_chat_last_read;
