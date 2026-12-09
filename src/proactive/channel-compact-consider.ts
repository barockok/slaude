/**
 * Channel session auto-compaction: what the gateway does with the decisions (spec 2026-12-09).
 * Three hooks (a recording delivered, a result measured, a wake about to start) feed one
 * function, `considerCompaction`. With the mode `shadow` it only counts what it would do; with `on` it
 * starts the compaction, through the starter the gateway registers (so this file never imports the gateway).
 *
 * Every hook does nothing at all, not even a database read, while the mode is `off`, and none
 * ever throws into the caller: a failure is logged and the message path goes on.
 */
import { env } from "../config/env";
import { backgroundAgentId } from "../background/skill-check";
import * as ChannelWake from "../db/channel-wake-state";
import * as Sessions from "../db/sessions";
import { isChannelSessionKey } from "../gateway/core/channel-session";
import { m as metric } from "../metrics";
import { channelSessionWakes } from "../soul/proactive";
import { backgroundAgentId as ledgerAgentId } from "../background/skill-check";
import { decide, estimateTokens, thresholds, type CompactDecision, type CompactPoint } from "./channel-compact";
import type { CompactRequest, CompactStartResult } from "./channel-compact-run";
import { noteCompactSizes } from "./compact-settle";

/** What starts a compaction: registered by the gateway at startup, absent in a process that cannot run one. */
export type CompactStarter = (req: CompactRequest) => Promise<CompactStartResult>;
let starter: CompactStarter | null = null;

/** Register the starter; returns the function that removes it. */
export function setCompactStarter(fn: CompactStarter): () => void {
  starter = fn;
  return () => {
    if (starter === fn) starter = null;
  };
}

/** How long a result's compaction waits for the result's own turn to end before it gives up as busy. */
const RESULT_TURN_WAIT_MS = 60_000;

export interface ConsiderInput {
  agentId: string;
  personaId: string | null | undefined;
  channelId: string;
  point: CompactPoint;
  now: number;
  /** A turn or a wake is running on the session. */
  turnRunning: boolean;
  /** The channel's state, when the caller has just read it. */
  state?: ChannelWake.ChannelWakeState | null;
  /** The channel's Slack workspace; a compaction cannot start without it. */
  teamId?: string | null;
}

/** A decision, and whether a compaction was started for it. */
export type ConsiderResult = CompactDecision & { started?: true };

/**
 * Decide for one channel session and count the result. Returns the decision, or null when
 * the mode is `off`. With the mode `shadow` a decision to compact is counted as `shadow-soft`,
 * `shadow-hard` or `shadow-unmeasured` and nothing runs. With `on` the compaction is started and counted as
 * `started-soft`, `started-hard` or `started-unmeasured` (`started: true` in the result); a start that did not happen
 * is counted by the run itself (`skipped-busy`, `skipped-budget`) or as `skipped-unavailable`.
 */
export async function considerCompaction(i: ConsiderInput): Promise<ConsiderResult | null> {
  if (env.channelCompact.mode() === "off") return null;
  const state = i.state === undefined ? await ChannelWake.get(i.agentId, i.channelId) : i.state;
  const limits = thresholds(i.personaId, i.channelId);
  const estimate = estimateTokens(state);
  // A session an upgrade found with a transcript and no measured size would be loaded whole by its next wake.
  // Asked at that point only, and never of a session already compacted once (the `compacted` event measures it).
  const unmeasured =
    !!limits && i.point === "before-wake" && (state?.ctxTokensExact ?? null) === null && (state?.compactions ?? 0) === 0 && (await Sessions.channelSessionStarted({ personaId: i.personaId || "default", channelId: i.channelId, teamId: i.teamId }));
  const decision = decide({
    estimate,
    thresholds: limits,
    point: i.point,
    lastCompactAt: state?.lastCompactAt ?? null,
    compactFailures: state?.compactFailures ?? 0,
    minGapMs: env.channelCompact.minGapMinutes() * 60_000,
    turnRunning: i.turnRunning,
    runOpen: !!state?.compactRunId,
    unmeasured,
    now: i.now,
  });
  if (limits) metric.channelSessionEstimateTokens.observe(estimate, { agent: i.agentId });
  if (decision.act !== "compact" || env.channelCompact.mode() !== "on") {
    metric.channelCompactTotal.inc({ agent: i.agentId, result: decision.act === "compact" ? `shadow-${decision.reason}` : decision.reason });
    return decision;
  }
  if (!starter || !i.teamId || !i.personaId) {
    metric.channelCompactTotal.inc({ agent: i.agentId, result: "skipped-unavailable" });
    return decision;
  }
  // A result's turn has not ended when its size arrives: the start waits for it.
  const out = await starter({ personaId: i.personaId, channelId: i.channelId, teamId: i.teamId, now: i.now, ...(i.point === "result" ? { waitIdleMs: RESULT_TURN_WAIT_MS } : {}) });
  if (out !== "started") return decision;
  metric.channelCompactTotal.inc({ agent: i.agentId, result: `started-${decision.reason}` });
  return { ...decision, started: true };
}

/** The identity of a channel session a hook acts for. */
export interface Hooked {
  personaId: string | null | undefined;
  channelId: string;
  teamId?: string | null;
  /** The ledger agent id, when the caller has it; else resolved from the persona. */
  agentId?: string;
  now?: number;
  turnRunning?: boolean;
}

/** Whether the mode is on and this channel has proactive on for the persona: the only sessions that are watched. */
function watched(h: Hooked): boolean {
  if (env.channelCompact.mode() === "off") return false;
  return channelSessionWakes(h.personaId || "default").includes(h.channelId);
}

async function run(what: string, h: Hooked, work: (agentId: string, now: number) => Promise<void>): Promise<void> {
  try {
    if (!watched(h)) return;
    await work(h.agentId ?? (await backgroundAgentId(h.personaId || "default")), h.now ?? Date.now());
  } catch (e) {
    console.warn(`[channel-compact] ${what} failed for <#${h.channelId}>: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** A recording was delivered to the session: its envelope adds to the estimate, then a check at point 1. */
export async function onRecordingDelivered(h: Hooked & { chars: number }): Promise<void> {
  await run("recording", h, async (agentId, now) => {
    await ChannelWake.noteRecorded(agentId, h.channelId, h.chars, now, h.teamId);
    await considerCompaction({ agentId, personaId: h.personaId, channelId: h.channelId, point: "recording", now, turnRunning: h.turnRunning ?? false, teamId: h.teamId });
  });
}

/** A result gave the session's exact input size. A snapshot of 0 (a suppressed input's result) is ignored. */
export async function onResultMeasured(h: Hooked & { totalInput: number }): Promise<void> {
  if (!(h.totalInput > 0)) return;
  await run("result", h, async (agentId, now) => {
    await ChannelWake.noteMeasured(agentId, h.channelId, h.totalInput, now, h.teamId);
    await considerCompaction({ agentId, personaId: h.personaId, channelId: h.channelId, point: "result", now, turnRunning: h.turnRunning ?? false, teamId: h.teamId });
  });
}

/**
 * A wake is about to start in a channel whose turn check passed: a check at point 3 on the state the wake read.
 * True when a compaction was started for it: the wake then waits for a later tick.
 */
export async function onBeforeWake(h: Hooked & { state: ChannelWake.ChannelWakeState | null }): Promise<boolean> {
  let started = false;
  await run("before-wake", h, async (agentId, now) => {
    const out = await considerCompaction({ agentId, personaId: h.personaId, channelId: h.channelId, point: "before-wake", now, turnRunning: false, state: h.state, teamId: h.teamId });
    started = out?.started === true;
  });
  return started;
}

/**
 * A result arrived for a session, whatever it is: the session row says whether it is a channel
 * session, and for which persona and channel. Any other session, and a session that is gone, is
 * left alone. Does nothing, not even a read, while the mode is `off`.
 */
export async function onSessionResult(h: { sessionId: string; totalInput: number }): Promise<void> {
  if (env.channelCompact.mode() === "off" || !(h.totalInput > 0)) return;
  try {
    const row = await Sessions.findById(h.sessionId);
    if (!row?.slack_channel_id || !isChannelSessionKey(row.slack_thread_ts)) return;
    await onResultMeasured({ personaId: row.persona_id, channelId: row.slack_channel_id, teamId: row.slack_team_id, totalInput: h.totalInput });
  } catch (e) {
    console.warn(`[channel-compact] result for session ${h.sessionId} failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * A session's compaction finished. For a channel session its size after it becomes the measure
 * (when the CLI said it), the sizes are counted, and the run's end reads them for its log line.
 * Any other session is left alone, as is everything while the mode is `off`.
 */
export async function onSessionCompacted(h: { sessionId: string; preTokens?: number; postTokens?: number }): Promise<void> {
  if (env.channelCompact.mode() === "off") return;
  try {
    const row = await Sessions.findById(h.sessionId);
    if (!row?.slack_channel_id || !isChannelSessionKey(row.slack_thread_ts)) return;
    const agentId = await ledgerAgentId(row.persona_id || "default");
    if (h.preTokens !== undefined) metric.channelCompactTokens.observe(h.preTokens, { agent: agentId, when: "before" });
    if (h.postTokens !== undefined) metric.channelCompactTokens.observe(h.postTokens, { agent: agentId, when: "after" });
    noteCompactSizes(row.slack_channel_id, { ...(h.preTokens !== undefined ? { before: h.preTokens } : {}), ...(h.postTokens !== undefined ? { after: h.postTokens } : {}) });
    // Without a size after it the estimate stays; the next real result corrects it.
    if (h.postTokens !== undefined && h.postTokens > 0) await ChannelWake.noteMeasured(agentId, row.slack_channel_id, h.postTokens, Date.now(), row.slack_team_id);
  } catch (e) {
    console.warn(`[channel-compact] compaction of session ${h.sessionId} failed to record: ${e instanceof Error ? e.message : String(e)}`);
  }
}
