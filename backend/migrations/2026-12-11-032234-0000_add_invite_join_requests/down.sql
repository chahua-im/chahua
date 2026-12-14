DROP INDEX group_membership_admin_chat_uid;

DROP TABLE invite_join_requests;
DROP TYPE invite_join_request_status;

ALTER TABLE invites
    DROP CONSTRAINT invites_targeting_chk,
    DROP CONSTRAINT invites_eligibility_rule_chk,
    ADD COLUMN required_chat_id BIGINT REFERENCES groups(id);

DROP INDEX idx_invites_active_targeted_lookup;
ALTER TYPE invite_type RENAME TO old_invite_type;
CREATE TYPE invite_type AS ENUM ('generic', 'targeted', 'membership');
ALTER TABLE invites ALTER COLUMN invite_type TYPE invite_type USING invite_type::text::invite_type;
DROP TYPE old_invite_type;

CREATE INDEX idx_invites_active_targeted_lookup
ON invites(chat_id, target_uid, created_at DESC, id DESC)
WHERE invite_type = 'targeted'
    AND target_uid IS NOT NULL
    AND revoked_at IS NULL
    AND used_at IS NULL;

UPDATE invites
SET required_chat_id = source_chat.id
FROM groups AS source_chat
WHERE eligibility_rule #>> '{rule,chatId}' = source_chat.id::text
  AND eligibility_rule = jsonb_build_object(
      'version', 1,
      'rule', jsonb_build_object('type', 'chatMembership', 'chatId', source_chat.id::text)
  );

-- Revoke links whose full rule cannot be enforced by the older server.
UPDATE invites SET revoked_at = NOW()
WHERE revoked_at IS NULL
  AND (requires_approval OR (eligibility_rule IS NOT NULL AND required_chat_id IS NULL));

UPDATE invites SET invite_type = 'membership'
WHERE invite_type = 'generic' AND required_chat_id IS NOT NULL;

ALTER TABLE invites
    DROP COLUMN eligibility_rule,
    DROP COLUMN approval_question,
    DROP COLUMN requires_approval,
    ADD CONSTRAINT invites_targeting_chk CHECK (
        (invite_type = 'generic' AND target_uid IS NULL AND required_chat_id IS NULL)
        OR (invite_type = 'targeted' AND target_uid IS NOT NULL AND required_chat_id IS NULL)
        OR (invite_type = 'membership' AND target_uid IS NULL AND required_chat_id IS NOT NULL)
    );
