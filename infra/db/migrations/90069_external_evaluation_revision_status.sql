-- One migration transaction. Drain earlier inserts before taking the backfill
-- snapshot; later writers cannot enter until the AFTER INSERT trigger is live.
LOCK TABLE external_evaluation_runs IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
    IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
        RAISE EXCEPTION 'Revision key backfill requires a fresh statement snapshot';
    END IF;
END $$;

CREATE TABLE external_evaluation_revision_keys (
    organization_id uuid NOT NULL,
    project_id uuid NOT NULL,
    run_id uuid NOT NULL,
    suite text COLLATE "C" NOT NULL CHECK (length(suite) BETWEEN 1 AND 48),
    scenario text COLLATE "C" NOT NULL CHECK (length(scenario) BETWEEN 1 AND 48),
    arm text COLLATE "C" NOT NULL CHECK (length(arm) BETWEEN 1 AND 48),
    build text COLLATE "C" NOT NULL CHECK (length(build) BETWEEN 1 AND 48),
    created_at timestamptz(3) NOT NULL,
    PRIMARY KEY (organization_id, project_id, run_id, arm),
    FOREIGN KEY (organization_id, project_id, run_id)
        REFERENCES external_evaluation_runs(organization_id, project_id, id) ON DELETE CASCADE
);

CREATE FUNCTION external_evaluation_declared_arms(doc jsonb)
RETURNS TABLE (suite text, scenario text, arm text, build text)
LANGUAGE sql IMMUTABLE AS $$
    SELECT doc #>> '{comparison,suite}', doc #>> '{comparison,scenario}',
           a->>'arm', a->>'build'
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(doc->'arms') = 'array' THEN doc->'arms' END) a
    WHERE doc @> '{"comparison":{"version":"paired.v1","treatment":"arm_build","pairing":"item_trial","denominator":"supplied_measured_trials"}}'
      AND jsonb_typeof(doc #> '{comparison,suite}') = 'string'
      AND jsonb_typeof(doc #> '{comparison,scenario}') = 'string'
      AND jsonb_typeof(a->'arm') = 'string' AND jsonb_typeof(a->'build') = 'string'
$$;

INSERT INTO external_evaluation_revision_keys
    SELECT r.organization_id, r.project_id, r.id, a.suite, a.scenario, a.arm, a.build, r.created_at
    FROM external_evaluation_runs r CROSS JOIN LATERAL external_evaluation_declared_arms(r.manifest) a;

CREATE INDEX external_evaluation_revision_lookup ON external_evaluation_revision_keys
    (organization_id, project_id, suite, scenario, arm, build, created_at DESC, run_id DESC);

CREATE FUNCTION guard_external_evaluation_revision_key() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    parent external_evaluation_runs%ROWTYPE;
BEGIN
    IF TG_OP = 'INSERT' THEN
        SELECT * INTO parent FROM external_evaluation_runs
        WHERE organization_id = NEW.organization_id AND project_id = NEW.project_id AND id = NEW.run_id;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Missing external run' USING ERRCODE = '23503';
        END IF;
        IF NEW.created_at = parent.created_at AND EXISTS (
            SELECT FROM external_evaluation_declared_arms(parent.manifest) a
            WHERE (a.suite, a.scenario, a.arm, a.build) = (NEW.suite, NEW.scenario, NEW.arm, NEW.build)
        ) THEN RETURN NEW; END IF;
    ELSIF TG_OP = 'DELETE' THEN
        -- Only a cascade: even a matching deletion marker cannot detach a key.
        IF project_deletion_is_authorized(OLD.project_id) AND NOT EXISTS (
            SELECT FROM external_evaluation_runs
            WHERE organization_id = OLD.organization_id AND project_id = OLD.project_id AND id = OLD.run_id
        ) THEN RETURN OLD; END IF;
    END IF;
    RAISE EXCEPTION 'External revision keys are derived and immutable' USING ERRCODE = '23514';
END $$;
CREATE TRIGGER external_revision_key_guard BEFORE INSERT OR UPDATE OR DELETE ON external_evaluation_revision_keys
    FOR EACH ROW EXECUTE FUNCTION guard_external_evaluation_revision_key();
CREATE TRIGGER external_revision_truncate_guard BEFORE TRUNCATE ON external_evaluation_revision_keys
    FOR EACH STATEMENT EXECUTE FUNCTION guard_external_evaluation_revision_key();

CREATE FUNCTION derive_external_evaluation_revision_keys() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO external_evaluation_revision_keys
        SELECT NEW.organization_id, NEW.project_id, NEW.id, a.suite, a.scenario, a.arm, a.build, NEW.created_at
        FROM external_evaluation_declared_arms(NEW.manifest) a;
    RETURN NEW;
END $$;
CREATE TRIGGER external_run_revision_keys AFTER INSERT ON external_evaluation_runs
    FOR EACH ROW EXECUTE FUNCTION derive_external_evaluation_revision_keys();
