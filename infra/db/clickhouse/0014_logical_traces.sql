-- Empty ranks identify legacy summaries without root provenance. No payload backfill.
ALTER TABLE traces ADD COLUMN IF NOT EXISTS span_rank String DEFAULT '';
ALTER TABLE observations ADD COLUMN IF NOT EXISTS span_rank String DEFAULT '';
