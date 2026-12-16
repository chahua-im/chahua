-- Refuse a lossy downgrade. Restore a pre-migration backup in these cases.
DO $$ BEGIN
 IF EXISTS (SELECT FROM sticker_packs WHERE deleted_at IS NOT NULL) OR
    EXISTS (SELECT FROM stickers WHERE emoji IS NULL OR length(emoji) > 32 OR name - 'zh-CN' <> '{}'::jsonb) THEN
   RAISE EXCEPTION 'Cannot represent deleted packs, incompatible emoji or translations in legacy schema';
 END IF;
END $$;
CREATE TABLE sticker_pack_stickers (
  pack_id bigint NOT NULL REFERENCES sticker_packs(id) ON DELETE CASCADE,
  sticker_id bigint NOT NULL REFERENCES stickers(id),
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(pack_id, sticker_id)
);
INSERT INTO sticker_pack_stickers SELECT pack_id,id,created_at FROM stickers WHERE pack_id IS NOT NULL;
CREATE INDEX idx_sticker_pack_stickers_sticker_pack ON sticker_pack_stickers(sticker_id,pack_id);
CREATE INDEX idx_sticker_pack_stickers_pack_id_added_at ON sticker_pack_stickers(pack_id,added_at,sticker_id);
ALTER TABLE stickers DROP COLUMN pack_id, ADD COLUMN description text, ALTER COLUMN emoji TYPE varchar(32), ALTER COLUMN emoji SET NOT NULL,
  ALTER COLUMN name TYPE varchar(255) USING name->>'zh-CN';
ALTER TABLE sticker_packs DROP COLUMN deleted_at;
