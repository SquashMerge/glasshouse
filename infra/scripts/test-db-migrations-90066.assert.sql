BEGIN;
DO $$
DECLARE
    org uuid := gen_random_uuid();
    p uuid := gen_random_uuid();
    other uuid := gen_random_uuid();
    author uuid := gen_random_uuid();
    r uuid := gen_random_uuid();
    b uuid := gen_random_uuid();
    rel text;
BEGIN
    FOREACH rel IN ARRAY ARRAY['external_evaluation_runs', 'external_evaluation_cells',
        'external_evaluation_batches', 'external_evaluation_attempts', 'external_evaluation_seals'] LOOP
        IF (SELECT count(*) FROM pg_attribute WHERE attrelid=rel::regclass AND attnotnull
            AND attname IN ('organization_id','project_id')) <> 2 THEN
            RAISE EXCEPTION 'Missing tenant constraint in %', rel;
        END IF;
    END LOOP;
    IF to_regclass('external_evaluation_runs_page') IS NULL OR to_regclass('external_evaluation_latest') IS NULL THEN
        RAISE EXCEPTION 'Missing evidence indexes';
    END IF;
    WITH o AS (INSERT INTO organizations(id,name,slug,default_project_id) VALUES(org,'Evidence',org::text,p) RETURNING id)
        INSERT INTO projects(id,organization_id,name,slug) SELECT p,id,'Default','default' FROM o;
    INSERT INTO projects(id,organization_id,name,slug) VALUES(other,org,'Other','other');
    INSERT INTO actors(id) VALUES(author);
    INSERT INTO actor_identities(organization_id,actor_id,provider_namespace,canonical_subject)
        VALUES(org,author,'basic:v1',author::text);
    INSERT INTO external_evaluation_runs(id,organization_id,project_id,reported_by_actor_id,retry_key,manifest,planned)
        VALUES(r,org,p,author,'create','{"version":"external.v1","runner":"atlas","scorer":"exact","host":"local","model":"m1","options":"base","corpus":"set","revision":"v1","protocol":"p1","arms":[{"arm":"a","build":"b1"}],"items":[{"item_key":"one","category":"basic"}],"definitions":[{"name":"exact","type":"boolean"}]}',1);
    BEGIN
        INSERT INTO external_evaluation_runs(organization_id,project_id,reported_by_actor_id,retry_key,manifest,planned)
            SELECT org,p,author,'create',manifest,1 FROM external_evaluation_runs WHERE id=r;
        RAISE EXCEPTION 'Duplicate create accepted';
    EXCEPTION WHEN unique_violation THEN NULL; END;
    BEGIN
        INSERT INTO external_evaluation_cells VALUES(org,other,r,1,'a','one',0);
        RAISE EXCEPTION 'Cross-project plan accepted';
    EXCEPTION WHEN foreign_key_violation THEN NULL; END;
    INSERT INTO external_evaluation_cells VALUES(org,p,r,1,'a','one',0);
    INSERT INTO external_evaluation_batches(id,organization_id,project_id,run_id,reported_by_actor_id,retry_key)
        VALUES(b,org,p,r,author,'batch');
    BEGIN
        INSERT INTO external_evaluation_attempts(organization_id,project_id,run_id,position,batch_id,batch_position,attempt_index,outcome,scores)
            VALUES(org,p,r,2,b,1,0,'failed','[]');
        RAISE EXCEPTION 'Unplanned cell accepted';
    EXCEPTION WHEN foreign_key_violation THEN NULL; END;
    BEGIN
        INSERT INTO external_evaluation_seals(organization_id,project_id,run_id,sealed_by_actor_id,retry_key,mode)
            VALUES(org,p,r,author,'seal','complete');
        RAISE EXCEPTION 'Incomplete seal accepted';
    EXCEPTION WHEN check_violation THEN NULL; END;
    INSERT INTO external_evaluation_attempts(organization_id,project_id,run_id,position,batch_id,batch_position,attempt_index,outcome,scores)
        VALUES(org,p,r,1,b,1,0,'measured','[{"name":"exact","type":"boolean","value":false}]');
    BEGIN
        INSERT INTO external_evaluation_attempts(organization_id,project_id,run_id,position,batch_id,batch_position,attempt_index,outcome,scores)
            VALUES(org,p,r,1,b,2,0,'failed','[]');
        RAISE EXCEPTION 'Duplicate attempt accepted';
    EXCEPTION WHEN unique_violation THEN NULL; END;
    INSERT INTO external_evaluation_seals(organization_id,project_id,run_id,sealed_by_actor_id,retry_key,mode)
        VALUES(org,p,r,author,'seal','complete');
    BEGIN
        INSERT INTO external_evaluation_attempts(organization_id,project_id,run_id,position,batch_id,batch_position,attempt_index,outcome,scores)
            VALUES(org,p,r,1,b,2,1,'failed','[]');
        RAISE EXCEPTION 'Post-seal append accepted';
    EXCEPTION WHEN check_violation THEN NULL; END;
    BEGIN
        UPDATE external_evaluation_runs SET planned=2 WHERE id=r;
        RAISE EXCEPTION 'Rewritten plan accepted';
    EXCEPTION WHEN check_violation THEN NULL; END;
    BEGIN
        DELETE FROM external_evaluation_runs WHERE id=r;
        RAISE EXCEPTION 'Unauthorized deletion accepted';
    EXCEPTION WHEN check_violation THEN NULL; END;
END $$;
ROLLBACK;
