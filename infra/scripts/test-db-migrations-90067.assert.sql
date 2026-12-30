BEGIN;
DO $$
DECLARE
    org uuid := gen_random_uuid();
    p uuid := gen_random_uuid();
    author uuid := gen_random_uuid();
    outsider uuid := gen_random_uuid();
    r uuid := gen_random_uuid();
    event uuid;
    guard text := pg_get_functiondef('prevent_project_audit_uuid_reuse'::regproc);
    ledger text;
BEGIN
    IF (SELECT array_agg(attname::text ORDER BY attnum) FROM pg_attribute
        WHERE attrelid='external_export_page_audit_events'::regclass AND attnum > 0 AND NOT attisdropped)
        IS DISTINCT FROM ARRAY['id','organization_id','project_id','actor_id','run_id','created_at']
        OR EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='external_export_page_audit_events'::regclass
            AND attnum > 0 AND NOT attisdropped AND NOT attnotnull)
        OR to_regclass('external_export_page_audit_project_idx') IS NULL THEN
        RAISE EXCEPTION 'Unexpected external page audit shape';
    END IF;
    FOREACH ledger IN ARRAY ARRAY['project_authorization','project_lifecycle','governance','admin_access',
        'evaluation_gate','user_action','external_export_page'] LOOP
        IF strpos(guard, 'PERFORM lock_project_audit_provenance(NEW.id);') = 0 OR
            strpos(guard, 'FROM ' || ledger || '_audit_events WHERE project_id = NEW.id') <=
            strpos(guard, 'PERFORM lock_project_audit_provenance(NEW.id);') THEN
            RAISE EXCEPTION 'Missing serialized UUID guard for %', ledger;
        END IF;
    END LOOP;
    WITH o AS (INSERT INTO organizations(id,name,slug,default_project_id) VALUES(org,'Audit',org::text,p) RETURNING id)
        INSERT INTO projects(id,organization_id,name,slug) SELECT p,id,'Default','default' FROM o;
    INSERT INTO actors(id) VALUES(author),(outsider);
    INSERT INTO actor_identities(organization_id,actor_id,provider_namespace,canonical_subject)
        VALUES(org,author,'basic:v1',author::text);
    INSERT INTO organization_actor_roles(organization_id,actor_id,role) VALUES(org,author,'admin');
    INSERT INTO external_evaluation_runs(id,organization_id,project_id,reported_by_actor_id,retry_key,manifest,planned)
        VALUES(r,org,p,author,'create','{"version":"external.v1"}',1);
    BEGIN
        INSERT INTO external_export_page_audit_events(organization_id,project_id,actor_id,run_id) VALUES(org,p,author,r);
        RAISE EXCEPTION 'Unsealed run accepted';
    EXCEPTION WHEN foreign_key_violation THEN NULL; END;
    INSERT INTO external_evaluation_cells VALUES(org,p,r,1,'control','one',0);
    INSERT INTO external_evaluation_seals(organization_id,project_id,run_id,sealed_by_actor_id,retry_key,mode)
        VALUES(org,p,r,author,'seal','partial');
    BEGIN
        INSERT INTO external_export_page_audit_events(organization_id,project_id,actor_id,run_id) VALUES(org,p,outsider,r);
        RAISE EXCEPTION 'Unscoped actor accepted';
    EXCEPTION WHEN foreign_key_violation THEN NULL; END;
    INSERT INTO external_export_page_audit_events(organization_id,project_id,actor_id,run_id)
        VALUES(org,p,author,r) RETURNING id INTO event;
    BEGIN
        UPDATE external_export_page_audit_events SET created_at=now() WHERE id=event;
        RAISE EXCEPTION 'Mutable page event';
    EXCEPTION WHEN SQLSTATE '55000' THEN NULL; END;
    BEGIN
        DELETE FROM external_export_page_audit_events WHERE id=event;
        RAISE EXCEPTION 'Deletable page event';
    EXCEPTION WHEN SQLSTATE '55000' THEN NULL; END;
END $$;
ROLLBACK;
