-- Discovery can survive fallback. Only the writer can attest source uniqueness.
ALTER TABLE observations
    ADD COLUMN IF NOT EXISTS session_attribution_version UInt8 DEFAULT 0,
    ADD COLUMN IF NOT EXISTS session_attribution_state Enum8('unknown' = 0, 'unattributed' = 1, 'span_dot' = 2, 'span_underscore' = 3, 'resource_dot' = 4, 'resource_underscore' = 5) DEFAULT 'unknown',
    ADD CONSTRAINT IF NOT EXISTS observation_session_attribution_bounds CHECK
        (session_attribution_version = 0 AND session_attribution_state = 'unknown') OR
        (session_attribution_version = 1 AND (
            session_attribution_state = 'unattributed' OR (
                session_attribution_state IN ('span_dot', 'span_underscore', 'resource_dot', 'resource_underscore')
                AND arrayCount(t -> startsWith(t, 'session_id='), discovery) = 1
                AND arrayExists(t -> match(t, '^session_id=[a-zA-Z0-9_.:@/+-]{1,128}$'), discovery)
                AND arrayFilter(t -> startsWith(t, 'attr.session.id='), discovery) =
                    if(session_attribution_state = 'span_dot',
                        [replaceOne(arrayFirst(t -> startsWith(t, 'session_id='), discovery), 'session_id=', 'attr.session.id=')],
                        [])
            )
        ));
