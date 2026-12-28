-- External evidence only. Do not migrate or join the human feedback ledger.
CREATE TABLE IF NOT EXISTS api_scores (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
    project_id UUID NOT NULL,
    writer_id UUID NOT NULL,
    key_digest BYTEA NOT NULL CHECK (octet_length(key_digest) = 32),
    trace_id TEXT NOT NULL CHECK (trace_id COLLATE "C" ~ '^[0-9a-f]{32}$'),
    observation_id TEXT CHECK (observation_id COLLATE "C" ~ '^[0-9a-f]{16}$'),
    name TEXT NOT NULL CHECK (name COLLATE "C" ~ '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$'),
    evaluator_name TEXT NOT NULL CHECK (evaluator_name COLLATE "C" ~ '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$'),
    evaluator_version TEXT NOT NULL CHECK (evaluator_version COLLATE "C" ~ '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$'),
    numeric_value DOUBLE PRECISION CHECK (numeric_value > '-Infinity' AND numeric_value < 'Infinity'),
    boolean_value BOOLEAN,
    categorical_value TEXT CHECK (categorical_value COLLATE "C" ~ '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CHECK (num_nonnulls(numeric_value, boolean_value, categorical_value) = 1),
    FOREIGN KEY (project_id, organization_id) REFERENCES projects(id, organization_id) ON DELETE CASCADE,
    FOREIGN KEY (organization_id, writer_id) REFERENCES actor_identities(organization_id, actor_id) ON DELETE RESTRICT,
    UNIQUE (organization_id, project_id, writer_id, key_digest)
);

CREATE INDEX IF NOT EXISTS api_scores_page_idx
    ON api_scores (organization_id, project_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS api_scores_trace_page_idx
    ON api_scores (organization_id, project_id, trace_id, created_at DESC, id DESC);

CREATE OR REPLACE FUNCTION guard_api_score() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' AND project_deletion_is_authorized(OLD.project_id) THEN
        RETURN OLD;
    END IF;
    RAISE EXCEPTION 'API scores are immutable' USING ERRCODE = '23514';
END $$;

DROP TRIGGER IF EXISTS api_scores_immutable ON api_scores;
CREATE TRIGGER api_scores_immutable BEFORE UPDATE OR DELETE ON api_scores
    FOR EACH ROW EXECUTE FUNCTION guard_api_score();
