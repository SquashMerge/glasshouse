-- The trace page index orders by time, not target. Probe a span or the
-- trace (NULL) without walking unrelated scores on the same trace.
CREATE INDEX IF NOT EXISTS api_scores_target_idx
    ON api_scores (organization_id, project_id, trace_id, observation_id);
