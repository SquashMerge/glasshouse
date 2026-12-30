BEGIN;
DO $$
DECLARE
    org uuid := gen_random_uuid();
    p uuid := gen_random_uuid();
    sibling uuid := gen_random_uuid();
    author uuid := gen_random_uuid();
    r uuid := gen_random_uuid();
    stamp timestamptz(3) := clock_timestamp();
    bad text;
BEGIN
    IF (SELECT count(*) FROM pg_attribute WHERE attrelid='external_evaluation_revision_keys'::regclass
        AND attnotnull AND attname IN ('organization_id','project_id','run_id','created_at','suite','scenario','arm','build')) <> 8
        OR (SELECT count(*) FROM pg_attribute WHERE attrelid='external_evaluation_revision_keys'::regclass
        AND attcollation='"C"'::regcollation AND attname IN ('suite','scenario','arm','build')) <> 4 THEN
        RAISE EXCEPTION 'Unscoped, nullable or non-exact revision keys';
    END IF;
    IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='external_evaluation_revision_keys'::regclass
        AND convalidated AND confdeltype='c' AND pg_get_constraintdef(oid) =
        'FOREIGN KEY (organization_id, project_id, run_id) REFERENCES external_evaluation_runs(organization_id, project_id, id) ON DELETE CASCADE') THEN
        RAISE EXCEPTION 'Missing scoped cascading run reference';
    END IF;
    IF NOT EXISTS (SELECT FROM pg_index WHERE indexrelid=to_regclass('external_evaluation_revision_lookup')
        AND indrelid='external_evaluation_revision_keys'::regclass AND indisready AND indisvalid AND indpred IS NULL
        AND pg_get_indexdef(indexrelid) LIKE '% USING btree (organization_id, project_id, suite, scenario, arm, build, created_at DESC, run_id DESC)') THEN
        RAISE EXCEPTION 'Missing exact revision lookup';
    END IF;
    BEGIN
        TRUNCATE external_evaluation_revision_keys;
        RAISE EXCEPTION 'Projection truncation accepted';
    EXCEPTION WHEN SQLSTATE '23514' THEN NULL; END;

    WITH o AS (INSERT INTO organizations(id,name,slug,default_project_id) VALUES(org,'Revision',org::text,sibling) RETURNING id)
        INSERT INTO projects(id,organization_id,name,slug) SELECT sibling,id,'Default','default' FROM o;
    INSERT INTO projects(id,organization_id,name,slug) VALUES(p,org,'Other','other');
    INSERT INTO actors(id) VALUES(author);
    INSERT INTO actor_identities(organization_id,actor_id,provider_namespace,canonical_subject)
        VALUES(org,author,'basic:v1',author::text);
    INSERT INTO external_evaluation_runs(id,organization_id,project_id,reported_by_actor_id,created_at,retry_key,manifest,planned)
        VALUES(r,org,p,author,stamp,'create','{
          "version":"external.v1","runner":"atlas","scorer":"exact","host":"local","model":"m1","options":"base","corpus":"set","revision":"v1","protocol":"p1",
          "arms":[{"arm":"a","build":"One"},{"arm":"A","build":"Two"}],"items":[{"item_key":"one","category":"basic"}],"definitions":[{"name":"exact","type":"boolean"}],
          "comparison":{"version":"paired.v1","suite":"S","scenario":"T","runner_revision":"v1","scorer_revision":"v1","corpus_revision":"v1","treatment":"arm_build","pairing":"item_trial","denominator":"supplied_measured_trials",
          "metrics":[{"name":"exact","version":"v1","role":"quality","direction":"higher","aggregation":"rate"}]}}',1);
    IF (SELECT count(*) FROM external_evaluation_revision_keys WHERE organization_id=org AND project_id=p
        AND run_id=r AND created_at=stamp AND suite='S' AND scenario='T' AND (arm,build) IN (('a','One'),('A','Two'))) <> 2 THEN
        RAISE EXCEPTION 'Expected one exact key per arm';
    END IF;
    BEGIN
        INSERT INTO external_evaluation_revision_keys VALUES(org,p,r,'S','T','a','One',stamp);
        RAISE EXCEPTION 'Duplicate key accepted';
    EXCEPTION WHEN SQLSTATE '23505' THEN NULL; END;
    BEGIN
        INSERT INTO external_evaluation_revision_keys VALUES(org,sibling,r,'S','T','a','One',stamp);
        RAISE EXCEPTION 'Cross-project key accepted';
    EXCEPTION WHEN SQLSTATE '23503' THEN NULL; END;
    BEGIN
        INSERT INTO external_evaluation_revision_keys VALUES(gen_random_uuid(),p,r,'S','T','a','One',stamp);
        RAISE EXCEPTION 'Cross-organization key accepted';
    EXCEPTION WHEN SQLSTATE '23503' THEN NULL; END;
    FOREACH bad IN ARRAY ARRAY['suite','scenario','arm','build','time'] LOOP
        BEGIN
            INSERT INTO external_evaluation_revision_keys VALUES(org,p,r,
                CASE WHEN bad='suite' THEN 's' ELSE 'S' END, CASE WHEN bad='scenario' THEN 't' ELSE 'T' END,
                CASE WHEN bad='arm' THEN 'other' ELSE 'a' END, CASE WHEN bad='build' THEN 'Two' ELSE 'One' END,
                CASE WHEN bad='time' THEN stamp + interval '1 second' ELSE stamp END);
            RAISE EXCEPTION 'Invalid % accepted', bad;
        EXCEPTION WHEN SQLSTATE '23514' THEN NULL; END;
    END LOOP;
    BEGIN
        DELETE FROM external_evaluation_revision_keys WHERE organization_id=org AND project_id=p AND run_id=r;
        RAISE EXCEPTION 'Unguarded key deletion';
    EXCEPTION WHEN SQLSTATE '23514' THEN NULL; END;
    PERFORM set_config('glasshouse.project_deletion_id', sibling::text, true);
    BEGIN
        DELETE FROM external_evaluation_runs WHERE organization_id=org AND project_id=p AND id=r;
        RAISE EXCEPTION 'Wrong Project deletion marker accepted';
    EXCEPTION WHEN SQLSTATE '23514' THEN NULL; END;
    PERFORM set_config('glasshouse.project_deletion_id', p::text, true);
    BEGIN
        UPDATE external_evaluation_revision_keys SET build='new' WHERE organization_id=org AND project_id=p AND run_id=r;
        RAISE EXCEPTION 'Revision rewrite accepted';
    EXCEPTION WHEN SQLSTATE '23514' THEN NULL; END;
    BEGIN
        DELETE FROM external_evaluation_revision_keys WHERE organization_id=org AND project_id=p AND run_id=r;
        RAISE EXCEPTION 'Detached key from retained parent';
    EXCEPTION WHEN SQLSTATE '23514' THEN NULL; END;
    DELETE FROM external_evaluation_runs WHERE organization_id=org AND project_id=p AND id=r;
    IF EXISTS (SELECT FROM external_evaluation_revision_keys WHERE organization_id=org AND project_id=p) THEN
        RAISE EXCEPTION 'Key survived parent deletion';
    END IF;
END $$;
ROLLBACK;
