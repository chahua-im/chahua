-- Update the transition-table filters for INSERT, DELETE and both sides of UPDATE.
DO $migration$
DECLARE
    definition text;
    source_alias text;
    source text;
    replacement text;
BEGIN
    definition := pg_get_functiondef('advance_chat_unread_revisions()'::regprocedure);
    FOREACH source_alias IN ARRAY ARRAY['', 'previous.', 'following.'] LOOP
        source := format('(%1$ssystem_kind IS NULL)', source_alias);
        replacement := format('(%1$ssystem_kind IS NULL OR %1$ssystem_kind NOT IN (''thread_started'', ''thread_revived''))', source_alias);
        IF strpos(definition, source) = 0 THEN
            RAISE EXCEPTION 'Unexpected advance_chat_unread_revisions definition';
        END IF;
        definition := replace(definition, source, replacement);
    END LOOP;
    EXECUTE definition;
END;
$migration$;
