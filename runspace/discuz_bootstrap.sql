-- Idempotent local development bootstrap for the Discuz schema tables.
CREATE SCHEMA IF NOT EXISTS discuz;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_collation c
        JOIN pg_namespace n ON n.oid = c.collnamespace
        WHERE n.nspname = 'discuz'
          AND c.collname = 'discuz_unicode_ci'
    ) THEN
        CREATE COLLATION discuz.discuz_unicode_ci (
            PROVIDER = icu,
            LOCALE = 'en-u-ks-level1',
            DETERMINISTIC = false
        );
    END IF;
END
$$;

CREATE TABLE IF NOT EXISTS discuz.common_member (
    uid integer NOT NULL,
    email character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    loginname character varying(50) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    username character varying(50) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    "password" character varying(32) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    secmobicc character varying(3) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    secmobile character varying(12) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    status integer DEFAULT 0 NOT NULL,
    emailstatus integer DEFAULT 0 NOT NULL,
    avatarstatus integer DEFAULT 0 NOT NULL,
    secmobilestatus integer DEFAULT 0 NOT NULL,
    adminid integer DEFAULT 0 NOT NULL,
    groupid integer DEFAULT 0 NOT NULL,
    groupexpiry bigint DEFAULT 0 NOT NULL,
    extgroupids character varying(20) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    regdate bigint DEFAULT 0 NOT NULL,
    credits integer DEFAULT 0 NOT NULL,
    notifysound integer DEFAULT 0 NOT NULL,
    timeoffset character varying(4) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    newpm integer DEFAULT 0 NOT NULL,
    newprompt integer DEFAULT 0 NOT NULL,
    accessmasks integer DEFAULT 0 NOT NULL,
    allowadmincp integer DEFAULT 0 NOT NULL,
    onlyacceptfriendpm integer DEFAULT 0 NOT NULL,
    conisbind integer DEFAULT 0 NOT NULL,
    "freeze" integer DEFAULT 0 NOT NULL,
    search_source text COLLATE "C",
    search_pieces text[] COLLATE discuz.discuz_unicode_ci,
    CONSTRAINT pk_common_member PRIMARY KEY (uid),
    CONSTRAINT ck_common_member_accessmasks CHECK (accessmasks >= -128 AND accessmasks <= 127),
    CONSTRAINT ck_common_member_adminid CHECK (adminid >= -128 AND adminid <= 127),
    CONSTRAINT ck_common_member_allowadmincp CHECK (allowadmincp >= -128 AND allowadmincp <= 127),
    CONSTRAINT ck_common_member_avatarstatus CHECK (avatarstatus >= -128 AND avatarstatus <= 127),
    CONSTRAINT ck_common_member_conisbind CHECK (conisbind >= -128 AND conisbind <= 127),
    CONSTRAINT ck_common_member_credits CHECK (credits >= -2147483648 AND credits <= 2147483647),
    CONSTRAINT ck_common_member_emailstatus CHECK (emailstatus >= -128 AND emailstatus <= 127),
    CONSTRAINT ck_common_member_freeze CHECK ("freeze" >= -128 AND "freeze" <= 127),
    CONSTRAINT ck_common_member_groupexpiry CHECK (groupexpiry >= 0 AND groupexpiry <= '4294967295'::bigint),
    CONSTRAINT ck_common_member_groupid CHECK (groupid >= 0 AND groupid <= 65535),
    CONSTRAINT ck_common_member_newpm CHECK (newpm >= 0 AND newpm <= 65535),
    CONSTRAINT ck_common_member_newprompt CHECK (newprompt >= 0 AND newprompt <= 65535),
    CONSTRAINT ck_common_member_notifysound CHECK (notifysound >= -128 AND notifysound <= 127),
    CONSTRAINT ck_common_member_onlyacceptfriendpm CHECK (onlyacceptfriendpm >= -128 AND onlyacceptfriendpm <= 127),
    CONSTRAINT ck_common_member_regdate CHECK (regdate >= 0 AND regdate <= '4294967295'::bigint),
    CONSTRAINT ck_common_member_secmobilestatus CHECK (secmobilestatus >= -128 AND secmobilestatus <= 127),
    CONSTRAINT ck_common_member_status CHECK (status >= -128 AND status <= 127),
    CONSTRAINT ck_common_member_uid CHECK (uid >= 0 AND uid <= 16777215)
);
CREATE INDEX IF NOT EXISTS ix_common_member_admin_uid
    ON discuz.common_member USING btree (uid)
    WHERE ((adminid = 1) OR (groupid = 1));
CREATE INDEX IF NOT EXISTS ix_common_member_admincp_uid
    ON discuz.common_member USING btree (uid)
    WHERE (allowadmincp > 0);
CREATE INDEX IF NOT EXISTS ix_common_member_conisbind
    ON discuz.common_member USING btree (conisbind);
CREATE INDEX IF NOT EXISTS ix_common_member_credits_uid
    ON discuz.common_member USING btree (credits DESC, uid);
CREATE INDEX IF NOT EXISTS ix_common_member_email
    ON discuz.common_member USING btree ("left"((email)::text, 40));
CREATE INDEX IF NOT EXISTS ix_common_member_email_trimmed
    ON discuz.common_member USING btree (rtrim((email)::text, ' '::text));
CREATE INDEX IF NOT EXISTS ix_common_member_groupid
    ON discuz.common_member USING btree (groupid);
CREATE UNIQUE INDEX IF NOT EXISTS ix_common_member_loginname
    ON discuz.common_member USING btree (loginname);
CREATE INDEX IF NOT EXISTS ix_common_member_regdate
    ON discuz.common_member USING btree (regdate);
CREATE INDEX IF NOT EXISTS ix_common_member_secmobile
    ON discuz.common_member USING btree (secmobile, secmobicc);
CREATE UNIQUE INDEX IF NOT EXISTS ix_common_member_username
    ON discuz.common_member USING btree (username);
CREATE UNIQUE INDEX IF NOT EXISTS pad_common_member_loginname
    ON discuz.common_member USING btree (rtrim((loginname)::text, ' '::text));
CREATE UNIQUE INDEX IF NOT EXISTS pad_common_member_username
    ON discuz.common_member USING btree (rtrim((username)::text, ' '::text));
CREATE INDEX IF NOT EXISTS wetty_common_member_username_prefix_c
    ON discuz.common_member
    USING btree ((lower(btrim((username)::text)) COLLATE "C"), uid);
CREATE INDEX IF NOT EXISTS wetty_common_member_search_pending
    ON discuz.common_member USING btree (uid)
    WHERE ((search_source IS DISTINCT FROM ((username)::text COLLATE "C")) OR (search_pieces IS NULL));
CREATE INDEX IF NOT EXISTS wetty_member_pieces_gin
    ON discuz.common_member USING gin (search_pieces);

CREATE TABLE IF NOT EXISTS discuz.common_usergroup (
    groupid integer NOT NULL,
    radminid integer DEFAULT 0 NOT NULL,
    "type" text COLLATE discuz.discuz_unicode_ci DEFAULT 'member'::text NOT NULL,
    "system" character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT 'private'::character varying NOT NULL,
    grouptitle character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    creditshigher integer DEFAULT 0 NOT NULL,
    creditslower integer DEFAULT 0 NOT NULL,
    stars integer DEFAULT 0 NOT NULL,
    color character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    icon character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    allowvisit integer DEFAULT 0 NOT NULL,
    allowsendpm integer DEFAULT 1 NOT NULL,
    allowinvite integer DEFAULT 0 NOT NULL,
    allowmailinvite integer DEFAULT 0 NOT NULL,
    allowfollow integer DEFAULT 0 NOT NULL,
    maxinvitenum integer DEFAULT 0 NOT NULL,
    inviteprice integer DEFAULT 0 NOT NULL,
    maxinviteday integer DEFAULT 0 NOT NULL,
    upgroupid integer DEFAULT 0,
    creditsformula character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    CONSTRAINT pk_common_usergroup PRIMARY KEY (groupid),
    CONSTRAINT ck_common_usergroup_allowfollow CHECK (allowfollow >= -128 AND allowfollow <= 127),
    CONSTRAINT ck_common_usergroup_allowinvite CHECK (allowinvite >= -128 AND allowinvite <= 127),
    CONSTRAINT ck_common_usergroup_allowmailinvite CHECK (allowmailinvite >= -128 AND allowmailinvite <= 127),
    CONSTRAINT ck_common_usergroup_allowsendpm CHECK (allowsendpm >= -128 AND allowsendpm <= 127),
    CONSTRAINT ck_common_usergroup_allowvisit CHECK (allowvisit >= -128 AND allowvisit <= 127),
    CONSTRAINT ck_common_usergroup_creditshigher CHECK (creditshigher >= -2147483648 AND creditshigher <= 2147483647),
    CONSTRAINT ck_common_usergroup_creditslower CHECK (creditslower >= -2147483648 AND creditslower <= 2147483647),
    CONSTRAINT ck_common_usergroup_groupid CHECK (groupid >= 0 AND groupid <= 65535),
    CONSTRAINT ck_common_usergroup_inviteprice CHECK (inviteprice >= 0 AND inviteprice <= 65535),
    CONSTRAINT ck_common_usergroup_maxinviteday CHECK (maxinviteday >= 0 AND maxinviteday <= 65535),
    CONSTRAINT ck_common_usergroup_maxinvitenum CHECK (maxinvitenum >= 0 AND maxinvitenum <= 255),
    CONSTRAINT ck_common_usergroup_radminid CHECK (radminid >= -128 AND radminid <= 127),
    CONSTRAINT ck_common_usergroup_stars CHECK (stars >= -128 AND stars <= 127),
    CONSTRAINT ck_common_usergroup_upgroupid CHECK (upgroupid >= 0 AND upgroupid <= 65535),
    CONSTRAINT common_usergroup_type_check CHECK ("type" = ANY (ARRAY['system'::text, 'special'::text, 'member'::text, ''::text]))
);
CREATE INDEX IF NOT EXISTS ix_common_usergroup_creditsrange
    ON discuz.common_usergroup USING btree (creditshigher, creditslower);
CREATE INDEX IF NOT EXISTS ix_common_usergroup_upgroupid
    ON discuz.common_usergroup USING btree (upgroupid);

-- Add the Discuz identities on both new and previously seeded databases.
DO $$
BEGIN
    IF pg_get_serial_sequence('discuz.common_member', 'uid') IS NULL THEN
        ALTER TABLE discuz.common_member ALTER COLUMN uid
            ADD GENERATED BY DEFAULT AS IDENTITY (START WITH 792961);
    END IF;
    IF pg_get_serial_sequence('discuz.common_usergroup', 'groupid') IS NULL THEN
        ALTER TABLE discuz.common_usergroup ALTER COLUMN groupid
            ADD GENERATED BY DEFAULT AS IDENTITY (START WITH 59);
    END IF;
END
$$;

CREATE TABLE IF NOT EXISTS discuz.common_usergroup_field (
    groupid integer DEFAULT 0 PRIMARY KEY CHECK (groupid BETWEEN 0 AND 65535),
    readaccess integer DEFAULT 0 NOT NULL CHECK (readaccess BETWEEN 0 AND 255)
);

CREATE TABLE IF NOT EXISTS discuz.common_member_field_forum (
    uid integer DEFAULT 0 PRIMARY KEY CHECK (uid BETWEEN 0 AND 16777215),
    medals text COLLATE discuz.discuz_unicode_ci DEFAULT '' NOT NULL CHECK (octet_length(medals) <= 65535)
);

CREATE TABLE IF NOT EXISTS discuz.forum_medal (
    medalid integer GENERATED BY DEFAULT AS IDENTITY (START WITH 20) PRIMARY KEY CHECK (medalid BETWEEN 0 AND 65535),
    name character varying(50) COLLATE discuz.discuz_unicode_ci DEFAULT '' NOT NULL,
    available integer DEFAULT 0 NOT NULL CHECK (available BETWEEN -128 AND 127),
    displayorder integer DEFAULT 0 NOT NULL CHECK (displayorder BETWEEN -128 AND 127)
);

-- Existing development databases may predate profile cards.
ALTER TABLE discuz.common_member_field_forum ADD COLUMN IF NOT EXISTS customstatus
    character varying(30) COLLATE discuz.discuz_unicode_ci DEFAULT '' NOT NULL;
ALTER TABLE discuz.common_member_field_forum ADD COLUMN IF NOT EXISTS sightml
    text COLLATE discuz.discuz_unicode_ci DEFAULT '' NOT NULL;
ALTER TABLE discuz.forum_medal ADD COLUMN IF NOT EXISTS image
    character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT '' NOT NULL;

CREATE TABLE IF NOT EXISTS discuz.common_member_profile (
    uid integer DEFAULT 0 NOT NULL,
    realname character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    gender integer DEFAULT 0 NOT NULL,
    birthyear integer DEFAULT 0 NOT NULL,
    birthmonth integer DEFAULT 0 NOT NULL,
    birthday integer DEFAULT 0 NOT NULL,
    constellation character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    zodiac character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    telephone character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    mobile character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    idcardtype character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    idcard character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    address character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    zipcode character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    nationality character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    birthcountry character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    birthprovince character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    birthcity character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    resideprovince character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    residecity character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    residedist character varying(20) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    residecommunity character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    residesuite character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    graduateschool character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    company character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    education character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    occupation character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    "position" character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    revenue character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    affectivestatus character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    lookingfor character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    bloodtype character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    height character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    weight character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    alipay character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    icq character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    qq character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    yahoo character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    msn character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    taobao character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    site character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    bio text COLLATE discuz.discuz_unicode_ci DEFAULT ''::text NOT NULL,
    interest text COLLATE discuz.discuz_unicode_ci DEFAULT ''::text NOT NULL,
    field1 text COLLATE discuz.discuz_unicode_ci DEFAULT ''::text NOT NULL,
    field2 text COLLATE discuz.discuz_unicode_ci DEFAULT ''::text NOT NULL,
    field3 text COLLATE discuz.discuz_unicode_ci DEFAULT ''::text NOT NULL,
    field4 text COLLATE discuz.discuz_unicode_ci DEFAULT ''::text NOT NULL,
    field5 text COLLATE discuz.discuz_unicode_ci DEFAULT ''::text NOT NULL,
    field6 text COLLATE discuz.discuz_unicode_ci DEFAULT ''::text NOT NULL,
    field7 text COLLATE discuz.discuz_unicode_ci DEFAULT ''::text NOT NULL,
    field8 text COLLATE discuz.discuz_unicode_ci DEFAULT ''::text NOT NULL,
    fields json DEFAULT 'null'::json NOT NULL,
    birthdist character varying(20) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    birthcommunity character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    residecountry character varying(255) COLLATE discuz.discuz_unicode_ci DEFAULT ''::character varying NOT NULL,
    CONSTRAINT pk_common_member_profile PRIMARY KEY (uid),
    CONSTRAINT ck_common_member_profile_birthday CHECK (birthday >= 0 AND birthday <= 255),
    CONSTRAINT ck_common_member_profile_birthmonth CHECK (birthmonth >= 0 AND birthmonth <= 255),
    CONSTRAINT ck_common_member_profile_birthyear CHECK (birthyear >= 0 AND birthyear <= 65535),
    CONSTRAINT ck_common_member_profile_gender CHECK (gender >= -128 AND gender <= 127),
    CONSTRAINT ck_common_member_profile_uid CHECK (uid >= 0 AND uid <= 16777215),
    CONSTRAINT common_member_profile_bio_check CHECK (octet_length(bio) <= 65535),
    CONSTRAINT common_member_profile_field1_check CHECK (octet_length(field1) <= 65535),
    CONSTRAINT common_member_profile_field2_check CHECK (octet_length(field2) <= 65535),
    CONSTRAINT common_member_profile_field3_check CHECK (octet_length(field3) <= 65535),
    CONSTRAINT common_member_profile_field4_check CHECK (octet_length(field4) <= 65535),
    CONSTRAINT common_member_profile_field5_check CHECK (octet_length(field5) <= 65535),
    CONSTRAINT common_member_profile_field6_check CHECK (octet_length(field6) <= 65535),
    CONSTRAINT common_member_profile_field7_check CHECK (octet_length(field7) <= 65535),
    CONSTRAINT common_member_profile_field8_check CHECK (octet_length(field8) <= 65535),
    CONSTRAINT common_member_profile_interest_check CHECK (octet_length(interest) <= 65535)
);
