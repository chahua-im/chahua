-- Zero ranks (including future inserts) precede manually ranked rows and
-- use the original pin timestamp. Never overwrite a known pin timestamp.
UPDATE pinned_messages p SET pinned_at = m.created_at
FROM messages m WHERE p.pinned_at IS NULL AND p.message_id = m.id;

ALTER TABLE pinned_messages
    ADD COLUMN sort_order integer NOT NULL DEFAULT 0;
