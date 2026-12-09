/**
 * What happens when a channel compaction's ledger run ends (spec 2026-12-09, section 6): the
 * channel's cost and failure count, its time, the metrics, and one log line.
 */
import * as ChannelWake from "../db/channel-wake-state";
import { m as metric } from "../metrics";

/** The sizes a `compacted` event gave, by channel, until the run's own end reads them. */
const seenSizes = new Map<string, { before?: number; after?: number }>();

/** Remember what the CLI said about this channel's compaction (the gateway's `compacted` handler). */
export function noteCompactSizes(channelId: string, s: { before?: number; after?: number }): void {
  seenSizes.set(channelId, s);
}

export async function settleCompactRun(a: { agentId: string; runId: string; outcome: string; costUsd: number; startedAt?: number; now: number }): Promise<void> {
  const ok = a.outcome === "ok";
  const channel = await ChannelWake.noteCompactSettled(a.agentId, a.runId, { ok, costUsd: a.costUsd }, a.now);
  // No row holds this run: it was undone or replaced, and its channel's state is not ours to change.
  if (!channel) return;
  const labels = { agent: a.agentId };
  metric.channelCompactCostUsd.observe(a.costUsd, labels);
  metric.channelCompactTotal.inc({ ...labels, result: a.outcome === "stopped-budget" ? "stopped-budget" : ok ? "ok" : "error" });
  const seen = seenSizes.get(channel);
  seenSizes.delete(channel);
  const duration = a.startedAt !== undefined ? `${Math.max(0, Math.round((a.now - a.startedAt) / 1000))}s` : "unknown";
  const tokens = seen && (seen.before !== undefined || seen.after !== undefined) ? `${seen.before ?? "?"} -> ${seen.after ?? "?"} tokens` : "tokens not reported";
  console.log(`[background] agent=${a.agentId} pass=channel-compact: <#${channel}> ${a.outcome}, ${tokens}, cost $${a.costUsd.toFixed(4)}, ${duration}`);
}
