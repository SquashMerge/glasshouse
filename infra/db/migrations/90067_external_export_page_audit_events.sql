-- One prepared page, not a delivery receipt. Project and run references are
-- checked at insertion, not cascading FKs: the fact outlives Project deletion.
CREATE TABLE external_export_page_audit_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
    project_id uuid NOT NULL,
    actor_id uuid NOT NULL REFERENCES actors(id) ON DELETE RESTRICT,
    run_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX external_export_page_audit_project_idx
    ON external_export_page_audit_events (project_id, organization_id, run_id);

CREATE FUNCTION enforce_external_export_page_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM 1 FROM projects WHERE id = NEW.project_id AND organization_id = NEW.organization_id
        AND status = 'active' FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'External export Project unavailable' USING ERRCODE = '23503';
    END IF;
    PERFORM lock_project_audit_provenance(NEW.project_id);
    IF NOT EXISTS (SELECT 1 FROM external_evaluation_seals
        WHERE organization_id = NEW.organization_id AND project_id = NEW.project_id AND run_id = NEW.run_id)
       OR NOT EXISTS (SELECT 1 FROM actor_identities
        WHERE organization_id = NEW.organization_id AND actor_id = NEW.actor_id)
       OR authorization_allows_project(NEW.organization_id, NEW.project_id, NEW.actor_id, 'destructive') IS NOT TRUE THEN
        RAISE EXCEPTION 'External export provenance unavailable' USING ERRCODE = '23503';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER external_export_page_scope BEFORE INSERT ON external_export_page_audit_events
    FOR EACH ROW EXECUTE FUNCTION enforce_external_export_page_scope();
CREATE TRIGGER external_export_page_immutable BEFORE UPDATE OR DELETE ON external_export_page_audit_events
    FOR EACH ROW EXECUTE FUNCTION prevent_user_action_audit_mutation();

CREATE OR REPLACE FUNCTION prevent_project_audit_uuid_reuse()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    PERFORM lock_project_audit_provenance(NEW.id);

    IF EXISTS (
        SELECT 1 FROM project_authorization_audit_events WHERE project_id = NEW.id
        UNION ALL SELECT 1 FROM project_lifecycle_audit_events WHERE project_id = NEW.id
        UNION ALL SELECT 1 FROM governance_audit_events WHERE project_id = NEW.id
        UNION ALL SELECT 1 FROM admin_access_audit_events WHERE project_id = NEW.id
        UNION ALL SELECT 1 FROM evaluation_gate_audit_events WHERE project_id = NEW.id
        UNION ALL SELECT 1 FROM user_action_audit_events WHERE project_id = NEW.id
        UNION ALL SELECT 1 FROM external_export_page_audit_events WHERE project_id = NEW.id
    ) THEN
        RAISE EXCEPTION 'project UUID has retained audit provenance' USING ERRCODE = '23505';
    END IF;
    RETURN NEW;
END;
$$;
