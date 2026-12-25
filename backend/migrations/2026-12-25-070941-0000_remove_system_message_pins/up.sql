DELETE FROM pinned_messages AS pin
USING messages AS target
WHERE target.id = pin.message_id AND target.message_type = 'system';
