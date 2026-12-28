BEGIN;
DO $$
DECLARE
    org UUID := gen_random_uuid();
    project UUID := gen_random_uuid();
    writer UUID := gen_random_uuid();
    foreign_org UUID := gen_random_uuid();
    foreign_project UUID := gen_random_uuid();
    score api_scores%ROWTYPE;
BEGIN
    WITH inserted AS (
        INSERT INTO organizations (id, name, slug, default_project_id) VALUES
            (org, 'Score fixture', org::text, project),
            (foreign_org, 'Other', foreign_org::text, foreign_project)
        RETURNING id, default_project_id
    ) INSERT INTO projects (id, organization_id, name, slug)
      SELECT default_project_id, id, 'Default', 'default' FROM inserted;
    INSERT INTO actors (id) VALUES (writer);
    INSERT INTO actor_identities (actor_id, organization_id, provider_namespace, canonical_subject)
        VALUES (writer, org, 'basic:v1', writer::text);
    INSERT INTO api_scores (organization_id, project_id, writer_id, key_digest, trace_id,
                            name, evaluator_name, evaluator_version, boolean_value)
        VALUES (org, project, writer, gen_random_bytes(32), repeat('a', 32),
                'compliant', 'refund-policy', 'v1', false) RETURNING * INTO score;
    score.id := gen_random_uuid();
    BEGIN
        INSERT INTO api_scores SELECT score.*;
        RAISE EXCEPTION 'duplicate writer key accepted';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;
    score.key_digest := gen_random_bytes(32);
    score.project_id := foreign_project;
    BEGIN
        INSERT INTO api_scores SELECT score.*;
        RAISE EXCEPTION 'foreign Project accepted';
    EXCEPTION WHEN foreign_key_violation THEN NULL;
    END;
    score.organization_id := foreign_org;
    BEGIN
        INSERT INTO api_scores SELECT score.*;
        RAISE EXCEPTION 'foreign Actor accepted';
    EXCEPTION WHEN foreign_key_violation THEN NULL;
    END;
    score.organization_id := org;
    score.project_id := project;
    score.numeric_value := 0;
    BEGIN
        INSERT INTO api_scores SELECT score.*;
        RAISE EXCEPTION 'ambiguous score value accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    score.boolean_value := NULL;
    score.numeric_value := 'NaN';
    BEGIN
        INSERT INTO api_scores SELECT score.*;
        RAISE EXCEPTION 'nonfinite numeric score accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
        UPDATE api_scores SET boolean_value = true WHERE project_id = project;
        RAISE EXCEPTION 'score update accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
        DELETE FROM api_scores WHERE project_id = project;
        RAISE EXCEPTION 'standalone score delete accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    IF pg_get_indexdef('api_scores_page_idx'::regclass) NOT LIKE '%(organization_id, project_id, created_at DESC, id DESC)'
        OR pg_get_indexdef('api_scores_trace_page_idx'::regclass) NOT LIKE '%(organization_id, project_id, trace_id, created_at DESC, id DESC)'
        OR pg_get_indexdef('api_scores_target_idx'::regclass) NOT LIKE '%(organization_id, project_id, trace_id, observation_id)' THEN
        RAISE EXCEPTION 'incorrect API score index order';
    END IF;
END $$;
ROLLBACK;
