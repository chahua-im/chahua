-- The old list positions cannot be split into independent revision domains.
-- Force a fresh list baseline without resetting per-chat message history.
TRUNCATE list_sync_shared, list_sync_personal, list_sync_account;
ALTER TABLE list_sync_meta DROP COLUMN retained_after;
UPDATE list_sync_meta SET epoch = gen_random_uuid(), head = 0 WHERE singleton;
ALTER TABLE list_sync_account RENAME COLUMN seq TO head;
ALTER TABLE list_sync_account
    ALTER COLUMN head SET DEFAULT 0,
    ADD COLUMN reset_after BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN retained_after BIGINT NOT NULL DEFAULT 0;
ALTER TABLE list_sync_personal ADD COLUMN full_seq BIGINT NOT NULL DEFAULT 0;
ALTER TABLE list_sync_pending
    ADD COLUMN full_projection BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN receipt_changed BOOLEAN NOT NULL DEFAULT false;

-- Deferred triggers and an explicit last operation before commit share this
-- drain. Revisions remain transactional; no source writes belong after an
-- explicit call, since another flush would allocate another revision.
CREATE FUNCTION finalize_sync_pending()
RETURNS TABLE (account_uid INTEGER, personal_revision BIGINT)
LANGUAGE plpgsql AS $$
DECLARE
    current_txid BIGINT := txid_current();
    shared_revision BIGINT;
    chat BIGINT;
    next_seq BIGINT;
    message_recorded_at TIMESTAMPTZ;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM list_sync_pending p WHERE p.txid = current_txid)
       AND NOT EXISTS (SELECT 1 FROM message_sync_pending p WHERE p.txid = current_txid) THEN
        RETURN;
    END IF;

    -- Lock in order: shared head (only if needed), DM receipt policy by chat,
    -- personal heads by UID, then message heads by chat ID.
    IF EXISTS (
        SELECT 1 FROM list_sync_pending p
        WHERE p.txid = current_txid AND p.uid IS NULL AND p.chat_id IS NOT NULL
          AND (EXISTS (SELECT 1 FROM groups g WHERE g.id = p.chat_id)
               OR EXISTS (SELECT 1 FROM list_sync_shared s WHERE s.chat_id = p.chat_id))
    ) OR EXISTS (
        SELECT 1 FROM message_sync_pending p
        JOIN messages m ON m.id = p.message_id AND m.chat_id = p.chat_id
        WHERE p.txid = current_txid AND m.is_published
    ) THEN
        UPDATE list_sync_meta SET head = head + 1 WHERE singleton
        RETURNING head INTO shared_revision;

        -- Message changes (including reactions) can touch both the message's
        -- conversation and its own thread. Do not enqueue more trigger events.
        WITH shared_keys AS (
            SELECT p.chat_id, p.thread_root_id, p.identity
            FROM list_sync_pending p
            WHERE p.txid = current_txid AND p.uid IS NULL AND p.chat_id IS NOT NULL
            UNION ALL
            SELECT m.chat_id, scope.thread_root_id, false
            FROM message_sync_pending p
            JOIN messages m ON m.id = p.message_id AND m.chat_id = p.chat_id
            CROSS JOIN LATERAL (VALUES
                (COALESCE(m.reply_root_id, 0)),
                (CASE WHEN m.reply_root_id IS NULL AND m.has_thread THEN m.id END)
            ) AS scope(thread_root_id)
            WHERE p.txid = current_txid AND m.is_published AND scope.thread_root_id IS NOT NULL
        )
        INSERT INTO list_sync_shared (chat_id, thread_root_id, seq, identity_seq)
        SELECT p.chat_id, p.thread_root_id, shared_revision,
               CASE WHEN bool_or(p.identity) THEN shared_revision ELSE 0 END
        FROM shared_keys p JOIN groups g ON g.id = p.chat_id
        GROUP BY p.chat_id, p.thread_root_id
        ON CONFLICT (chat_id, thread_root_id) DO UPDATE
        SET seq = EXCLUDED.seq,
            identity_seq = GREATEST(list_sync_shared.identity_seq, EXCLUDED.identity_seq);

        DELETE FROM list_sync_shared s USING list_sync_pending p
        WHERE p.txid = current_txid AND p.uid IS NULL AND p.chat_id = s.chat_id
          AND NOT EXISTS (SELECT 1 FROM groups g WHERE g.id = s.chat_id);
    END IF;

    -- Serialize changes to receipt visibility (including membership and
    -- subscription) with the receipts themselves. Read policy in the NEXT
    -- statement so a grant that committed while waiting is visible. Otherwise
    -- a peer can consume the grant before a new receipt with no peer stamp.
    FOR chat IN
        SELECT DISTINCT p.chat_id
        FROM list_sync_pending p JOIN groups g ON g.id = p.chat_id
        WHERE p.txid = current_txid AND g.kind = 'dm'
          AND (p.receipt_changed OR p.identity OR p.full_projection)
        ORDER BY p.chat_id
    LOOP
        PERFORM pg_advisory_xact_lock(hashtextextended('list_sync_dm:' || chat, 0));
    END LOOP;

    IF EXISTS (SELECT 1 FROM list_sync_pending p WHERE p.txid = current_txid AND p.uid IS NOT NULL) THEN
        RETURN QUERY
        WITH personal_keys AS MATERIALIZED (
            SELECT p.uid, p.chat_id, p.thread_root_id, p.full_projection
            FROM list_sync_pending p WHERE p.txid = current_txid AND p.uid IS NOT NULL
            UNION ALL
            -- A cursor change can affect only the authorized peer. Check the
            -- final policy, membership, and the peer's thread subscription.
            -- The reader can share a thread receipt without subscribing.
            SELECT peer.uid, p.chat_id, p.thread_root_id, false
            FROM list_sync_pending p
            JOIN groups g ON g.id = p.chat_id AND g.kind = 'dm' AND p.uid IN (g.dm_uid1, g.dm_uid2)
            CROSS JOIN LATERAL (VALUES (CASE WHEN p.uid = g.dm_uid1 THEN g.dm_uid2 ELSE g.dm_uid1 END)) peer(uid)
            JOIN friendships f ON f.uid1 = g.dm_uid1 AND f.uid2 = g.dm_uid2
            JOIN group_membership reader ON reader.chat_id = g.id AND reader.uid = p.uid
            JOIN group_membership viewer ON viewer.chat_id = g.id AND viewer.uid = peer.uid
            LEFT JOIN user_extra first_user ON first_user.uid = g.dm_uid1
            LEFT JOIN user_extra second_user ON second_user.uid = g.dm_uid2
            WHERE p.txid = current_txid AND p.receipt_changed
              AND COALESCE(f.uid1_shares_read_receipts, first_user.read_receipt_visibility = 'friends', true)
              AND COALESCE(f.uid2_shares_read_receipts, second_user.read_receipt_visibility = 'friends', true)
              AND NOT EXISTS (
                  SELECT 1 FROM blocks b
                  WHERE (b.blocker_uid = g.dm_uid1 AND b.blocked_uid = g.dm_uid2)
                     OR (b.blocker_uid = g.dm_uid2 AND b.blocked_uid = g.dm_uid1)
              )
              AND (p.thread_root_id = 0 OR EXISTS (
                  SELECT 1 FROM thread_user_states ts
                  WHERE ts.chat_id = p.chat_id AND ts.thread_root_id = p.thread_root_id
                    AND ts.uid = peer.uid AND ts.subscribed
              ))
        ), accounts AS (
            INSERT INTO list_sync_account AS a (uid, head, reset_after)
            SELECT p.uid, 1, CASE WHEN bool_or(p.chat_id IS NULL) THEN 1 ELSE 0 END
            FROM personal_keys p GROUP BY p.uid ORDER BY p.uid
            ON CONFLICT (uid) DO UPDATE
            SET head = a.head + 1,
                reset_after = CASE WHEN EXCLUDED.reset_after > 0 THEN a.head + 1 ELSE a.reset_after END
            RETURNING a.uid, a.head, clock_timestamp() AS recorded_at
        ), stamped AS (
            INSERT INTO list_sync_personal (uid, chat_id, thread_root_id, seq, full_seq, removed, recorded_at)
            SELECT p.uid, p.chat_id, p.thread_root_id, a.head,
                   CASE WHEN bool_or(p.full_projection) THEN a.head ELSE 0 END,
                   NOT EXISTS (SELECT 1 FROM group_membership gm
                               WHERE gm.uid = p.uid AND gm.chat_id = p.chat_id)
                   OR (p.thread_root_id <> 0 AND NOT EXISTS (
                       SELECT 1 FROM thread_user_states ts
                       WHERE ts.uid = p.uid AND ts.chat_id = p.chat_id
                         AND ts.thread_root_id = p.thread_root_id AND ts.subscribed)),
                   a.recorded_at
            FROM personal_keys p JOIN accounts a USING (uid)
            WHERE p.chat_id IS NOT NULL
            GROUP BY p.uid, p.chat_id, p.thread_root_id, a.head, a.recorded_at
            ON CONFLICT (uid, chat_id, thread_root_id) DO UPDATE
            SET seq = EXCLUDED.seq,
                full_seq = GREATEST(list_sync_personal.full_seq, EXCLUDED.full_seq),
                removed = EXCLUDED.removed,
                recorded_at = EXCLUDED.recorded_at
        )
        SELECT a.uid, a.head FROM accounts a ORDER BY a.uid;
    END IF;

    FOR chat IN SELECT DISTINCT p.chat_id FROM message_sync_pending p
                WHERE p.txid = current_txid ORDER BY p.chat_id
    LOOP
        -- A physical group deletion also cascades its message history.
        IF EXISTS (SELECT 1 FROM groups g WHERE g.id = chat) THEN
            INSERT INTO message_sync_head (chat_id, head) VALUES (chat, 1)
            ON CONFLICT (chat_id) DO UPDATE SET head = message_sync_head.head + 1
            RETURNING head INTO next_seq;
            message_recorded_at := clock_timestamp();
            INSERT INTO message_sync_change (chat_id, seq, message_id, created, recorded_at)
            SELECT chat, next_seq, p.message_id, bool_or(p.created), message_recorded_at
            FROM message_sync_pending p
            WHERE p.txid = current_txid AND p.chat_id = chat GROUP BY p.message_id;
        END IF;
    END LOOP;

    DELETE FROM message_sync_pending WHERE txid = current_txid;
    DELETE FROM list_sync_pending WHERE txid = current_txid;
END;
$$;

-- Keep the existing constraint triggers and their deferral behavior.
CREATE OR REPLACE FUNCTION flush_sync_pending() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM finalize_sync_pending();
    RETURN NULL;
END;
$$;

-- The attachment and message-pending capture functions keep their existing
-- triggers. Only membership and thread state write personal cursor flags.
CREATE OR REPLACE FUNCTION capture_list_sync_changes() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
    old_sql TEXT;
    new_sql TEXT;
    body TEXT;
BEGIN
    old_sql := CASE WHEN TG_OP = 'INSERT' THEN format('SELECT * FROM %I WHERE false', TG_TABLE_NAME)
                    ELSE 'SELECT * FROM old_rows' END;
    new_sql := CASE WHEN TG_OP = 'DELETE' THEN format('SELECT * FROM %I WHERE false', TG_TABLE_NAME)
                    ELSE 'SELECT * FROM new_rows' END;
    CASE TG_TABLE_NAME
    WHEN 'messages' THEN
        -- Preserve the old root eligibility even if no row survives until flush.
        body := $q$
            WITH changed AS (
                SELECT o.id FROM o LEFT JOIN n USING (id)
                WHERE n.id IS NULL OR
                    ROW(o.chat_id,o.reply_root_id,o.is_published,o.message,o.metadata,o.deleted_at,o.updated_at,
                        o.has_attachments,o.sticker_id,o.system_kind,o.transcode_status,o.has_thread)
                    IS DISTINCT FROM
                    ROW(n.chat_id,n.reply_root_id,n.is_published,n.message,n.metadata,n.deleted_at,n.updated_at,
                        n.has_attachments,n.sticker_id,n.system_kind,n.transcode_status,n.has_thread)
            )
            INSERT INTO list_sync_pending (chat_id, thread_root_id)
            SELECT DISTINCT x.chat_id, x.root FROM (
                SELECT o.chat_id, COALESCE(o.reply_root_id, 0) AS root
                  FROM o JOIN changed USING (id) WHERE o.is_published
                UNION ALL
                SELECT o.chat_id, o.id FROM o JOIN changed USING (id)
                  WHERE o.is_published AND o.reply_root_id IS NULL AND o.has_thread
                UNION ALL
                SELECT n.chat_id, COALESCE(n.reply_root_id, 0) FROM n JOIN changed USING (id) WHERE n.is_published
                UNION ALL
                SELECT n.chat_id, n.id FROM n JOIN changed USING (id)
                  WHERE n.is_published AND n.reply_root_id IS NULL AND n.has_thread
            ) x$q$;
    WHEN 'groups' THEN
        body := $q$
            INSERT INTO list_sync_pending (chat_id, identity)
            SELECT COALESCE(o.id,n.id),
                   o.id IS NULL OR n.id IS NULL OR
                   ROW(o.name,o.avatar_image_id) IS DISTINCT FROM ROW(n.name,n.avatar_image_id)
            FROM o FULL JOIN n USING (id)
            WHERE o.id IS NULL OR n.id IS NULL OR
                  ROW(o.name,o.avatar_image_id,o.membership_message_visibility,o.last_message_id)
                  IS DISTINCT FROM
                  ROW(n.name,n.avatar_image_id,n.membership_message_visibility,n.last_message_id)$q$;
    WHEN 'media' THEN
        body := $q$
            INSERT INTO list_sync_pending (chat_id, identity)
            SELECT DISTINCT g.id, true FROM o JOIN n USING (id)
            JOIN groups g ON g.avatar_image_id = n.id
            WHERE ROW(o.deleted_at,o.storage_key) IS DISTINCT FROM ROW(n.deleted_at,n.storage_key)$q$;
    WHEN 'group_membership' THEN
        body := $q$
            WITH changed AS (
                SELECT COALESCE(o.uid,n.uid) uid, COALESCE(o.chat_id,n.chat_id) chat_id,
                       o.uid IS NULL OR n.uid IS NULL membership_changed,
                       ROW(o.role,o.archived,o.muted_until,o.mute_override) IS DISTINCT FROM
                           ROW(n.role,n.archived,n.muted_until,n.mute_override) settings_changed,
                       o.last_read_receipt_message_id IS DISTINCT FROM n.last_read_receipt_message_id receipt_changed
                FROM o FULL JOIN n USING (uid,chat_id)
                WHERE o.uid IS NULL OR n.uid IS NULL OR
                    ROW(o.role,o.last_read_message_id,o.archived,o.muted_until,o.mute_override,
                        o.last_reactions_read_at,o.last_read_receipt_message_id)
                    IS DISTINCT FROM
                    ROW(n.role,n.last_read_message_id,n.archived,n.muted_until,n.mute_override,
                        n.last_reactions_read_at,n.last_read_receipt_message_id)
            )
            INSERT INTO list_sync_pending (uid,chat_id,thread_root_id,full_projection,receipt_changed)
            SELECT uid,chat_id,0,membership_changed OR settings_changed,receipt_changed FROM changed
            UNION ALL
            SELECT c.uid,c.chat_id,t.thread_root_id,true,false FROM changed c
              JOIN thread_user_states t ON t.uid=c.uid AND t.chat_id=c.chat_id AND t.subscribed
              WHERE c.membership_changed$q$;
    WHEN 'thread_user_states' THEN
        body := $q$
            INSERT INTO list_sync_pending (uid,chat_id,thread_root_id,full_projection,receipt_changed)
            SELECT COALESCE(o.uid,n.uid),COALESCE(o.chat_id,n.chat_id),COALESCE(o.thread_root_id,n.thread_root_id),
                   CASE WHEN o.uid IS NULL THEN n.subscribed
                        WHEN n.uid IS NULL THEN o.subscribed
                        ELSE ROW(o.subscribed,o.subscribed_at,o.archived) IS DISTINCT FROM
                             ROW(n.subscribed,n.subscribed_at,n.archived) END,
                   o.last_read_receipt_message_id IS DISTINCT FROM n.last_read_receipt_message_id
            FROM o FULL JOIN n USING (uid,chat_id,thread_root_id)
            WHERE o.uid IS NULL OR n.uid IS NULL OR
                  ROW(o.subscribed,o.subscribed_at,o.archived,o.last_read_message_id,
                      o.last_reactions_read_at,o.last_read_receipt_message_id)
                  IS DISTINCT FROM
                  ROW(n.subscribed,n.subscribed_at,n.archived,n.last_read_message_id,
                      n.last_reactions_read_at,n.last_read_receipt_message_id)$q$;
    WHEN 'thread_meta' THEN
        body := $q$
            INSERT INTO list_sync_pending (chat_id,thread_root_id)
            SELECT COALESCE(o.chat_id,n.chat_id),COALESCE(o.thread_root_id,n.thread_root_id)
            FROM o FULL JOIN n USING (chat_id,thread_root_id)
            WHERE o.chat_id IS NULL OR n.chat_id IS NULL OR
                  ROW(o.reply_count,o.last_reply_at) IS DISTINCT FROM ROW(n.reply_count,n.last_reply_at)$q$;
    WHEN 'user_extra' THEN
        body := $q$
            WITH changed AS (
                SELECT COALESCE(o.uid,n.uid) uid,
                    ROW(COALESCE(o.show_membership_messages,true),COALESCE(o.mute_group_chats_by_default,false),
                        COALESCE(o.mute_direct_chats_by_default,false))
                    IS DISTINCT FROM
                    ROW(COALESCE(n.show_membership_messages,true),COALESCE(n.mute_group_chats_by_default,false),
                        COALESCE(n.mute_direct_chats_by_default,false)) account_changed,
                    COALESCE(o.read_receipt_visibility,'friends'::read_receipt_visibility)
                    IS DISTINCT FROM COALESCE(n.read_receipt_visibility,'friends'::read_receipt_visibility) receipt_changed
                FROM o FULL JOIN n USING (uid)
            )
            INSERT INTO list_sync_pending (uid,chat_id,identity)
            SELECT uid,NULL,false FROM changed WHERE account_changed
            UNION ALL
            SELECT NULL,g.id,true FROM changed c JOIN groups g
                ON g.kind='dm' AND (g.dm_uid1=c.uid OR g.dm_uid2=c.uid)
                WHERE c.receipt_changed$q$;
    WHEN 'friendships' THEN
        body := $q$
            WITH changed AS (
                SELECT COALESCE(o.uid1,n.uid1) uid1,COALESCE(o.uid2,n.uid2) uid2
                FROM o FULL JOIN n USING (uid1,uid2)
                WHERE o.uid1 IS NULL OR n.uid1 IS NULL OR
                    ROW(o.uid1_shares_read_receipts,o.uid2_shares_read_receipts)
                    IS DISTINCT FROM ROW(n.uid1_shares_read_receipts,n.uid2_shares_read_receipts)
            )
            INSERT INTO list_sync_pending (chat_id,identity)
            SELECT DISTINCT g.id,true FROM changed c JOIN groups g
              ON g.kind='dm' AND ((g.dm_uid1=c.uid1 AND g.dm_uid2=c.uid2)
                               OR (g.dm_uid1=c.uid2 AND g.dm_uid2=c.uid1))$q$;
    WHEN 'blocks' THEN
        body := $q$
            INSERT INTO list_sync_pending (chat_id,identity)
            SELECT DISTINCT g.id,true FROM (SELECT blocker_uid,blocked_uid FROM o UNION SELECT blocker_uid,blocked_uid FROM n) c
            JOIN groups g ON g.kind='dm' AND ((g.dm_uid1=c.blocker_uid AND g.dm_uid2=c.blocked_uid)
                                            OR (g.dm_uid1=c.blocked_uid AND g.dm_uid2=c.blocker_uid))$q$;
    WHEN 'message_mentions' THEN
        body := $q$
            WITH changed AS (
                SELECT o.chat_id old_chat,o.thread_root_id old_root,
                       n.chat_id new_chat,n.thread_root_id new_root
                FROM o FULL JOIN n USING (message_id,mentioned_uid)
                WHERE o.message_id IS NULL OR n.message_id IS NULL OR
                      ROW(o.chat_id,o.thread_root_id) IS DISTINCT FROM ROW(n.chat_id,n.thread_root_id)
            )
            INSERT INTO list_sync_pending (chat_id,thread_root_id)
            SELECT old_chat,COALESCE(old_root,0) FROM changed WHERE old_chat IS NOT NULL
            UNION
            SELECT new_chat,COALESCE(new_root,0) FROM changed WHERE new_chat IS NOT NULL$q$;
    WHEN 'stickers' THEN
        body := $q$
            WITH changed AS (SELECT n.id FROM o JOIN n USING (id) WHERE o.emoji IS DISTINCT FROM n.emoji)
            INSERT INTO list_sync_pending (chat_id,thread_root_id)
            SELECT DISTINCT m.chat_id,COALESCE(m.reply_root_id,0) FROM changed c JOIN messages m ON m.sticker_id=c.id
              WHERE m.is_published
            UNION
            SELECT DISTINCT m.chat_id,m.id FROM changed c JOIN messages m ON m.sticker_id=c.id
              WHERE m.is_published AND m.reply_root_id IS NULL AND m.has_thread$q$;
    ELSE
        RAISE EXCEPTION 'unexpected list sync source %', TG_TABLE_NAME;
    END CASE;
    body := btrim(body, E' \n\r\t');
    IF left(body, 5) = 'WITH ' THEN
        EXECUTE format('WITH o AS (%s), n AS (%s), %s', old_sql, new_sql, substr(body, 6));
    ELSE
        EXECUTE format('WITH o AS (%s), n AS (%s) %s', old_sql, new_sql, body);
    END IF;
    RETURN NULL;
END;
$$;
