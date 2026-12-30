-- Omitted evidence stays unknown, even when a legacy retained string is present.
ALTER TABLE observations
    ADD COLUMN IF NOT EXISTS retained_text_version UInt8 DEFAULT 0,
    ADD COLUMN IF NOT EXISTS input_pre_clip_bytes Nullable(UInt32) DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS input_retained_bytes Nullable(UInt16) DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS input_retention_clipped Nullable(Bool) DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS output_pre_clip_bytes Nullable(UInt32) DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS output_retained_bytes Nullable(UInt16) DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS output_retention_clipped Nullable(Bool) DEFAULT NULL,
    ADD CONSTRAINT IF NOT EXISTS observation_retained_text_bounds CHECK
        retained_text_version IN (0, 1) AND arrayAll(fact -> ifNull(
            (isNull(fact.1) AND isNull(fact.2) AND isNull(fact.3)) OR
            (retained_text_version = 1 AND isNotNull(fact.1) AND isNotNull(fact.2) AND isNotNull(fact.3)
                AND fact.2 = fact.4 AND fact.3 = fact.5
                AND if(fact.3, fact.1 > 8192 AND fact.2 BETWEEN 8189 AND 8192, fact.1 = fact.2)), 0), [
            (input_pre_clip_bytes, input_retained_bytes, input_retention_clipped, length(input_text), input_retained_truncated),
            (output_pre_clip_bytes, output_retained_bytes, output_retention_clipped, length(output_text), output_retained_truncated)
        ]);
