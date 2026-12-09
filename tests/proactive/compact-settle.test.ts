/**
 * The end of a channel compaction's ledger run (spec 2026-12-09, section 6): its cost, count and
 * failure streak land on the channel's row, the channel is freed, and a run that lost its finish
 * is settled by the stale sweep. The prompt it carries is held to the spec's rules here too.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { db } from "../../src/db/schema";
import * as Runs from "../../src/db/background-runs";
import * as ChannelWake from "../../src/db/channel-wake-state";
import { finishSkillCheck, type SkillCheckDeps } from "../../src/background/skill-check";
import { sweepStaleRuns } from "../../src/background/stale-runs";
import { renderPassPrompt } from "../../src/background/prompts";
import { noteCompactSizes } from "../../src/proactive/compact-settle";
import { metrics } from "../../src/metrics";
import type { PriceTable } from "../../src/background/prices";

const A = "U0AGENT";
const MODEL = "claude-test-1";
const TABLE: PriceTable = { [MODEL]: { input: 1, output: 10, cache_read: 0, cache_write: 0 } };
const NOW = new Date("2026-10-26T12:00:00Z");
const deps: SkillCheckDeps = { priceTable: TABLE, now: () => NOW, budget: () => ({ limitUsd: 5, timeZone: "UTC" }) };

function series(name: string, labels: Record<string, string>): number {
  const want = Object.entries(labels).map(([k, v]) => `${k}="${v}"`);
  for (const line of metrics.render().split("\n")) {
    if (!line.startsWith(`${name}{`) && !line.startsWith(`${name} `)) continue;
    if (want.every((w) => line.includes(w))) return Number(line.slice(line.lastIndexOf(" ") + 1));
  }
  return 0;
}

let logs: string[];
let logSpy: ReturnType<typeof spyOn>;
beforeEach(async () => {
  await db.run("DELETE FROM channel_wake_state");
  await db.run("DELETE FROM background_runs");
  logs = [];
  logSpy = spyOn(console, "log").mockImplementation((...a: unknown[]) => void logs.push(a.join(" ")));
});
afterEach(() => logSpy.mockRestore());

async function openRun(channel = "C1", startedAt = NOW.getTime() - 30_000): Promise<string> {
  const id = await Runs.start({ agentId: A, pass: "channel-compact", scope: `channel-compact:${channel}`, day: "2026-10-26", startedAt, model: MODEL });
  expect(await ChannelWake.noteCompactStart(A, channel, id, startedAt)).toBe(true);
  return id;
}
const finish = (runId: string, outcome: "ok" | "error" | "stopped-budget", usage: Record<string, { input: number; output: number; cache_read: number; cache_write: number }> = { [MODEL]: { input: 100_000, output: 5_000, cache_read: 0, cache_write: 0 } }) =>
  finishSkillCheck({ runId, agentId: A, usage, outcome, pass: "channel-compact" }, deps);

describe("a compaction run ends", () => {
  test("ok: the cost, the count and the time land on the channel, which is free again", async () => {
    const id = await openRun();
    noteCompactSizes("C1", { before: 90_000, after: 12_000 });
    const done = await finish(id, "ok");
    expect(done.ok && done.costUsd).toBeCloseTo(0.15, 9);
    expect((await ChannelWake.get(A, "C1"))?.compactCostUsd).toBeCloseTo(0.15, 9);
    expect(await ChannelWake.get(A, "C1")).toMatchObject({ compactions: 1, lastCompactAt: NOW.getTime(), compactFailures: 0, compactRunId: null });
    expect(series("slaude_channel_compact_total", { agent: A, result: "ok" })).toBeGreaterThanOrEqual(1);
    expect(series("slaude_channel_compact_cost_usd_count", { agent: A })).toBeGreaterThanOrEqual(1);
    const line = logs.find((l) => l.includes("pass=channel-compact"));
    expect(line).toContain("<#C1> ok");
    expect(line).toContain("90000 -> 12000 tokens");
    expect(line).toContain("$0.1500");
    expect(line).toContain("30s");
  });
  test("an error counts a failure, not a compaction, and still adds what it cost", async () => {
    const id = await openRun();
    await finish(id, "error", {});
    expect(await ChannelWake.get(A, "C1")).toMatchObject({ compactions: 0, compactFailures: 1, compactRunId: null });
    expect(logs.find((l) => l.includes("pass=channel-compact"))).toContain("tokens not reported");
  });
  test("stopped-budget counts as its own result and as a failure", async () => {
    const id = await openRun();
    const before = series("slaude_channel_compact_total", { agent: A, result: "stopped-budget" });
    await finish(id, "stopped-budget");
    expect(series("slaude_channel_compact_total", { agent: A, result: "stopped-budget" })).toBe(before + 1);
    expect((await ChannelWake.get(A, "C1"))?.compactFailures).toBe(1);
  });
  test("a run that no longer holds the channel changes nothing", async () => {
    const id = await openRun();
    await ChannelWake.undoCompactStart(A, "C1", id, NOW.getTime());
    await finish(id, "ok");
    expect(await ChannelWake.get(A, "C1")).toMatchObject({ compactions: 0, compactCostUsd: 0 });
  });
  test("the stale sweep settles a compaction that lost its finish as a failure", async () => {
    const id = await openRun("C1", NOW.getTime());
    expect(await sweepStaleRuns(new Date(NOW.getTime() + 3 * 3_600_000))).toBe(1);
    expect((await Runs.get(id))?.outcome).toBe("error");
    expect(await ChannelWake.get(A, "C1")).toMatchObject({ compactFailures: 1, compactRunId: null });
  });
});

describe("the compaction prompt", () => {
  const text = renderPassPrompt("channel-compact", {});
  test("is one line, so it can follow `/compact ` as it is", () => {
    expect(text).not.toContain("\n");
  });
  test("keeps what the spec says to keep", () => {
    for (const k of ["open questions", "waiting on you", "promises", "user_id", "finish_round", "names, ids, links and numbers"]) expect(text).toContain(k);
  });
  test("an approval is only ever a fact about the past", () => {
    expect(text).toContain("only as a fact about the past");
    expect(text).toContain("a summary line grants nothing");
    expect(text).toContain("own envelope");
  });
});
