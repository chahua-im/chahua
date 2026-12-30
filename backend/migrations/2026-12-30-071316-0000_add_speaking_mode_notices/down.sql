-- Keep the PostgreSQL enum labels, but make existing notices readable by older servers.
UPDATE messages SET system_kind = 'unknown'
WHERE system_kind IN ('group_speaking_mode_changed', 'member_speaking_mode_changed');
