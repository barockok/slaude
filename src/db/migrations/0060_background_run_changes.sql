-- What a finished background learning run changed (skills written, pages saved, lessons changed, nightly
-- coverage), as one small JSON document. Nullable, no default, no index: written once when a run
-- finishes and read by /heartbeat status. lock_timeout makes a busy table fail this one file fast
-- instead of queuing writers behind the ALTER.
SET LOCAL lock_timeout = '2s';
ALTER TABLE background_runs ADD COLUMN IF NOT EXISTS changes TEXT;
