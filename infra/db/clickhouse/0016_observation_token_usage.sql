-- A literal source in the state column means reported. No inference or backfill.
ALTER TABLE observations
    ADD COLUMN IF NOT EXISTS usage_version UInt8 DEFAULT 0,
    ADD COLUMN IF NOT EXISTS usage_invocation Enum8('unknown' = 0, 'unproven' = 1, 'excluded' = 2, 'confirmed' = 3) DEFAULT 'unknown',
    ADD COLUMN IF NOT EXISTS usage_input_tokens Nullable(UInt64) DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS usage_input_tokens_state Enum8('unknown' = 0, 'absent' = 1, 'invalid' = 2, 'duplicate' = 3, 'conflict' = 4, 'gen_ai.usage.input_tokens' = 5, 'llm.token_count.prompt' = 6) DEFAULT 'unknown',
    ADD COLUMN IF NOT EXISTS usage_output_tokens Nullable(UInt64) DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS usage_output_tokens_state Enum8('unknown' = 0, 'absent' = 1, 'invalid' = 2, 'duplicate' = 3, 'conflict' = 4, 'gen_ai.usage.output_tokens' = 5, 'llm.token_count.completion' = 6) DEFAULT 'unknown',
    ADD COLUMN IF NOT EXISTS usage_cache_read_input_tokens Nullable(UInt64) DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS usage_cache_read_input_tokens_state Enum8('unknown' = 0, 'absent' = 1, 'invalid' = 2, 'duplicate' = 3, 'conflict' = 4, 'gen_ai.usage.cache_read.input_tokens' = 5, 'llm.token_count.prompt_details.cache_read' = 6) DEFAULT 'unknown',
    ADD COLUMN IF NOT EXISTS usage_cache_write_input_tokens Nullable(UInt64) DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS usage_cache_write_input_tokens_state Enum8('unknown' = 0, 'absent' = 1, 'invalid' = 2, 'duplicate' = 3, 'conflict' = 4, 'gen_ai.usage.cache_write.input_tokens' = 5, 'llm.token_count.prompt_details.cache_write' = 6) DEFAULT 'unknown',
    ADD COLUMN IF NOT EXISTS usage_reasoning_tokens Nullable(UInt64) DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS usage_reasoning_tokens_state Enum8('unknown' = 0, 'absent' = 1, 'invalid' = 2, 'duplicate' = 3, 'conflict' = 4, 'llm.token_count.completion_details.reasoning' = 5) DEFAULT 'unknown',
    ADD COLUMN IF NOT EXISTS usage_total_tokens Nullable(UInt64) DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS usage_total_tokens_state Enum8('unknown' = 0, 'absent' = 1, 'invalid' = 2, 'duplicate' = 3, 'conflict' = 4, 'llm.token_count.total' = 5) DEFAULT 'unknown',
    ADD CONSTRAINT IF NOT EXISTS observation_token_usage_bounds CHECK
        usage_version IN (0, 1) AND ((usage_invocation = 'unknown') = (usage_version = 0))
        AND arrayAll(fact -> ((fact.1 = 0) = (usage_version = 0))
            AND ((fact.1 >= 5) = isNotNull(fact.2)) AND ifNull(fact.2, 0) <= 9007199254740991, [
            (toInt8(usage_input_tokens_state), usage_input_tokens),
            (toInt8(usage_output_tokens_state), usage_output_tokens),
            (toInt8(usage_cache_read_input_tokens_state), usage_cache_read_input_tokens),
            (toInt8(usage_cache_write_input_tokens_state), usage_cache_write_input_tokens),
            (toInt8(usage_reasoning_tokens_state), usage_reasoning_tokens),
            (toInt8(usage_total_tokens_state), usage_total_tokens)
        ]);
