/**
 * `/heartbeat status`: what the agent's recurring checks are doing, for its
 * manager. Today's refusals, one line per proactive channel, and the last 7
 * days' wakes, so caps can be set from what wakes really take.
 */
import { localDay, PROACTIVE_PASSES, type BudgetConfig } from "../background/budget";
import * as Runs from "../db/background-runs";
import * as ChannelWake from "../db/channel-wake-state";
import { env } from "../config/env";
import { safeName } from "../background/changes";
import { estimateTokens } from "./channel-compact";
import { parseHandoverScope } from "./thread-handover-run";
import { line } from "./post";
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

const MAX_SKILL_NAMES = 5;
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/**
 * The Learning section: what the last day's learning runs changed, from the ledger (the rows' stored change records,
 * so a restart loses nothing). A pass with no finished run in the window shows nothing; a run the budget refused did
 * not run and is not counted. Names are neutralised (safeName) so a skill name cannot inject Slack markup.
 */
export function learningLines(runs: Runs.BackgroundRun[], nowMs: number): string[] {
  const done = (pass: string) => runs.filter((r) => r.pass === pass && r.outcome && r.outcome !== "skipped-budget" && r.startedAt >= nowMs - DAY_MS);
  const cost = (rs: Runs.BackgroundRun[]) => usd(rs.reduce((n, r) => n + r.costUsd, 0));
  const failed = (rs: Runs.BackgroundRun[]) => {
    const n = rs.filter((r) => r.outcome === "error").length;
    return n > 0 ? `, ${n} failed` : "";
  };
  const sum = (rs: Runs.BackgroundRun[], f: (c: NonNullable<Runs.BackgroundRun["changes"]>) => number | undefined) => rs.reduce((n, r) => n + (r.changes ? (f(r.changes) ?? 0) : 0), 0);
  const lines: string[] = [];
  let head = "*Learning* (last day)";

  const checks = done("skill-check");
  if (checks.length > 0) {
    // One entry per skill: the newest version a check left, "new" when a check created it.
    const bySkill = new Map<string, { to: number; created: boolean }>();
    for (const r of checks) {
      for (const c of r.changes?.skills ?? []) {
        const name = safeName(c.name);
        const prev = bySkill.get(name);
        bySkill.set(name, { to: Math.max(prev?.to ?? 0, c.to), created: (prev?.created ?? false) || c.from === null });
      }
    }
    const names = [...bySkill].map(([name, v]) => `${name} ${v.created ? "new" : `v${v.to}`}`);
    const shown = names.slice(0, MAX_SKILL_NAMES).join(", ") + (names.length > MAX_SKILL_NAMES ? ` and ${names.length - MAX_SKILL_NAMES} more` : "");
    const changed = names.length === 0 ? "no skills changed" : `${plural(names.length, "skill")} changed (${shown})`;
    head += `: ${plural(checks.length, "skill check")}, ${changed}${failed(checks)}, ${cost(checks)}`;
  }
  lines.push(head);

  const nightly = done("nightly-review");
  if (nightly.length > 0) {
    const cut = sum(nightly, (c) => c.cutShort);
    lines.push(`Nightly review: ${plural(sum(nightly, (c) => c.reviewed) || nightly.length, "person or place", "people and places")}, ${plural(sum(nightly, (c) => c.pages), "page")} saved, ${cut} cut short${failed(nightly)}, ${cost(nightly)}`);
  }
  const lessons = done("lessons-upkeep");
  if (lessons.length > 0) {
    const added = sum(lessons, (c) => c.lessonsAdded);
    const changed = sum(lessons, (c) => c.lessonsChanged);
    const what = [added > 0 ? `${added} added` : "", changed > 0 ? `${changed} changed` : ""].filter(Boolean).join(", ") || "no lesson changes";
    lines.push(`Lessons upkeep: ${what}${failed(lessons)}, ${cost(lessons)}`);
  }
  const quiet = done("quiet-moment");
  if (quiet.length > 0) lines.push(`Quiet moments: ${plural(sum(quiet, (c) => c.pages), "summary", "summaries")} saved${failed(quiet)}, ${cost(quiet)}`);
  const review = done("skill-review");
  if (review.length > 0) lines.push(`Skill review: ${sum(review, (c) => c.retired?.length)} retired${failed(review)}, ${cost(review)}`);
  return lines.length === 1 && head === "*Learning* (last day)" ? [] : lines;
}

const MAX_HANDOVERS_SHOWN = 5;
const HANDOVER_NOTE_SHOWN = 80;

/** What a hand-over run ended as, in words: the ledger's outcome (a turn that chose to pass ends `ok`). */
const handoverResult = (r: Runs.BackgroundRun): string => (r.outcome === null ? "running" : r.outcome === "ok" ? "ok" : r.outcome === "stopped-budget" ? "stopped by a cap" : "failed");

/**
 * The thread hand-overs of the last day, from the ledger's `thread-handover` runs: one summary line and a line per
 * hand-over (newest first, up to five) with its thread, its note, its result and its cost. The note is the wake's one
 * line (data), shown on one bounded line with no tag in it. Nothing when there were none.
 */
export function handoverLines(runs: Runs.BackgroundRun[], nowMs: number): string[] {
  const mine = runs.filter((r) => r.pass === "thread-handover" && r.outcome !== "skipped-budget" && r.startedAt >= nowMs - DAY_MS).sort((x, y) => y.startedAt - x.startedAt);
  if (mine.length === 0) return [];
  const cost = mine.reduce((n, r) => n + r.costUsd, 0);
  const out = [`*Thread hand-overs* (last day): ${plural(mine.length, "hand-over")}, ${usd(cost)}`];
  for (const r of mine.slice(0, MAX_HANDOVERS_SHOWN)) {
    const t = parseHandoverScope(r.scope);
    const where = t ? `<#${safeName(t.channel)}> thread ${safeName(t.threadTs)}` : "a thread";
    out.push(`${where}: "${t ? line(t.note, HANDOVER_NOTE_SHOWN) : ""}" (${handoverResult(r)}, ${usd(r.costUsd)}, ${when(r.startedAt)})`);
  }
  if (mine.length > MAX_HANDOVERS_SHOWN) out.push(`and ${mine.length - MAX_HANDOVERS_SHOWN} more`);
  return out;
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
  lines.push(...handoverLines(runs, a.now.getTime()));
  lines.push(...learningLines(runs, a.now.getTime()));
  return lines.join("\n");
}
