import { db } from "./schema";
import { boundaryOnly } from "./boundary-columns";

/**
 * Per agent and channel, when it next needs to look and how its last wake went
 * (migration 0037), for channel session mode. Times are epoch ms. Database
 * only: the decisions are in src/proactive/wake-gate.ts.
 */
export interface WakeState {
  agentId: string;
  nextCheckAt: number | null;
  lastWakeAt: number | null;
  /** When the agent last called finish_round. */
  finishedAt: number | null;
  lastOutcome: string | null;
  failures: number;
  checklistHash: string | null;
}

export type WakeRow = {
  agent_id: string;
  next_check_at: number | string | null;
  last_wake_at: number | string | null;
  finished_at: number | string | null;
  last_outcome: string | null;
  failures: number | string;
  checklist_hash: string | null;
};

const num = (v: number | string | null): number | null => (v === null ? null : Number(v));

function toWakeState(r: WakeRow): WakeState {
  return {
    agentId: r.agent_id,
    nextCheckAt: num(r.next_check_at),
    lastWakeAt: num(r.last_wake_at),
    finishedAt: num(r.finished_at),
    lastOutcome: r.last_outcome,
    failures: Number(r.failures),
    checklistHash: r.checklist_hash,
  };
}

/**
 * Channel session auto-compaction state (migration 0059): the estimated size of the
 * channel's session and what its compactions cost. Sizes are tokens, `ctxRecordedChars`
 * the characters recorded since the last measurement.
 */
export interface CompactState {
  ctxTokensExact: number | null;
  ctxRecordedChars: number;
  ctxMeasuredAt: number | null;
  ctxCharsPerToken: number | null;
  compactions: number;
  compactCostUsd: number;
  lastCompactAt: number | null;
  compactFailures: number;
  compactRunId: string | null;
}

export type ChannelWakeState = WakeState & CompactState & { channelId: string };

type Row = WakeRow & {
  channel_id: string;
  ctx_tokens_exact: number | string | null;
  ctx_recorded_chars: number | string;
  ctx_measured_at: number | string | null;
  ctx_chars_per_token: number | string | null;
  compactions: number | string;
  compact_cost_usd: number | string;
  last_compact_at: number | string | null;
  compact_failures: number | string;
  compact_run_id: string | null;
};

function toChannelState(r: Row): ChannelWakeState {
  return {
    ...toWakeState(r),
    channelId: r.channel_id,
    ctxTokensExact: num(r.ctx_tokens_exact),
    ctxRecordedChars: Number(r.ctx_recorded_chars),
    ctxMeasuredAt: num(r.ctx_measured_at),
    ctxCharsPerToken: num(r.ctx_chars_per_token),
    compactions: Number(r.compactions),
    compactCostUsd: Number(r.compact_cost_usd),
    lastCompactAt: num(r.last_compact_at),
    compactFailures: Number(r.compact_failures),
    compactRunId: r.compact_run_id,
  };
}

export async function get(agentId: string, channelId: string): Promise<ChannelWakeState | null> {
  const r = await db.one<Row>(`SELECT * FROM channel_wake_state WHERE agent_id = ? AND channel_id = ?`, [agentId, channelId]);
  return r ? toChannelState(r) : null;
}

/** Fewest characters recorded between two measurements for the ratio to be learned from them. */
const MIN_CHARS_TO_LEARN = 2000;
const MIN_RATIO = 1.5;
const MAX_RATIO = 6;

/**
 * The session's characters-per-token ratio after a measurement. When the earlier exact
 * size is known, the new one is larger and at least 2000 characters were recorded between,
 * the measured ratio is `recorded / growth`, clamped to 1.5..6, and blended half and half
 * with the stored one (taken as it is when there is none). Otherwise the stored one stays.
 */
export function nextCharsPerToken(i: { previousExact: number | null; newExact: number; recordedChars: number; stored: number | null }): number | null {
  if (i.previousExact === null || i.newExact <= i.previousExact || i.recordedChars < MIN_CHARS_TO_LEARN) return i.stored;
  const measured = Math.min(MAX_RATIO, Math.max(MIN_RATIO, i.recordedChars / (i.newExact - i.previousExact)));
  return i.stored === null ? measured : (measured + i.stored) / 2;
}

/** A recording was delivered without a model call: its characters add to the session's estimate. */
export async function noteRecorded(agentId: string, channelId: string, chars: number, now: number, teamId?: string | null): Promise<void> {
  await db.run(
    `INSERT INTO channel_wake_state (agent_id, channel_id, ctx_recorded_chars, updated_at, boundary_id)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (agent_id, channel_id) DO UPDATE SET
       boundary_id = COALESCE(channel_wake_state.boundary_id, excluded.boundary_id),
       ctx_recorded_chars = channel_wake_state.ctx_recorded_chars + excluded.ctx_recorded_chars,
       updated_at = excluded.updated_at`,
    [agentId, channelId, Math.max(0, Math.round(chars)), now, boundaryOnly(teamId, channelId)],
  );
}

/**
 * A result gave the session's exact input size: it replaces the estimate, the recorded
 * characters restart from zero, and the ratio is updated from what was recorded since the
 * last measurement. A recording that lands between the read and the write is lost to the
 * estimate; the next measurement corrects it.
 */
export async function noteMeasured(agentId: string, channelId: string, totalInput: number, now: number, teamId?: string | null): Promise<void> {
  const prev = await get(agentId, channelId);
  const ratio = nextCharsPerToken({ previousExact: prev?.ctxTokensExact ?? null, newExact: totalInput, recordedChars: prev?.ctxRecordedChars ?? 0, stored: prev?.ctxCharsPerToken ?? null });
  await db.run(
    `INSERT INTO channel_wake_state (agent_id, channel_id, ctx_tokens_exact, ctx_recorded_chars, ctx_measured_at, ctx_chars_per_token, updated_at, boundary_id)
     VALUES (?, ?, ?, 0, ?, ?, ?, ?)
     ON CONFLICT (agent_id, channel_id) DO UPDATE SET
       boundary_id = COALESCE(channel_wake_state.boundary_id, excluded.boundary_id),
       ctx_tokens_exact = excluded.ctx_tokens_exact,
       ctx_recorded_chars = 0,
       ctx_measured_at = excluded.ctx_measured_at,
       ctx_chars_per_token = excluded.ctx_chars_per_token,
       updated_at = excluded.updated_at`,
    [agentId, channelId, Math.round(totalInput), now, ratio, now, boundaryOnly(teamId, channelId)],
  );
}

/**
 * A wake is starting: remember when, which checklist it saw, and its ledger run.
 * False when a run still open holds this channel: two starts can both pass the
 * open-run check, and only one may own the row. A run that has ended, or is
 * unknown, can be replaced.
 */
export async function noteStart(agentId: string, channelId: string, checklistHash: string, runId: string, now: number, teamId?: string | null): Promise<boolean> {
  const res = await db.run(
    `INSERT INTO channel_wake_state (agent_id, channel_id, last_wake_at, checklist_hash, open_run_id, updated_at, boundary_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (agent_id, channel_id) DO UPDATE SET
       boundary_id = COALESCE(channel_wake_state.boundary_id, excluded.boundary_id),
       last_wake_at = excluded.last_wake_at,
       checklist_hash = excluded.checklist_hash,
       open_run_id = excluded.open_run_id,
       updated_at = excluded.updated_at
     WHERE channel_wake_state.open_run_id IS NULL
        OR NOT EXISTS (SELECT 1 FROM background_runs r WHERE r.id = channel_wake_state.open_run_id AND r.outcome IS NULL)`,
    [agentId, channelId, now, checklistHash, runId, now, boundaryOnly(teamId, channelId)],
  );
  return res.changes > 0;
}

/**
 * A wake started and then never ran (a person's turn began first): the row goes
 * back to what it was. Only while this run still owns it. `previous` null is a
 * channel with no row before: its wake then reads as never having happened.
 */
export async function undoStart(agentId: string, channelId: string, runId: string, previous: Pick<ChannelWakeState, "lastWakeAt" | "checklistHash"> | null, now: number): Promise<void> {
  await db.run(
    `UPDATE channel_wake_state SET last_wake_at = ?, checklist_hash = ?, open_run_id = NULL, updated_at = ?
     WHERE agent_id = ? AND channel_id = ? AND open_run_id = ?`,
    [previous?.lastWakeAt ?? null, previous?.checklistHash ?? null, now, agentId, channelId, runId],
  );
}

/** The agent called finish_round. `nextCheckAt` is already clamped. */
export async function noteFinished(agentId: string, channelId: string, nextCheckAt: number, now: number, teamId?: string | null): Promise<void> {
  await db.run(
    `INSERT INTO channel_wake_state (agent_id, channel_id, next_check_at, finished_at, updated_at, boundary_id)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (agent_id, channel_id) DO UPDATE SET
       boundary_id = COALESCE(channel_wake_state.boundary_id, excluded.boundary_id),
       next_check_at = excluded.next_check_at,
       finished_at = excluded.finished_at,
       updated_at = excluded.updated_at`,
    [agentId, channelId, nextCheckAt, now, now, boundaryOnly(teamId, channelId)],
  );
}

/** The wake's run ended: its outcome, the failure count, and possibly a new next check. Closes the open run. */
export async function noteSettled(agentId: string, channelId: string, s: { outcome: string; failures: number; nextCheckAt: number | null }, now: number, teamId?: string | null): Promise<void> {
  await db.run(
    `INSERT INTO channel_wake_state (agent_id, channel_id, last_outcome, failures, next_check_at, open_run_id, updated_at, boundary_id)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?)
     ON CONFLICT (agent_id, channel_id) DO UPDATE SET
       boundary_id = COALESCE(channel_wake_state.boundary_id, excluded.boundary_id),
       last_outcome = excluded.last_outcome,
       failures = excluded.failures,
       next_check_at = COALESCE(excluded.next_check_at, channel_wake_state.next_check_at),
       open_run_id = NULL,
       updated_at = excluded.updated_at`,
    [agentId, channelId, s.outcome, s.failures, s.nextCheckAt, now, boundaryOnly(teamId, channelId)],
  );
}

/** The channel whose wake is still open on this ledger run, or null once settled or replaced. */
export async function channelOfRun(runId: string): Promise<string | null> {
  const r = await db.one<{ channel_id: string }>(`SELECT channel_id FROM channel_wake_state WHERE open_run_id = ?`, [runId]);
  return r?.channel_id ?? null;
}

/**
 * A compaction is starting: this ledger run takes the channel. False when a run still open
 * holds it (two starts can both pass the open-run check; only one may own the row). A run that
 * has ended, or is unknown, can be replaced. Never touches the wake's own columns.
 */
export async function noteCompactStart(agentId: string, channelId: string, runId: string, now: number, teamId?: string | null): Promise<boolean> {
  const res = await db.run(
    `INSERT INTO channel_wake_state (agent_id, channel_id, compact_run_id, updated_at, boundary_id)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (agent_id, channel_id) DO UPDATE SET
       boundary_id = COALESCE(channel_wake_state.boundary_id, excluded.boundary_id),
       compact_run_id = excluded.compact_run_id,
       updated_at = excluded.updated_at
     WHERE channel_wake_state.compact_run_id IS NULL
        OR NOT EXISTS (SELECT 1 FROM background_runs r WHERE r.id = channel_wake_state.compact_run_id AND r.outcome IS NULL)`,
    [agentId, channelId, runId, now, boundaryOnly(teamId, channelId)],
  );
  return res.changes > 0;
}

/** A compaction was claimed and then never ran (a turn began first): the channel is free again. Only while this run holds it. */
export async function undoCompactStart(agentId: string, channelId: string, runId: string, now: number): Promise<void> {
  await db.run(`UPDATE channel_wake_state SET compact_run_id = NULL, updated_at = ? WHERE agent_id = ? AND channel_id = ? AND compact_run_id = ?`, [now, agentId, channelId, runId]);
}

/** The channel whose compaction is still open on this ledger run, or null once settled or replaced. */
export async function channelOfCompactRun(agentId: string, runId: string): Promise<string | null> {
  const r = await db.one<{ channel_id: string }>(`SELECT channel_id FROM channel_wake_state WHERE agent_id = ? AND compact_run_id = ?`, [agentId, runId]);
  return r?.channel_id ?? null;
}

/**
 * The compaction's run ended: its cost adds to the channel's total, `last_compact_at` is now,
 * the failure count restarts on success and grows otherwise, and the channel is free. A success
 * also clears the wake failure streak when that streak is budget stops (`last_outcome` is
 * `stopped-budget`): the session they blame is now small. A streak of any other outcome stays.
 * Only while this run holds the channel; returns that channel, or null when it no longer does.
 */
export async function noteCompactSettled(agentId: string, runId: string, s: { ok: boolean; costUsd: number }, now: number): Promise<string | null> {
  const channel = await channelOfCompactRun(agentId, runId);
  if (!channel) return null;
  const res = await db.run(
    `UPDATE channel_wake_state SET
       compact_cost_usd = compact_cost_usd + ?,
       compactions = compactions + ?,
       last_compact_at = ?,
       compact_failures = CASE WHEN ? = 1 THEN 0 ELSE compact_failures + 1 END,
       failures = CASE WHEN ? = 1 AND last_outcome = 'stopped-budget' THEN 0 ELSE failures END,
       compact_run_id = NULL,
       updated_at = ?
     WHERE agent_id = ? AND channel_id = ? AND compact_run_id = ?`,
    [Math.max(0, s.costUsd), s.ok ? 1 : 0, now, s.ok ? 1 : 0, s.ok ? 1 : 0, now, agentId, channel, runId],
  );
  return res.changes > 0 ? channel : null;
}

/**
 * Whether a wake or a compaction is running on the channel: its row names a run whose ledger row is
 * not finished. A run that has ended or is unknown does not count, as in `noteStart`.
 */
export async function runningOn(agentId: string, channelId: string): Promise<{ wake: boolean; compact: boolean }> {
  const r = await db.one<{ wake: number | string; compact: number | string }>(
    `SELECT
       CASE WHEN EXISTS (SELECT 1 FROM background_runs r WHERE r.id = w.open_run_id AND r.outcome IS NULL) THEN 1 ELSE 0 END AS wake,
       CASE WHEN EXISTS (SELECT 1 FROM background_runs r WHERE r.id = w.compact_run_id AND r.outcome IS NULL) THEN 1 ELSE 0 END AS compact
     FROM channel_wake_state w WHERE w.agent_id = ? AND w.channel_id = ?`,
    [agentId, channelId],
  );
  return { wake: Number(r?.wake ?? 0) === 1, compact: Number(r?.compact ?? 0) === 1 };
}
