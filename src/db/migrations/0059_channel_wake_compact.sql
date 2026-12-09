-- Channel session auto-compaction (PR 1, shadow): per agent and channel, the estimated size of the
-- channel session and, later, what its compactions cost. All additive; nothing reads them while
-- SLAUDE_CHANNEL_COMPACT is off. lock_timeout makes a busy table fail this one file fast instead of
-- queuing writers behind the ALTERs.
SET LOCAL lock_timeout = '2s';
ALTER TABLE channel_wake_state ADD COLUMN IF NOT EXISTS ctx_tokens_exact BIGINT;
ALTER TABLE channel_wake_state ADD COLUMN IF NOT EXISTS ctx_recorded_chars BIGINT NOT NULL DEFAULT 0;
ALTER TABLE channel_wake_state ADD COLUMN IF NOT EXISTS ctx_measured_at BIGINT;
ALTER TABLE channel_wake_state ADD COLUMN IF NOT EXISTS ctx_chars_per_token DOUBLE PRECISION;
ALTER TABLE channel_wake_state ADD COLUMN IF NOT EXISTS compactions INTEGER NOT NULL DEFAULT 0;
ALTER TABLE channel_wake_state ADD COLUMN IF NOT EXISTS compact_cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE channel_wake_state ADD COLUMN IF NOT EXISTS last_compact_at BIGINT;
ALTER TABLE channel_wake_state ADD COLUMN IF NOT EXISTS compact_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE channel_wake_state ADD COLUMN IF NOT EXISTS compact_run_id TEXT;
