-- Single-character searches need an index even for a single Han character.
-- These arrays only select candidates. The search verifies order and graphemes.
CREATE INDEX idx_stickers_search_chars ON stickers USING gin (
    string_to_array(lower(name), NULL),
    string_to_array(emoji, NULL)
);
CREATE INDEX idx_stickers_emoji ON stickers (emoji) WHERE emoji IS NOT NULL;
