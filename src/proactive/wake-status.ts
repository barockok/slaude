/**
 * `/heartbeat status`: what the agent's recurring checks are doing, for its
 * manager. Today's refusals, one line per proactive channel, and the last 7
 * days' wakes, so caps can be set from what wakes really take.
 */
import { localDay, PROACTIVE_PASSES, type BudgetConfig } from "../background/budget";
import * as Runs from "../db/background-runs";
import * as ChannelWake from "../db/channel-wake-state";
import { env } from "../config/env";
import { estimateTokens } from "./channel-compact";
import { channelWakeScope } from "./channel-wake";
import { channelSessionWakes, wakesSwitchedOff } from "../soul/proactive";

const usd = (n: number): string => `$${n.toFixed(2)}`;
const when = (ms: number | null): string => (ms === null ? "never" : new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC");
const WEEK_MS = 7 * 86_400_000;
const DAY_MS = 86_400_000;

/** `; cache read share ...` for one channel's wake and compaction runs that started in the last day, or "" when they read nothing. */
function cacheShare(runs: Runs.BackgroundRun[], channel: string, nowMs: number): string {
  const mine = runs.filter((r) => r.outcome && r.startedAt >= nowMs - DAY_MS && (r.scope === channelWakeScope(channel) || r.scope === `channel-compact:${channel}`));
  const read = mine.reduce((n, r) => n + r.tokens.cache_read, 0);
  const total = mine.reduce((n, r) => n + r.tokens.input + r.tokens.cache_read + r.tokens.cache_write, 0);
  if (total <= 0) return "";
  return `; last day the cache served ${Math.round((100 * read) / total)}% of ${total.toLocaleString("en-US")} input tokens in wakes and compactions`;
}

export async function wakeStatusText(a: { personaId: string; agentId: string; managerId: string | null; budget: BudgetConfig; now: Date }): Promise<string> {
  const today = localDay(a.now, a.budget.timeZone);
  const runs = await Runs.listBetween(a.agentId, localDay(new Date(a.now.getTime() - WEEK_MS), a.budget.timeZone), today);
  const proactive = (p: string) => (PROACTIVE_PASSES as readonly string[]).includes(p);
  const todays = runs.filter((r) => r.day === today);
  const spent = (f: (p: string) => boolean) => todays.filter((r) => f(r.pass)).reduce((s, r) => s + r.costUsd, 0);
  const split = a.budget.proactiveLimitUsd !== undefined && a.budget.proactiveLimitUsd !== null;
  const lines: string[] = ["*Recurring checks*"];
  lines.push(
    split
      ? `Today: proactive ${usd(spent(proactive))} of ${usd(a.budget.proactiveLimitUsd!)}, learning ${usd(spent((p) => !proactive(p)))} of ${usd(a.budget.limitUsd)}`
      : `Today: ${usd(spent(() => true))} of ${usd(a.budget.limitUsd)} (one shared budget)`,
  );
  const skipped = todays.filter((r) => r.outcome === "skipped-budget" && proactive(r.pass)).length;
  if (skipped) lines.push(`Refused by budget today: ${skipped}`);
  const channels = channelSessionWakes(a.personaId);
  if (wakesSwitchedOff(a.personaId)) lines.push("Wakes are off: this agent's soul says `Wake: no`.");
  else if (channels.length === 0) lines.push("No channel has proactive on.");
  else if (!a.managerId) lines.push("No wakes run: this agent has no manager.");
  const compacting = env.channelCompact.mode() !== "off";
  for (const channel of channels) {
    const s = await ChannelWake.get(a.agentId, channel);
    // The previous outcome stays on the row while a new run is open, so the open run is asked for.
    const running = await ChannelWake.runningOn(a.agentId, channel);
    let line = s && s.lastWakeAt !== null ? `<#${channel}>: last wake ${when(s.lastWakeAt)} (${running.wake ? "running" : (s.lastOutcome ?? "running")}); next check: ${when(s.nextCheckAt)}; failures in a row: ${s.failures}` : `<#${channel}>: no wake yet`;
    // The session's size and what keeping it small has cost, when automatic compaction is watching.
    if (compacting) line += `; session about ${estimateTokens(s).toLocaleString("en-US")} tokens, ${s?.compactions ?? 0} compactions (${usd(s?.compactCostUsd ?? 0)} in all), last ${when(s?.lastCompactAt ?? null)}`;
    if (running.compact) line += "; compaction running";
    // With the stable prefix on: how much of what the channel's wakes and compactions read in the last day came from the
    // cache, from the ledger rows' token counts. People's turns are not in the ledger, so they are not in this share.
    if (env.channelCompact.stablePrefix() === "on") line += cacheShare(runs, channel, a.now.getTime());
    lines.push(line);
  }
  const wakes = runs.filter((r) => r.pass === "heartbeat-wake" && r.outcome && r.outcome !== "skipped-budget");
  if (wakes.length) {
    const costs = wakes.map((r) => r.costUsd).sort((x, y) => x - y);
    const stopped = wakes.filter((r) => r.outcome === "stopped-budget").length;
    lines.push(`Last 7 days: ${wakes.length} wakes, median ${usd(costs[Math.floor(costs.length / 2)]!)}, highest ${usd(costs[costs.length - 1]!)}, ${stopped} stopped by a cap`);
  }
  const compactions = runs.filter((r) => r.pass === "channel-compact" && r.outcome && r.outcome !== "skipped-budget");
  if (compactions.length) {
    const costs = compactions.map((r) => r.costUsd).sort((x, y) => x - y);
    const failed = compactions.filter((r) => r.outcome !== "ok").length;
    lines.push(`Last 7 days: ${compactions.length} compactions, median ${usd(costs[Math.floor(costs.length / 2)]!)}, highest ${usd(costs[costs.length - 1]!)}, ${failed} failed`);
  }
  return lines.join("\n");
}
