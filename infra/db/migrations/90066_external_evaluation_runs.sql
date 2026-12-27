-- External evidence is not an execution admission. A seal is a separate,
-- one-way receipt; even the initial manifest never needs an UPDATE.
CREATE TABLE external_evaluation_runs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL,
    project_id uuid NOT NULL,
    reported_by_actor_id uuid NOT NULL,
    source text NOT NULL DEFAULT 'client_reported' CHECK (source = 'client_reported'),
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    retry_key text NOT NULL CHECK (length(retry_key) BETWEEN 1 AND 48),
    manifest jsonb NOT NULL CHECK (manifest @> '{"version":"external.v1"}'::jsonb),
    planned integer NOT NULL CHECK (planned BETWEEN 1 AND 10000),
    predecessor_id uuid,
    UNIQUE (organization_id, project_id, id),
    UNIQUE (organization_id, project_id, reported_by_actor_id, retry_key),
    FOREIGN KEY (project_id, organization_id) REFERENCES projects(id, organization_id),
    FOREIGN KEY (organization_id, reported_by_actor_id) REFERENCES actor_identities(organization_id, actor_id)
);
CREATE INDEX external_evaluation_runs_page ON external_evaluation_runs
    (organization_id, project_id, created_at DESC, id DESC);

CREATE TABLE external_evaluation_cells (
    organization_id uuid NOT NULL,
    project_id uuid NOT NULL,
    run_id uuid NOT NULL,
    position integer NOT NULL CHECK (position BETWEEN 1 AND 10000),
    arm text NOT NULL CHECK (length(arm) BETWEEN 1 AND 48),
    item_key text NOT NULL CHECK (length(item_key) BETWEEN 1 AND 48),
    trial_index integer NOT NULL CHECK (trial_index BETWEEN 0 AND 9999),
    PRIMARY KEY (organization_id, project_id, run_id, position),
    UNIQUE (organization_id, project_id, run_id, arm, item_key, trial_index),
    FOREIGN KEY (project_id, organization_id) REFERENCES projects(id, organization_id),
    FOREIGN KEY (organization_id, project_id, run_id)
        REFERENCES external_evaluation_runs(organization_id, project_id, id) ON DELETE CASCADE
);

CREATE TABLE external_evaluation_batches (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL,
    project_id uuid NOT NULL,
    run_id uuid NOT NULL,
    reported_by_actor_id uuid NOT NULL,
    received_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    retry_key text NOT NULL CHECK (length(retry_key) BETWEEN 1 AND 48),
    UNIQUE (organization_id, project_id, run_id, id),
    UNIQUE (organization_id, project_id, reported_by_actor_id, retry_key),
    FOREIGN KEY (project_id, organization_id) REFERENCES projects(id, organization_id),
    FOREIGN KEY (organization_id, reported_by_actor_id) REFERENCES actor_identities(organization_id, actor_id),
    FOREIGN KEY (organization_id, project_id, run_id)
        REFERENCES external_evaluation_runs(organization_id, project_id, id) ON DELETE CASCADE
);

CREATE TABLE external_evaluation_attempts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL,
    project_id uuid NOT NULL,
    run_id uuid NOT NULL,
    position integer NOT NULL,
    batch_id uuid NOT NULL,
    batch_position integer NOT NULL CHECK (batch_position BETWEEN 1 AND 100),
    attempt_index smallint NOT NULL CHECK (attempt_index BETWEEN 0 AND 7),
    outcome text NOT NULL CHECK (outcome IN ('measured','failed','unavailable','excluded')),
    scores jsonb NOT NULL CHECK (jsonb_typeof(scores) = 'array' AND jsonb_array_length(scores) <= 16
        AND (outcome = 'measured') = (jsonb_array_length(scores) > 0)),
    trace_id text CHECK (trace_id ~ '^[a-f0-9]{32}$' AND trace_id !~ '^0+$'),
    observation_id text CHECK (observation_id IS NULL OR
        (observation_id ~ '^[a-f0-9]{16}$' AND observation_id !~ '^0+$' AND trace_id IS NOT NULL)),
    UNIQUE (organization_id, project_id, run_id, batch_id, batch_position),
    FOREIGN KEY (project_id, organization_id) REFERENCES projects(id, organization_id),
    FOREIGN KEY (organization_id, project_id, run_id, batch_id)
        REFERENCES external_evaluation_batches(organization_id, project_id, run_id, id) ON DELETE CASCADE,
    FOREIGN KEY (organization_id, project_id, run_id, position)
        REFERENCES external_evaluation_cells(organization_id, project_id, run_id, position) ON DELETE CASCADE
);
CREATE UNIQUE INDEX external_evaluation_latest ON external_evaluation_attempts
    (organization_id, project_id, run_id, position, attempt_index DESC) INCLUDE (outcome);

CREATE TABLE external_evaluation_seals (
    organization_id uuid NOT NULL,
    project_id uuid NOT NULL,
    run_id uuid NOT NULL,
    sealed_by_actor_id uuid NOT NULL,
    sealed_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    retry_key text NOT NULL CHECK (length(retry_key) BETWEEN 1 AND 48),
    mode text NOT NULL CHECK (mode IN ('complete','partial')),
    PRIMARY KEY (organization_id, project_id, run_id),
    UNIQUE (organization_id, project_id, sealed_by_actor_id, retry_key),
    FOREIGN KEY (project_id, organization_id) REFERENCES projects(id, organization_id),
    FOREIGN KEY (organization_id, sealed_by_actor_id) REFERENCES actor_identities(organization_id, actor_id),
    FOREIGN KEY (organization_id, project_id, run_id)
        REFERENCES external_evaluation_runs(organization_id, project_id, id) ON DELETE CASCADE
);
ALTER TABLE external_evaluation_runs ADD FOREIGN KEY (organization_id, project_id, predecessor_id)
    REFERENCES external_evaluation_seals(organization_id, project_id, run_id) DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION guard_external_evaluation_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    planned_count integer;
    observed_count integer;
BEGIN
    IF TG_OP = 'DELETE' AND project_deletion_is_authorized(OLD.project_id) THEN RETURN OLD; END IF;
    IF TG_OP <> 'INSERT' THEN
        RAISE EXCEPTION 'External evidence is immutable' USING ERRCODE = '23514';
    END IF;
    SELECT planned INTO planned_count FROM external_evaluation_runs
        WHERE organization_id = NEW.organization_id AND project_id = NEW.project_id AND id = NEW.run_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Missing external run' USING ERRCODE = '23503'; END IF;
    IF TG_TABLE_NAME = 'external_evaluation_cells' THEN
        IF NEW.position > planned_count THEN RAISE EXCEPTION 'Outside plan' USING ERRCODE = '23514'; END IF;
    ELSIF TG_TABLE_NAME = 'external_evaluation_seals' THEN
        SELECT count(DISTINCT position) INTO observed_count FROM external_evaluation_attempts
            WHERE organization_id = NEW.organization_id AND project_id = NEW.project_id AND run_id = NEW.run_id;
        IF (NEW.mode = 'complete') <> (observed_count = planned_count) THEN
            RAISE EXCEPTION 'Seal does not match coverage' USING ERRCODE = '23514';
        END IF;
    END IF;
    IF EXISTS (SELECT 1 FROM external_evaluation_seals WHERE organization_id = NEW.organization_id
        AND project_id = NEW.project_id AND run_id = NEW.run_id) THEN
        RAISE EXCEPTION 'External run is sealed' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER external_run_guard BEFORE UPDATE OR DELETE ON external_evaluation_runs
    FOR EACH ROW EXECUTE FUNCTION guard_external_evaluation_evidence();
CREATE TRIGGER external_cell_guard BEFORE INSERT OR UPDATE OR DELETE ON external_evaluation_cells
    FOR EACH ROW EXECUTE FUNCTION guard_external_evaluation_evidence();
CREATE TRIGGER external_batch_guard BEFORE INSERT OR UPDATE OR DELETE ON external_evaluation_batches
    FOR EACH ROW EXECUTE FUNCTION guard_external_evaluation_evidence();
CREATE TRIGGER external_attempt_guard BEFORE INSERT OR UPDATE OR DELETE ON external_evaluation_attempts
    FOR EACH ROW EXECUTE FUNCTION guard_external_evaluation_evidence();
CREATE TRIGGER external_seal_guard BEFORE INSERT OR UPDATE OR DELETE ON external_evaluation_seals
    FOR EACH ROW EXECUTE FUNCTION guard_external_evaluation_evidence();
