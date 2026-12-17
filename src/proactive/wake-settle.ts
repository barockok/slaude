/**
 * What happens when a wake's ledger run ends (heartbeat wake spec, sections 6 and
 * 9): the state's failure count and next check, and the numbers caps are tuned from.
 */
import { env } from "../config/env";
import * as ChannelWake from "../db/channel-wake-state";
import { m as metric } from "../metrics";
import { drainHandovers } from "./thread-handover-fire";
import { settleWake, type WakeOutcome } from "./wake-gate";

/** What the query's result said, when it reached one. */
export interface WakeStats {
  turns?: number;
  durationMs?: number;
  cap?: "usd" | "turns" | "minutes";
}

export async function settleWakeRun(a: { agentId: string; runId?: string; scope?: string; outcome: string; costUsd: number; stats?: WakeStats; now: number }): Promise<void> {
  // The wake's turn has ended, whatever the outcome (a result, a cap, a failure, or a lost finish the stale sweep
  // closed): whatever it queued for its threads goes out now, one at a time, and never holds this settling up.
  if (a.runId) void drainHandovers(a.runId);
  const labels = { agent: a.agentId };
  metric.wakeCostUsd.observe(a.costUsd, labels);
  if (a.stats?.turns !== undefined) metric.wakeTurns.observe(a.stats.turns, labels);
  if (a.stats?.durationMs !== undefined) metric.wakeDurationSeconds.observe(a.stats.durationMs / 1000, labels);
  if (a.stats?.cap) metric.wakeCapHitTotal.inc({ ...labels, cap: a.stats.cap });
  const outcome: WakeOutcome = a.outcome === "ok" || a.outcome === "stopped-budget" ? a.outcome : "error";
  const cfg = { slotMs: env.heartbeatMinutes() * 60_000, maxSleepMs: env.wakeMaxSleepHours() * 3_600_000 };
  const channel = a.runId ? await ChannelWake.channelOfRun(a.runId) : null;
  // No row with this run: a newer wake replaced it (that channel's state is the
  // newer wake's), or a pre-rc.14 agent-level wake that was still open. Nothing to settle.
  if (!channel) return;
  // A channel session grows, so a wake stopped by its cap will be stopped by it
  // again: it backs off as a failure does.
  const s = settleWake(await ChannelWake.get(a.agentId, channel), outcome === "stopped-budget" ? "error" : outcome, a.now, cfg);
  await ChannelWake.noteSettled(a.agentId, channel, { outcome, failures: s.failures, nextCheckAt: s.nextCheckAt }, a.now);
}
