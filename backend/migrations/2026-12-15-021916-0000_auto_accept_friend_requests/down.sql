-- Older servers must never interpret automatic acceptance as consent to future requests.
ALTER TABLE user_extra DROP CONSTRAINT user_extra_friend_verification_chk,
    ALTER COLUMN verification_mode DROP DEFAULT;
ALTER TYPE friend_add_verification_mode RENAME TO friend_add_verification_mode_new;
CREATE TYPE friend_add_verification_mode AS ENUM ('direct', 'need_message', 'forbid', 'question');
ALTER TABLE user_extra ALTER COLUMN verification_mode TYPE friend_add_verification_mode
    USING (CASE WHEN verification_mode = 'auto_accept' THEN 'direct'
                ELSE verification_mode::text END)::friend_add_verification_mode;
DROP TYPE friend_add_verification_mode_new;
ALTER TABLE user_extra ALTER COLUMN verification_mode SET DEFAULT 'direct',
    ADD CONSTRAINT user_extra_friend_verification_chk CHECK (
        (verification_mode = 'question' AND verification_question IS NOT NULL
            AND btrim(verification_question) <> '')
        OR (verification_mode <> 'question' AND verification_question IS NULL)
    );

-- Keep the unused enum label to avoid rebuilding messages and its partial indexes.
UPDATE messages SET system_kind = 'unknown' WHERE system_kind = 'friend_request_auto_accepted';
