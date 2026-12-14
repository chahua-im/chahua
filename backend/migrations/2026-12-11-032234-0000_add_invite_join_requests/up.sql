CREATE INDEX group_membership_admin_chat_uid ON group_membership (chat_id, uid) WHERE role = 'admin';

ALTER TABLE invites
    DROP CONSTRAINT invites_targeting_chk,
    ADD COLUMN eligibility_rule JSONB,
    ADD COLUMN requires_approval BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN approval_question TEXT;

UPDATE invites
SET invite_type = 'generic',
    eligibility_rule = jsonb_build_object(
        'version', 1,
        'rule', jsonb_build_object('type', 'chatMembership', 'chatId', required_chat_id::text)
    )
WHERE invite_type = 'membership';

DROP INDEX idx_invites_active_targeted_lookup;
ALTER TYPE invite_type RENAME TO old_invite_type;
CREATE TYPE invite_type AS ENUM ('generic', 'targeted');
ALTER TABLE invites ALTER COLUMN invite_type TYPE invite_type USING invite_type::text::invite_type;
DROP TYPE old_invite_type;

CREATE INDEX idx_invites_active_targeted_lookup
ON invites(chat_id, target_uid, created_at DESC, id DESC)
WHERE invite_type = 'targeted'
    AND target_uid IS NOT NULL
    AND revoked_at IS NULL
    AND used_at IS NULL;

ALTER TABLE invites
    DROP COLUMN required_chat_id,
    ADD CONSTRAINT invites_targeting_chk CHECK (
        (invite_type = 'generic' AND target_uid IS NULL)
        OR (invite_type = 'targeted' AND target_uid IS NOT NULL
            AND eligibility_rule IS NULL AND NOT requires_approval)
    ),
    ADD CONSTRAINT invites_eligibility_rule_chk CHECK (
        eligibility_rule IS NULL OR jsonb_typeof(eligibility_rule) = 'object'
    ),
    ADD CONSTRAINT invites_approval_question_chk CHECK (
        approval_question IS NULL OR
        (requires_approval AND char_length(approval_question) BETWEEN 1 AND 100)
    );

CREATE TYPE invite_join_request_status AS ENUM ('pending', 'approved', 'rejected', 'cancelled', 'joined');

CREATE TABLE invite_join_requests (
    id BIGINT PRIMARY KEY,
    invite_id BIGINT NOT NULL REFERENCES invites(id),
    chat_id BIGINT NOT NULL REFERENCES groups(id),
    applicant_uid INTEGER NOT NULL,
    status invite_join_request_status NOT NULL DEFAULT 'pending',
    created_at TIMESTAMPTZ NOT NULL,
    resolved_at TIMESTAMPTZ,
    reviewer_uid INTEGER,
    verification_question TEXT,
    verification_message TEXT,
    CHECK ((status = 'pending') = (resolved_at IS NULL)),
    CONSTRAINT invite_join_requests_verification_chk CHECK (
        (verification_message IS NULL OR char_length(verification_message) BETWEEN 1 AND 200)
        AND (verification_question IS NULL OR
            (verification_message IS NOT NULL AND char_length(verification_question) BETWEEN 1 AND 100))
    )
);

CREATE UNIQUE INDEX invite_join_requests_pending_applicant
    ON invite_join_requests (chat_id, applicant_uid) WHERE status = 'pending';
CREATE INDEX invite_join_requests_pending_chat
    ON invite_join_requests (chat_id, created_at DESC, id DESC) WHERE status = 'pending';
CREATE INDEX invite_join_requests_pending_invite
    ON invite_join_requests (invite_id) WHERE status = 'pending';
CREATE INDEX invite_join_requests_applicant_history
    ON invite_join_requests (chat_id, applicant_uid, created_at DESC, id DESC);
