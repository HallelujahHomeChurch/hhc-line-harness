-- Device controls have independent per-group and per-LINE-user admission.
CREATE TABLE projector_groups (
 group_id uuid PRIMARY KEY REFERENCES groups(id) ON DELETE CASCADE,
 enabled boolean NOT NULL DEFAULT false,
 runtime_generation bigint NOT NULL,
 activation_at timestamptz NOT NULL,
 revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
 updated_by uuid NOT NULL,
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE projector_members (
 group_id uuid NOT NULL REFERENCES projector_groups(group_id) ON DELETE CASCADE,
 line_user_id text NOT NULL CHECK(line_user_id ~ '^U[0-9a-f]{32}$'),
 label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 80),
 allowed boolean NOT NULL DEFAULT false,
 updated_by uuid,
 updated_at timestamptz,
 requested_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(group_id,line_user_id)
);
CREATE TABLE projector_confirmations (
 id uuid PRIMARY KEY,
 group_id uuid NOT NULL REFERENCES projector_groups(group_id) ON DELETE CASCADE,
 line_user_id text NOT NULL CHECK(line_user_id ~ '^U[0-9a-f]{32}$'),
 group_revision bigint NOT NULL,
 policy_revision bigint NOT NULL,
 runtime_generation bigint NOT NULL,
 command jsonb NOT NULL,
 expires_at timestamptz NOT NULL,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','claimed','finished','rejected')),
 result jsonb,
 finished_at timestamptz
);
CREATE INDEX projector_confirmations_expiry ON projector_confirmations(expires_at);

DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='hhc_line_harness_worker') THEN REVOKE ALL ON projector_groups,projector_members,projector_confirmations FROM hhc_line_harness_worker; END IF; END $$;
