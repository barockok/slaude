/**
 * Channel session auto-compaction: what the gateway does with the decisions (spec 2026-12-09).
 * Three hooks (a recording delivered, a result measured, a wake about to start) feed one
 * function, `considerCompaction`. In this release it only counts: no compaction is run in any mode.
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
import { decide, estimateTokens, thresholds, type CompactDecision, type CompactPoint } from "./channel-compact";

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
}

/**
 * Decide for one channel session and count the result. Returns the decision, or null when
 * the mode is `off`. With the mode `shadow` or `on` a decision to compact is counted as
 * `shadow-soft` or `shadow-hard` and nothing runs.
 */
export async function considerCompaction(i: ConsiderInput): Promise<CompactDecision | null> {
  if (env.channelCompact.mode() === "off") return null;
  const state = i.state === undefined ? await ChannelWake.get(i.agentId, i.channelId) : i.state;
  const limits = thresholds(i.personaId, i.channelId);
  const estimate = estimateTokens(state);
  const decision = decide({
    estimate,
    thresholds: limits,
    point: i.point,
    lastCompactAt: state?.lastCompactAt ?? null,
    compactFailures: state?.compactFailures ?? 0,
    minGapMs: env.channelCompact.minGapMinutes() * 60_000,
    turnRunning: i.turnRunning,
    runOpen: !!state?.compactRunId,
    now: i.now,
  });
  if (limits) metric.channelSessionEstimateTokens.observe(estimate, { agent: i.agentId });
  metric.channelCompactTotal.inc({ agent: i.agentId, result: decision.act === "compact" ? `shadow-${decision.reason}` : decision.reason });
  return decision;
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
    await considerCompaction({ agentId, personaId: h.personaId, channelId: h.channelId, point: "recording", now, turnRunning: h.turnRunning ?? false });
  });
}

/** A result gave the session's exact input size. A snapshot of 0 (a suppressed input's result) is ignored. */
export async function onResultMeasured(h: Hooked & { totalInput: number }): Promise<void> {
  if (!(h.totalInput > 0)) return;
  await run("result", h, async (agentId, now) => {
    await ChannelWake.noteMeasured(agentId, h.channelId, h.totalInput, now, h.teamId);
    await considerCompaction({ agentId, personaId: h.personaId, channelId: h.channelId, point: "result", now, turnRunning: h.turnRunning ?? false });
  });
}

/** A wake is about to start in a channel whose turn check passed: a check at point 3 on the state the wake read. */
export async function onBeforeWake(h: Hooked & { state: ChannelWake.ChannelWakeState | null }): Promise<void> {
  await run("before-wake", h, async (agentId, now) => {
    await considerCompaction({ agentId, personaId: h.personaId, channelId: h.channelId, point: "before-wake", now, turnRunning: false, state: h.state });
  });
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
