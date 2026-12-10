/**
 * `bun:sqlite` driver. Executes synchronously and returns settled promises so
 * the historical sqlite behaviour (callers that never awaited) keeps working.
 * Owns the legacy incremental schema bootstrap. New tables land in
 * `src/db/migrations/` for Postgres and are mirrored here only when the
 * runtime needs them on both dialects (pending_gates, seen_events — the M2
 * durable gate state). A sqlite install moves forward via
 * `bun run migrate-sqlite`.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { Database } from "bun:sqlite";
import { ensureHome } from "../../config/home";
import type { DbClient, Row, RunResult } from "../client";

export function ensureCronPauseColumn(database: Database): void {
  const cols = database.query(`PRAGMA table_info(cron_jobs)`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "paused")) {
    database.run(`ALTER TABLE cron_jobs ADD COLUMN paused INTEGER NOT NULL DEFAULT 0`);
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  title TEXT,
  model TEXT NOT NULL,
  working_dir TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'idle',
  claude_started INTEGER NOT NULL DEFAULT 0,
  slack_team_id TEXT,
  slack_channel_id TEXT,
  slack_thread_ts TEXT,
  permission_mode TEXT NOT NULL DEFAULT 'default',
  engaged INTEGER NOT NULL DEFAULT 1,
  persona_id TEXT NOT NULL DEFAULT 'default',
  UNIQUE(slack_team_id, slack_channel_id, slack_thread_ts, persona_id)
);

CREATE INDEX IF NOT EXISTS idx_sessions_thread
  ON sessions (slack_team_id, slack_channel_id, slack_thread_ts);

CREATE TABLE IF NOT EXISTS skill_usage (
  agent_id      TEXT    NOT NULL,
  skill         TEXT    NOT NULL,
  uses          INTEGER NOT NULL DEFAULT 0,
  last_used_at  INTEGER,
  first_seen_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, skill)
);

CREATE TABLE IF NOT EXISTS skill_versions (
  scope              TEXT    NOT NULL,
  slug               TEXT    NOT NULL,
  version            INTEGER NOT NULL,
  content_hash       TEXT    NOT NULL,
  skill_md           TEXT    NOT NULL,
  skill_md_truncated INTEGER NOT NULL DEFAULT 0,
  file_count         INTEGER NOT NULL,
  total_bytes        INTEGER NOT NULL,
  captured_at        INTEGER NOT NULL,
  origin             TEXT    NOT NULL,
  PRIMARY KEY (scope, slug, version)
);

CREATE TABLE IF NOT EXISTS kb_ingest_jobs (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  status TEXT NOT NULL,
  triggered_by TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_kb_ingest_running
  ON kb_ingest_jobs (status) WHERE status = 'running';

CREATE TABLE IF NOT EXISTS ignores (
  id TEXT PRIMARY KEY,
  target_type TEXT NOT NULL CHECK(target_type IN ('user','thread')),
  user_id TEXT,
  channel_id TEXT,
  thread_ts TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  reason TEXT
);

CREATE INDEX IF NOT EXISTS idx_ignores_user
  ON ignores (target_type, user_id) WHERE target_type = 'user';

CREATE INDEX IF NOT EXISTS idx_ignores_thread
  ON ignores (target_type, channel_id, thread_ts) WHERE target_type = 'thread';

CREATE INDEX IF NOT EXISTS idx_ignores_expires
  ON ignores (expires_at) WHERE expires_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS cron_jobs (
  id TEXT PRIMARY KEY,
  slack_team_id TEXT,
  slack_channel_id TEXT,
  slack_thread_ts TEXT,
  channel_id TEXT NOT NULL,
  thread_ts TEXT,
  created_by TEXT NOT NULL,
  cron_expr TEXT NOT NULL,
  prompt TEXT NOT NULL,
  next_run_at INTEGER NOT NULL,
  last_run_at INTEGER,
  last_result TEXT,
  paused INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  persona_id TEXT NOT NULL DEFAULT 'default'
);

CREATE INDEX IF NOT EXISTS idx_cron_jobs_next_run
  ON cron_jobs (next_run_at) WHERE active = 1;

CREATE TABLE IF NOT EXISTS one_on_one_locks (
  channel_id  TEXT    NOT NULL,
  thread_ts   TEXT    NOT NULL,
  locked_user TEXT    NOT NULL,
  created_by  TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  team_id     TEXT,
  PRIMARY KEY (channel_id, thread_ts)
);

CREATE TABLE IF NOT EXISTS remote_targets (
  channel_id     TEXT    NOT NULL,
  thread_ts      TEXT    NOT NULL,
  team_id        TEXT    NOT NULL,
  user_id        TEXT    NOT NULL,
  addr           TEXT    NOT NULL,
  dir            TEXT    NOT NULL,
  lock_by_remote INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  PRIMARY KEY (channel_id, thread_ts)
);
CREATE TABLE IF NOT EXISTS environments (
  id          TEXT    PRIMARY KEY,
  team_id     TEXT    NOT NULL,
  user_id     TEXT    NOT NULL,
  name        TEXT    NOT NULL,
  kind        TEXT    NOT NULL,
  config      TEXT    NOT NULL,
  secrets     TEXT,
  default_dir TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  source              TEXT    NOT NULL DEFAULT 'user',
  definition_name     TEXT,
  definition_hash     TEXT,
  definition_revision TEXT,
  description         TEXT,
  retired_at          INTEGER,
  UNIQUE (team_id, user_id, name)
);
CREATE TABLE IF NOT EXISTS env_bindings (
  channel_id   TEXT    NOT NULL,
  thread_ts    TEXT    NOT NULL,
  env_id       TEXT    NOT NULL,
  dir          TEXT    NOT NULL,
  lock_by_env  INTEGER NOT NULL DEFAULT 0,
  endpoint     TEXT,
  generation   INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER NOT NULL,
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (channel_id, thread_ts)
);
CREATE INDEX IF NOT EXISTS idx_env_bindings_env ON env_bindings (env_id);
CREATE TABLE IF NOT EXISTS background_runs (
  id                 TEXT PRIMARY KEY,
  agent_id           TEXT NOT NULL,
  pass               TEXT NOT NULL,
  scope              TEXT NOT NULL,
  model              TEXT,
  tokens_input       INTEGER NOT NULL DEFAULT 0,
  tokens_output      INTEGER NOT NULL DEFAULT 0,
  tokens_cache_read  INTEGER NOT NULL DEFAULT 0,
  tokens_cache_write INTEGER NOT NULL DEFAULT 0,
  cost_usd           REAL NOT NULL DEFAULT 0,
  started_at         INTEGER NOT NULL,
  finished_at        INTEGER,
  outcome            TEXT,
  day                TEXT NOT NULL,
  unpriced_model     TEXT,
  changes            TEXT
);
CREATE INDEX IF NOT EXISTS idx_background_runs_agent_day ON background_runs (agent_id, day);
CREATE TABLE IF NOT EXISTS proposals (
  id          TEXT    PRIMARY KEY,
  agent_id    TEXT    NOT NULL,
  kind        TEXT    NOT NULL,
  to_kind     TEXT    NOT NULL,
  to_user     TEXT,
  scope       TEXT    NOT NULL,
  payload     TEXT    NOT NULL DEFAULT '{}',
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  status      TEXT    NOT NULL DEFAULT 'open',
  decided_by  TEXT,
  decided_at  INTEGER,
  slack_app_id  TEXT,
  slack_team_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_proposals_agent_status ON proposals (agent_id, status);
CREATE TABLE IF NOT EXISTS background_slots (
  agent_id    TEXT    NOT NULL,
  pass        TEXT    NOT NULL,
  slot        TEXT    NOT NULL,
  claimed_at  INTEGER NOT NULL,
  state       TEXT,
  PRIMARY KEY (agent_id, pass, slot)
);
CREATE TABLE IF NOT EXISTS thread_activity (
  session_id     TEXT    PRIMARY KEY,
  agent_id       TEXT    NOT NULL,
  turns          INTEGER NOT NULL DEFAULT 0,
  last_turn_at   INTEGER NOT NULL,
  summarized_at  INTEGER,
  scope          TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_thread_activity_agent ON thread_activity (agent_id, last_turn_at);
CREATE TABLE IF NOT EXISTS commitments (
  agent_id         TEXT    NOT NULL,
  source           TEXT    NOT NULL,
  slug             TEXT    NOT NULL,
  persona_id       TEXT    NOT NULL DEFAULT 'default',
  team_id          TEXT,
  channel_id       TEXT    NOT NULL,
  thread_ts        TEXT    NOT NULL,
  beneficiary      TEXT    NOT NULL,
  run_as           TEXT,
  due_text         TEXT    NOT NULL,
  due_kind         TEXT    NOT NULL,
  check_text       TEXT    NOT NULL DEFAULT '',
  on_no_change     TEXT    NOT NULL DEFAULT 'silent',
  next_check_at    INTEGER NOT NULL,
  expires_at       INTEGER NOT NULL,
  status           TEXT    NOT NULL DEFAULT 'open',
  checks           INTEGER NOT NULL DEFAULT 0,
  last_checked_at  INTEGER,
  created_at       INTEGER NOT NULL,
  PRIMARY KEY (agent_id, source, slug)
);
CREATE INDEX IF NOT EXISTS idx_commitments_due ON commitments (agent_id, status, next_check_at);
CREATE TABLE IF NOT EXISTS proactive_posts (
  id          TEXT    PRIMARY KEY,
  agent_id    TEXT    NOT NULL,
  audience    TEXT    NOT NULL,
  recipient   TEXT    NOT NULL,
  topic       TEXT    NOT NULL,
  text_hash   TEXT    NOT NULL,
  evidence_hash TEXT,
  channel_id  TEXT    NOT NULL,
  message_ts  TEXT,
  team_id     TEXT,
  posted_at   INTEGER NOT NULL,
  text        TEXT,
  context     TEXT,
  app_id      TEXT
);
CREATE TABLE IF NOT EXISTS heartbeat_wake_state (
  agent_id       TEXT    NOT NULL PRIMARY KEY,
  next_check_at  INTEGER,
  last_wake_at   INTEGER,
  finished_at    INTEGER,
  last_outcome   TEXT,
  failures       INTEGER NOT NULL DEFAULT 0,
  checklist_hash TEXT,
  updated_at     INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS channel_wake_state (
  agent_id       TEXT    NOT NULL,
  channel_id     TEXT    NOT NULL,
  next_check_at  INTEGER,
  last_wake_at   INTEGER,
  finished_at    INTEGER,
  last_outcome   TEXT,
  failures       INTEGER NOT NULL DEFAULT 0,
  checklist_hash TEXT,
  open_run_id    TEXT,
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (agent_id, channel_id)
);
CREATE INDEX IF NOT EXISTS idx_channel_wake_open_run ON channel_wake_state (open_run_id);

CREATE TABLE IF NOT EXISTS heartbeat_watermarks (
  agent_id   TEXT    NOT NULL,
  source     TEXT    NOT NULL,
  since      INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, source)
);
CREATE INDEX IF NOT EXISTS idx_proactive_posts_recipient ON proactive_posts (agent_id, recipient, posted_at);
CREATE INDEX IF NOT EXISTS idx_proactive_posts_message ON proactive_posts (channel_id, message_ts);
CREATE TABLE IF NOT EXISTS remote_keys (
  team_id     TEXT    NOT NULL,
  user_id     TEXT    NOT NULL,
  public_key  TEXT    NOT NULL,
  private_key TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (team_id, user_id)
);

CREATE TABLE IF NOT EXISTS accounts (
  id         TEXT PRIMARY KEY,
  issuer     TEXT    NOT NULL,
  subject    TEXT    NOT NULL,
  email      TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  email_proven INTEGER NOT NULL DEFAULT 0,
  UNIQUE (issuer, subject)
);

CREATE TABLE IF NOT EXISTS link_token_uses (
  jti           TEXT    PRIMARY KEY,
  team_id       TEXT    NOT NULL,
  slack_user_id TEXT    NOT NULL,
  used_at       INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_link_token_uses_expires ON link_token_uses (expires_at);

CREATE TABLE IF NOT EXISTS slack_identities (
  team_id       TEXT    NOT NULL,
  slack_user_id TEXT    NOT NULL,
  account_id    TEXT    NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  linked_at     INTEGER NOT NULL,
  linked_via    TEXT    NOT NULL,
  PRIMARY KEY (team_id, slack_user_id)
);

CREATE INDEX IF NOT EXISTS idx_slack_identities_account
  ON slack_identities (account_id);

CREATE TABLE IF NOT EXISTS users (
  id           TEXT   PRIMARY KEY,
  kind         TEXT   NOT NULL DEFAULT 'person',
  display_name TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bindings (
  id          TEXT   PRIMARY KEY,
  user_id     TEXT   NOT NULL REFERENCES users (id),
  service     TEXT   NOT NULL,
  kind        TEXT   NOT NULL,
  workspace   TEXT   NOT NULL DEFAULT '',
  value       TEXT   NOT NULL,
  state       TEXT   NOT NULL DEFAULT 'observed',
  source      TEXT   NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  verified_at INTEGER,
  UNIQUE (service, kind, workspace, value),
  CHECK (state IN ('declared', 'observed', 'verified')),
  CHECK (service <> 'slack' OR workspace <> '')
);
CREATE INDEX IF NOT EXISTS idx_bindings_user ON bindings (user_id);

CREATE TABLE IF NOT EXISTS boundaries (
  id           TEXT   PRIMARY KEY,
  kind         TEXT   NOT NULL DEFAULT 'channel',
  display_name TEXT,
  service      TEXT   NOT NULL,
  workspace    TEXT   NOT NULL DEFAULT '',
  value        TEXT   NOT NULL,
  state        TEXT   NOT NULL DEFAULT 'observed',
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  UNIQUE (service, workspace, value),
  CHECK (state IN ('declared', 'observed', 'verified')),
  CHECK (service <> 'slack' OR workspace <> '')
);

CREATE TABLE IF NOT EXISTS user_aliases (
  old_id         TEXT   PRIMARY KEY,
  user_id        TEXT   NOT NULL REFERENCES users (id),
  merged_at      INTEGER NOT NULL,
  audit_event_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_user_aliases_user ON user_aliases (user_id);

CREATE TABLE IF NOT EXISTS user_merges (
  id             TEXT   PRIMARY KEY,
  created_at     INTEGER NOT NULL,
  kind           TEXT   NOT NULL,
  survivor_id    TEXT   NOT NULL,
  loser_id       TEXT   NOT NULL,
  state          TEXT   NOT NULL DEFAULT 'applied',
  actor          TEXT   NOT NULL DEFAULT '',
  proof          TEXT   NOT NULL DEFAULT '{}',
  moved          TEXT   NOT NULL DEFAULT '{}',
  audit_event_id TEXT,
  undo_until     INTEGER NOT NULL,
  undone_at      INTEGER,
  undone_by      TEXT,
  notice_state   TEXT   NOT NULL DEFAULT 'pending',
  CHECK (kind IN ('proof', 'console')),
  CHECK (state IN ('applied', 'undone')),
  CHECK (notice_state IN ('pending', 'sent', 'failed', 'skipped')),
  CHECK (survivor_id <> loser_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_merges_loser_applied ON user_merges (loser_id) WHERE state = 'applied';
CREATE INDEX IF NOT EXISTS idx_user_merges_survivor ON user_merges (survivor_id);

CREATE TABLE IF NOT EXISTS merge_proposals (
  id          TEXT   PRIMARY KEY,
  created_at  INTEGER NOT NULL,
  user_a      TEXT   NOT NULL,
  user_b      TEXT   NOT NULL,
  reason      TEXT   NOT NULL,
  state       TEXT   NOT NULL DEFAULT 'open',
  evidence    TEXT   NOT NULL DEFAULT '{}',
  resolved_by TEXT,
  resolved_at INTEGER,
  UNIQUE (user_a, user_b, reason),
  CHECK (reason IN ('conflict', 'two-emails')),
  CHECK (state IN ('open', 'dismissed', 'merged')),
  CHECK (user_a <> user_b)
);
CREATE INDEX IF NOT EXISTS idx_merge_proposals_state ON merge_proposals (state);

CREATE TABLE IF NOT EXISTS merge_vetoes (
  id         TEXT   PRIMARY KEY,
  key_a      TEXT   NOT NULL,
  key_b      TEXT   NOT NULL,
  created_by TEXT   NOT NULL,
  created_at INTEGER NOT NULL,
  merge_id   TEXT,
  UNIQUE (key_a, key_b),
  CHECK (key_a <> key_b)
);
CREATE INDEX IF NOT EXISTS idx_merge_vetoes_b ON merge_vetoes (key_b);

-- Gateway-owned MCP credentials, one owner per row (see 0008_mcp_credentials.sql).
CREATE TABLE IF NOT EXISTS mcp_credentials (
  id            TEXT    PRIMARY KEY,
  account_id    TEXT    REFERENCES accounts (id) ON DELETE CASCADE,
  agent_tenant  TEXT,
  agent_persona TEXT,
  server_key    TEXT    NOT NULL,
  payload       TEXT    NOT NULL,
  expires_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  CHECK ((account_id IS NOT NULL) <> (agent_tenant IS NOT NULL)),
  CHECK ((agent_tenant IS NULL) = (agent_persona IS NULL)),
  UNIQUE (account_id, server_key),
  UNIQUE (agent_tenant, agent_persona, server_key)
);

-- Operator tombstones for the read-time memory union (see 0052_domain_memory_credentials.sql).
CREATE TABLE IF NOT EXISTS slice_tombstones (
  user_id    TEXT    NOT NULL,
  source_id  TEXT    NOT NULL,
  created_by TEXT    NOT NULL,
  reason     TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, source_id)
);

-- Memory places registry (see 0054_memory_scopes.sql).
CREATE TABLE IF NOT EXISTS memory_scopes (
  source_id   TEXT    PRIMARY KEY,
  agent_id    TEXT    NOT NULL,
  boundary_id TEXT    NOT NULL,
  kind        TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  UNIQUE (agent_id, boundary_id)
);

-- A parked paste-back /mcp connect (see 0010_slack_oauth_flows.sql).
CREATE TABLE IF NOT EXISTS slack_oauth_flows (
  flow_key   TEXT    PRIMARY KEY,
  payload    TEXT    NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_slack_oauth_flows_expires ON slack_oauth_flows (expires_at);

-- One in-flight portal OAuth authorization (see 0009_portal_oauth_flows.sql).
CREATE TABLE IF NOT EXISTS portal_oauth_flows (
  id         TEXT    PRIMARY KEY,
  account_id TEXT    NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  payload    TEXT    NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_portal_oauth_flows_expires ON portal_oauth_flows (expires_at);

CREATE TABLE IF NOT EXISTS mention_only_threads (
  channel_id TEXT    NOT NULL,
  thread_ts  TEXT    NOT NULL,
  created_by TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (channel_id, thread_ts)
);

CREATE TABLE IF NOT EXISTS soul_overrides (
  field      TEXT    NOT NULL CHECK(field IN
              ('trustedChannels','allowedChannels','dmAllowedUsers','blockedUsers')),
  value      TEXT    NOT NULL,
  action     TEXT    NOT NULL CHECK(action IN ('add','remove')),
  created_by TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (field, value)
);

CREATE TABLE IF NOT EXISTS memory_turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  user_text TEXT NOT NULL,
  assistant_text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_turns_session ON memory_turns (session_id, ts);

CREATE TABLE IF NOT EXISTS memory_facts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT,
  scope TEXT NOT NULL DEFAULT 'session',
  ts INTEGER NOT NULL,
  fact TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_facts_session ON memory_facts (session_id);
CREATE INDEX IF NOT EXISTS idx_memory_facts_scope ON memory_facts (scope);

CREATE TABLE IF NOT EXISTS pending_gates (
  id          TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('perm', 'approval', 'mcp_connect')),
  payload     TEXT NOT NULL DEFAULT '{}',
  status      TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'cancelled')),
  resolved_by TEXT,
  resolved_at INTEGER,
  expires_at  INTEGER,
  created_at  INTEGER NOT NULL,
  instance_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_pending_gates_session ON pending_gates (session_id);
CREATE INDEX IF NOT EXISTS idx_pending_gates_open
  ON pending_gates (expires_at) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS seen_events (
  event_id TEXT PRIMARY KEY,
  ts       INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_seen_events_ts ON seen_events (ts);

CREATE TABLE IF NOT EXISTS audit_events (
  id          TEXT    PRIMARY KEY,
  persona     TEXT,
  at          INTEGER NOT NULL,
  actor_kind  TEXT    NOT NULL,
  actor_id    TEXT    NOT NULL,
  action      TEXT    NOT NULL,
  target_kind TEXT,
  target_id   TEXT,
  decision    TEXT,
  session_id  TEXT,
  channel_id  TEXT,
  thread_ts   TEXT,
  summary     TEXT    NOT NULL DEFAULT '',
  details     TEXT    NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_audit_events_scope ON audit_events (persona, id);
CREATE INDEX IF NOT EXISTS idx_audit_events_session ON audit_events (session_id, id);
CREATE INDEX IF NOT EXISTS idx_audit_events_actor ON audit_events (actor_id, id);
CREATE INDEX IF NOT EXISTS idx_audit_events_action_target ON audit_events (action, target_id);
CREATE INDEX IF NOT EXISTS idx_audit_events_actor_kind ON audit_events (actor_kind, actor_id);

CREATE TABLE IF NOT EXISTS agent_grants (
  id           TEXT    PRIMARY KEY,
  persona      TEXT    NOT NULL,
  subject_kind TEXT    NOT NULL,
  subject_id   TEXT    NOT NULL,
  role         TEXT    NOT NULL,
  deny         INTEGER NOT NULL DEFAULT 0,
  dm_only      INTEGER NOT NULL DEFAULT 0,
  created_by   TEXT    NOT NULL,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER,
  note         TEXT,
  subject_ref     TEXT,
  subject_user_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_grants_persona ON agent_grants (persona);

CREATE TABLE IF NOT EXISTS guardrails (
  slug       TEXT    PRIMARY KEY,
  md         TEXT    NOT NULL,
  sha        TEXT    NOT NULL,
  source     TEXT    NOT NULL,
  version    INTEGER NOT NULL,
  enabled    INTEGER NOT NULL DEFAULT 1,
  hmac       TEXT    NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS guardrail_overrides (
  slug       TEXT    PRIMARY KEY,
  md         TEXT    NOT NULL,
  base_sha   TEXT    NOT NULL,
  version    INTEGER NOT NULL,
  author     TEXT    NOT NULL,
  hmac       TEXT    NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS guardrails_manifest (
  id         TEXT    PRIMARY KEY DEFAULT 'manifest',
  version    INTEGER NOT NULL,
  entries    TEXT    NOT NULL,
  hmac       TEXT    NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS node_plugins (
  node_id     TEXT    NOT NULL,
  instance_id TEXT    NOT NULL,
  labels      TEXT    NOT NULL,
  reported_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  credential_iat INTEGER NOT NULL,
  report      TEXT    NOT NULL,
  PRIMARY KEY (node_id, instance_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_node_plugins_instance ON node_plugins (instance_id);
`;

/** Create tables + apply the incremental column migrations on an existing sqlite file. */
export function bootstrapSqliteSchema(db: Database): void {
  for (const stmt of SCHEMA.split(";")) {
    const s = stmt.trim();
    if (s) db.run(s);
  }

  // Migration: skill_usage became agent-scoped (pg 0024). The legacy table
  // (skill, uses, last_used_at) never had a writer, so it is replaced, not copied.
  const usageCols = db.query(`PRAGMA table_info(skill_usage)`).all() as Array<{ name: string }>;
  if (!usageCols.some((c) => c.name === "agent_id")) {
    db.run(`DROP TABLE skill_usage`);
    for (const stmt of SCHEMA.split(";")) {
      if (/CREATE TABLE IF NOT EXISTS skill_usage\b/.test(stmt)) db.run(stmt.trim());
    }
  }

  // Migration: a proactive post keeps its text and context (pg 0030).
  const postCols = db.query(`PRAGMA table_info(proactive_posts)`).all() as Array<{ name: string }>;
  if (!postCols.some((c) => c.name === "text")) db.run(`ALTER TABLE proactive_posts ADD COLUMN text TEXT`);
  if (!postCols.some((c) => c.name === "context")) db.run(`ALTER TABLE proactive_posts ADD COLUMN context TEXT`);
  if (!postCols.some((c) => c.name === "app_id")) db.run(`ALTER TABLE proactive_posts ADD COLUMN app_id TEXT`);

  // Migration: a run records the reported model it could not price (pg 0027).
  const runCols = db.query(`PRAGMA table_info(background_runs)`).all() as Array<{ name: string }>;
  if (!runCols.some((c) => c.name === "unpriced_model")) db.run(`ALTER TABLE background_runs ADD COLUMN unpriced_model TEXT`);
  // Migration: what a finished run changed, as JSON (pg 0060).
  if (!runCols.some((c) => c.name === "changes")) db.run(`ALTER TABLE background_runs ADD COLUMN changes TEXT`);

  // Migration: proposals record the Slack app their card was posted as (pg 0026).
  const proposalCols = db.query(`PRAGMA table_info(proposals)`).all() as Array<{ name: string }>;
  if (!proposalCols.some((c) => c.name === "slack_app_id")) db.run(`ALTER TABLE proposals ADD COLUMN slack_app_id TEXT`);
  if (!proposalCols.some((c) => c.name === "slack_team_id")) db.run(`ALTER TABLE proposals ADD COLUMN slack_team_id TEXT`);

  // Migration: background slots carry state to the next period (pg 0025).
  const slotCols = db.query(`PRAGMA table_info(background_slots)`).all() as Array<{ name: string }>;
  if (!slotCols.some((c) => c.name === "state")) db.run(`ALTER TABLE background_slots ADD COLUMN state TEXT`);

  // Migration: backfill permission_mode column on existing dbs.
  const sessionCols = db.query(`PRAGMA table_info(sessions)`).all() as Array<{ name: string }>;
  if (!sessionCols.some((c) => c.name === "permission_mode")) {
    db.run(`ALTER TABLE sessions ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'default'`);
  }
  // Migration: per-thread engagement flag (disengage must survive restarts).
  if (!sessionCols.some((c) => c.name === "engaged")) {
    db.run(`ALTER TABLE sessions ADD COLUMN engaged INTEGER NOT NULL DEFAULT 1`);
  }
  // Migration: multi-persona support. persona_id differentiates sessions for different
  // personas in the same thread. Existing rows get 'default' (the single-bot persona).
  // SQLite has no DROP CONSTRAINT, so we rebuild the table to replace the old unique
  // index (team, channel, thread) with the new (team, channel, thread, persona_id).
  // Wrapped in a transaction: a crash between the rename and the copy would leave
  // `sessions_old` orphaned and the guard above satisfied by a freshly-created empty
  // `sessions`, silently losing every thread→session mapping.
  if (!sessionCols.some((c) => c.name === "persona_id")) {
    db.transaction(() => {
      db.run(`ALTER TABLE sessions RENAME TO sessions_old`);
      db.run(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          title TEXT,
          model TEXT NOT NULL,
          working_dir TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'idle',
          claude_started INTEGER NOT NULL DEFAULT 0,
          slack_team_id TEXT,
          slack_channel_id TEXT,
          slack_thread_ts TEXT,
          permission_mode TEXT NOT NULL DEFAULT 'default',
          engaged INTEGER NOT NULL DEFAULT 1,
          persona_id TEXT NOT NULL DEFAULT 'default',
          UNIQUE(slack_team_id, slack_channel_id, slack_thread_ts, persona_id)
        )
      `);
      db.run(`
        INSERT INTO sessions
          (id, created_at, updated_at, title, model, working_dir, status,
           claude_started, slack_team_id, slack_channel_id, slack_thread_ts,
           permission_mode, engaged, persona_id)
        SELECT id, created_at, updated_at, title, model, working_dir, status,
           claude_started, slack_team_id, slack_channel_id, slack_thread_ts,
           permission_mode, engaged, 'default'
        FROM sessions_old
      `);
      db.run(`DROP TABLE sessions_old`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_sessions_thread ON sessions (slack_team_id, slack_channel_id, slack_thread_ts)`);
    })();
  }

  // Migration: add Slack key columns to cron_jobs for real thread sessions.
  const cronCols = db.query(`PRAGMA table_info(cron_jobs)`).all() as Array<{ name: string }>;
  if (!cronCols.some((c) => c.name === "slack_team_id")) {
    db.run(`ALTER TABLE cron_jobs ADD COLUMN slack_team_id TEXT`);
  }
  if (!cronCols.some((c) => c.name === "slack_channel_id")) {
    db.run(`ALTER TABLE cron_jobs ADD COLUMN slack_channel_id TEXT`);
  }
  if (!cronCols.some((c) => c.name === "slack_thread_ts")) {
    db.run(`ALTER TABLE cron_jobs ADD COLUMN slack_thread_ts TEXT`);
  }
  // Backfill: copy channel_id → slack_channel_id, thread_ts → slack_thread_ts for existing rows
  // so cron jobs created before this migration continue to work.
  const hasBackfill = db.query("SELECT 1 FROM cron_jobs WHERE slack_channel_id IS NULL LIMIT 1").get();
  if (hasBackfill) {
    db.run(`UPDATE cron_jobs SET slack_channel_id = channel_id, slack_thread_ts = thread_ts WHERE slack_channel_id IS NULL`);
  }

  // Migration: add channel-vs-thread posting target to cron_jobs.
  if (!cronCols.some((c) => c.name === "target")) {
    db.run(`ALTER TABLE cron_jobs ADD COLUMN target TEXT NOT NULL DEFAULT 'thread'`);
  }

  // Migration: add per-job active-session behavior. 'fire' (default) runs the job
  // even when a human is live in the target thread/channel; 'skip' defers that run.
  if (!cronCols.some((c) => c.name === "when_active")) {
    db.run(`ALTER TABLE cron_jobs ADD COLUMN when_active TEXT NOT NULL DEFAULT 'fire'`);
  }

  // Migration: open-mode 1on1 — initiator can open the session to guests with a scope constraint.
  const oooLockCols = db.query(`PRAGMA table_info(one_on_one_locks)`).all() as Array<{ name: string }>;
  if (!oooLockCols.some((c) => c.name === "open_scope")) {
    db.run(`ALTER TABLE one_on_one_locks ADD COLUMN open_scope TEXT`);
  }

  // Migration: access on internal ids (pg 0040). All additive and nullable.
  if (!oooLockCols.some((c) => c.name === "team_id")) db.run(`ALTER TABLE one_on_one_locks ADD COLUMN team_id TEXT`);
  const acctCols = db.query(`PRAGMA table_info(accounts)`).all() as Array<{ name: string }>;
  if (!acctCols.some((c) => c.name === "email_proven")) {
    db.run(`ALTER TABLE accounts ADD COLUMN email_proven INTEGER NOT NULL DEFAULT 0`);
  }
  const grantCols = db.query(`PRAGMA table_info(agent_grants)`).all() as Array<{ name: string }>;
  if (!grantCols.some((c) => c.name === "subject_ref")) db.run(`ALTER TABLE agent_grants ADD COLUMN subject_ref TEXT`);
  if (!grantCols.some((c) => c.name === "subject_user_id")) db.run(`ALTER TABLE agent_grants ADD COLUMN subject_user_id TEXT`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_agent_grants_subject_user ON agent_grants (subject_user_id)`);

  // Migration: domain sessions, slice D (pg 0042 to 0050). The boundary a row
  // belongs to (soft reference, no foreign key) and the opaque thread locator.
  // Additive and nullable. Placed after the persona_id rebuild above, which
  // recreates `sessions` from a fixed column list.
  for (const [table, withLocator] of [
    ["one_on_one_locks", true],
    ["mention_only_threads", true],
    ["ignores", true],
    ["cron_jobs", true],
    ["commitments", true],
    ["env_bindings", true],
    ["proactive_posts", false],
    ["channel_wake_state", false],
    ["sessions", true],
  ] as const) {
    const have = (db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
    if (!have.includes("boundary_id")) db.run(`ALTER TABLE ${table} ADD COLUMN boundary_id TEXT`);
    if (withLocator && !have.includes("locator")) db.run(`ALTER TABLE ${table} ADD COLUMN locator TEXT`);
  }

  // Migration: the thread head marker (pg 0053). Nullable, no default: set once by compare-and-set
  // when the head is claimed for a turn's prompt (no backfill: see THREAD_HEAD_EPOCH_MS). Placed after the persona_id rebuild above.
  {
    const sessCols = (db.query(`PRAGMA table_info(sessions)`).all() as Array<{ name: string }>).map((c) => c.name);
    if (!sessCols.includes("thread_head_at")) db.run(`ALTER TABLE sessions ADD COLUMN thread_head_at INTEGER`);
  }

  // Migration: the box a session is pinned to (pg 0058). Both nullable, no default, no index.
  // The box tables themselves (pg 0055 to 0057) are Postgres only, like personas: a box is
  // declared by a persona sync, which sqlite does not run.
  {
    const sessCols = (db.query(`PRAGMA table_info(sessions)`).all() as Array<{ name: string }>).map((c) => c.name);
    if (!sessCols.includes("box_name")) db.run(`ALTER TABLE sessions ADD COLUMN box_name TEXT`);
    if (!sessCols.includes("box_digest")) db.run(`ALTER TABLE sessions ADD COLUMN box_digest TEXT`);
  }

  // Migration: channel session auto-compaction state (pg 0059). All additive: the session's
  // estimated size and what its compactions cost. Nothing reads them while SLAUDE_CHANNEL_COMPACT is off.
  {
    const have = (db.query(`PRAGMA table_info(channel_wake_state)`).all() as Array<{ name: string }>).map((c) => c.name);
    for (const [name, ddl] of [
      ["ctx_tokens_exact", "INTEGER"],
      ["ctx_recorded_chars", "INTEGER NOT NULL DEFAULT 0"],
      ["ctx_measured_at", "INTEGER"],
      ["ctx_chars_per_token", "REAL"],
      ["compactions", "INTEGER NOT NULL DEFAULT 0"],
      ["compact_cost_usd", "REAL NOT NULL DEFAULT 0"],
      ["last_compact_at", "INTEGER"],
      ["compact_failures", "INTEGER NOT NULL DEFAULT 0"],
      ["compact_run_id", "TEXT"],
    ] as const) {
      if (!have.includes(name)) db.run(`ALTER TABLE channel_wake_state ADD COLUMN ${name} ${ddl}`);
    }
  }

  // Migration: the credential bookkeeping pointer (pg 0052). Nullable and never read for a
  // decision. SQLite cannot add the pg CHECK (user_id IS NULL OR account_id IS NOT NULL)
  // without a rebuild; src/db/credential-pointers.ts enforces it here.
  const credCols = db.query(`PRAGMA table_info(mcp_credentials)`).all() as Array<{ name: string }>;
  if (!credCols.some((c) => c.name === "user_id")) {
    db.run(`ALTER TABLE mcp_credentials ADD COLUMN user_id TEXT REFERENCES users (id) ON DELETE SET NULL`);
  }
  db.run(`CREATE INDEX IF NOT EXISTS idx_mcp_credentials_user ON mcp_credentials (user_id)`);

  // Migration: record the /1on1 lock owner active when the job was created. Cron
  // runs for DM/channel-target jobs key on a synthetic `cron:<id>` thread that
  // carries no 1on1 lock, so #startSession's thread-lock lookup can't find the
  // initiator — without this the child would boot with the agent's OAuth tokens
  // instead of the initiator's. NULL = created outside a 1on1 (no isolation).
  if (!cronCols.some((c) => c.name === "oauth_user")) {
    db.run(`ALTER TABLE cron_jobs ADD COLUMN oauth_user TEXT`);
  }

  // Migration: multi-persona. Which persona owns the job — the scheduler keys the
  // run's thread on it so the fire resolves the persona's session (soul + brain
  // slice + config dir). Existing jobs get 'default' (single-bot persona).
  if (!cronCols.some((c) => c.name === "persona_id")) {
    db.run(`ALTER TABLE cron_jobs ADD COLUMN persona_id TEXT NOT NULL DEFAULT 'default'`);
  }

  // Migration: the Slack app the job was created under (mirrors pg migration
  // 0013), so a run posts as that app when several are registered.
  if (!cronCols.some((c) => c.name === "slack_app_id")) {
    db.run(`ALTER TABLE cron_jobs ADD COLUMN slack_app_id TEXT`);
  }
  // Same for sessions (also pg 0013), so panel-sourced turns carry the app.
  // Read fresh: the persona_id migration above may have rebuilt the table.
  const sessionAppCols = db.query(`PRAGMA table_info(sessions)`).all() as Array<{ name: string }>;
  if (!sessionAppCols.some((c) => c.name === "slack_app_id")) {
    db.run(`ALTER TABLE sessions ADD COLUMN slack_app_id TEXT`);
  }

  // Migration: environment definitions (pg 0051). All additive. sqlite has no
  // tenant column, so the definition index is on the name alone (definition
  // sync is a database-tenant feature and runs on pg only).
  const envCols = db.query(`PRAGMA table_info(environments)`).all() as Array<{ name: string }>;
  if (!envCols.some((c) => c.name === "source")) db.run(`ALTER TABLE environments ADD COLUMN source TEXT NOT NULL DEFAULT 'user'`);
  for (const c of ["definition_name", "definition_hash", "definition_revision", "description"]) {
    if (!envCols.some((x) => x.name === c)) db.run(`ALTER TABLE environments ADD COLUMN ${c} TEXT`);
  }
  if (!envCols.some((c) => c.name === "retired_at")) db.run(`ALTER TABLE environments ADD COLUMN retired_at INTEGER`);
  db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_environments_definition ON environments (definition_name) WHERE definition_name IS NOT NULL`);

  // Migration: add pause lifecycle state. `active` remains the soft-delete bit;
  // paused jobs stay listed but don't fire on schedule.
  ensureCronPauseColumn(db);

  // Migration: stamp pending gates with the minting process's instance id
  // (mirrors pg migration 0006) so a replica can tell its own orphans from a
  // live sibling's rows.
  const gateCols = db.query(`PRAGMA table_info(pending_gates)`).all() as Array<{ name: string }>;
  if (!gateCols.some((c) => c.name === "instance_id")) {
    db.run(`ALTER TABLE pending_gates ADD COLUMN instance_id TEXT`);
  }
}

/** Set while a transaction body runs, so a nested `transaction` does not wait for its own lock. */
const inTransaction = new AsyncLocalStorage<SqliteClient>();

class SqliteClient implements DbClient {
  readonly dialect = "sqlite" as const;
  readonly driver = "bun-sqlite";
  constructor(readonly raw: Database) {}
  /** One connection cannot interleave two transactions: later ones queue behind the running one. */
  #txTail: Promise<unknown> = Promise.resolve();

  query<T = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
    try {
      return Promise.resolve(this.raw.query(sql).all(...(params as any[])) as T[]);
    } catch (e) {
      return Promise.reject(e);
    }
  }

  one<T = Row>(sql: string, params: unknown[] = []): Promise<T | null> {
    try {
      return Promise.resolve((this.raw.query(sql).get(...(params as any[])) as T | null) ?? null);
    } catch (e) {
      return Promise.reject(e);
    }
  }

  run(sql: string, params: unknown[] = []): Promise<RunResult> {
    try {
      const r = this.raw.run(sql, params as any[]);
      return Promise.resolve({ changes: r.changes });
    } catch (e) {
      return Promise.reject(e);
    }
  }

  exec(sql: string): Promise<void> {
    try {
      this.raw.exec(sql);
      return Promise.resolve();
    } catch (e) {
      return Promise.reject(e);
    }
  }

  async transaction<T>(fn: (tx: DbClient) => Promise<T>, opts?: { immediate?: boolean }): Promise<T> {
    // Nested (same async context): no queueing, as before (a nested BEGIN fails loudly).
    if (inTransaction.getStore() === this) return this.#run(fn, opts?.immediate);
    const prev = this.#txTail;
    let release!: () => void;
    this.#txTail = new Promise<void>((r) => (release = r));
    await prev.catch(() => {});
    try {
      return await inTransaction.run(this, () => this.#run(fn, opts?.immediate));
    } finally {
      release();
    }
  }

  async #run<T>(fn: (tx: DbClient) => Promise<T>, immediate?: boolean): Promise<T> {
    this.raw.exec(immediate ? "BEGIN IMMEDIATE" : "BEGIN");
    try {
      const out = await fn(this);
      this.raw.exec("COMMIT");
      return out;
    } catch (e) {
      this.raw.exec("ROLLBACK");
      throw e;
    }
  }

  close(): Promise<void> {
    this.raw.close();
    return Promise.resolve();
  }
}

/** Open (create if missing) a sqlite file and apply the legacy bootstrap. */
export function openSqlite(path: string, opts: { bootstrap?: boolean } = {}): SqliteClient {
  if (path !== ":memory:") ensureHome();
  const raw = new Database(path, { create: true });
  raw.run("PRAGMA journal_mode = WAL;");
  raw.run("PRAGMA foreign_keys = ON;");
  if (opts.bootstrap !== false) bootstrapSqliteSchema(raw);
  return new SqliteClient(raw);
}

export type { SqliteClient };
