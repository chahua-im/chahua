-- Never guess authorship or discard a conflicting caption.
DO $$ BEGIN
  IF EXISTS (SELECT sticker_id FROM sticker_pack_stickers GROUP BY sticker_id HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'Resolve shared stickers with independent IDs before migrating';
  END IF;
  IF EXISTS (SELECT FROM stickers WHERE nullif(trim(description), '') IS NOT NULL AND
      (length(trim(description)) > 255 OR (nullif(trim(name),'') IS NOT NULL AND trim(name) <> trim(description)))) THEN
    RAISE EXCEPTION 'Review conflicting or oversized sticker captions before migrating';
  END IF;
END $$;
ALTER TABLE sticker_packs ADD COLUMN deleted_at timestamptz;
ALTER TABLE stickers ADD COLUMN pack_id bigint REFERENCES sticker_packs(id),
  ALTER COLUMN emoji TYPE text,
  ALTER COLUMN emoji DROP NOT NULL,
  ALTER COLUMN name TYPE jsonb USING CASE WHEN coalesce(nullif(trim(name),''),nullif(trim(description),'')) IS NOT NULL
    THEN jsonb_build_object('zh-CN',coalesce(nullif(trim(name),''),nullif(trim(description),''))) END;
UPDATE stickers s SET pack_id = p.pack_id FROM sticker_pack_stickers p WHERE p.sticker_id = s.id;
ALTER TABLE stickers DROP COLUMN description;
CREATE INDEX idx_stickers_pack_created ON stickers(pack_id, created_at, id);
DROP TABLE sticker_pack_stickers;
