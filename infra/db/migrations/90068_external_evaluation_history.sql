CREATE INDEX IF NOT EXISTS external_evaluation_history ON external_evaluation_seals
    (organization_id, project_id, sealed_at DESC, run_id DESC);
