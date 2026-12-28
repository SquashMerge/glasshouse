-- Exact, redacted key/value tokens on their owning span. Empty default for old writers.
ALTER TABLE observations
    ADD COLUMN IF NOT EXISTS discovery Array(String) DEFAULT [],
    ADD INDEX IF NOT EXISTS idx_discovery discovery TYPE bloom_filter(0.001) GRANULARITY 1,
    ADD CONSTRAINT IF NOT EXISTS discovery_bounds CHECK length(discovery) <= 12 AND arrayAll(x -> length(x) <= 160, discovery);

-- Retrieve all summary fragments of a matching trace, including those outside the window.
ALTER TABLE traces ADD INDEX IF NOT EXISTS idx_trace_lookup trace_id TYPE bloom_filter(0.001) GRANULARITY 1;
