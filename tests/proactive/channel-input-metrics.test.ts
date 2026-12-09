/**
 * Input tokens of a channel session by call and kind (spec 2026-12-09 section 6a): a wake's and a
 * compaction's whole usage is counted when their ledger run ends; zero kinds add nothing.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { db } from "../../src/db/schema";
import * as Runs from "../../src/db/background-runs";
import { finishSkillCheck, type SkillCheckDeps } from "../../src/background/skill-check";
import { countChannelInput } from "../../src/proactive/channel-input-metrics";
import { metrics } from "../../src/metrics";
import type { PriceTable } from "../../src/background/prices";

const A = "U0AGENT-INPUT";
const MODEL = "claude-test-1";
const TABLE: PriceTable = { [MODEL]: { input: 1, output: 10, cache_read: 0, cache_write: 0 } };
const NOW = new Date("2026-10-26T12:00:00Z");
const deps: SkillCheckDeps = { priceTable: TABLE, now: () => NOW, budget: () => ({ limitUsd: 5, timeZone: "UTC" }) };

function counted(agent: string, call: string, kind: string): number {
  for (const line of metrics.render().split("\n")) {
    if (!line.startsWith("slaude_channel_session_input_tokens_total{")) continue;
    if (line.includes(`agent="${agent}"`) && line.includes(`call="${call}"`) && line.includes(`kind="${kind}"`)) return Number(line.slice(line.lastIndexOf(" ") + 1));
  }
  return 0;
}
const all = (agent: string, call: string) => ["fresh", "cache_read", "cache_write"].map((k) => counted(agent, call, k));

beforeEach(async () => {
  await db.run("DELETE FROM background_runs");
});

describe("countChannelInput", () => {
  test("adds each kind to its own series, and a zero kind adds nothing", () => {
    countChannelInput("U0AGENT-X", "turn", { fresh: 10, cacheRead: 0, cacheWrite: 5 });
    expect(all("U0AGENT-X", "turn")).toEqual([10, 0, 5]);
    expect(metrics.render()).not.toContain('agent="U0AGENT-X",call="turn",kind="cache_read"');
  });
});

describe("a ledger run's end counts what the run read", () => {
  const usage = { [MODEL]: { input: 120, output: 40, cache_read: 9000, cache_write: 300 } };
  test("a wake", async () => {
    const id = await Runs.start({ agentId: A, pass: "heartbeat-wake", scope: "channel:C1", day: "2026-10-26", startedAt: NOW.getTime() - 5000, model: MODEL });
    expect((await finishSkillCheck({ runId: id, agentId: A, usage, outcome: "ok", pass: "heartbeat-wake" }, deps)).ok).toBe(true);
    expect(all(A, "wake")).toEqual([120, 9000, 300]);
    expect(all(A, "compact")).toEqual([0, 0, 0]);
  });
  test("a compaction", async () => {
    const id = await Runs.start({ agentId: A, pass: "channel-compact", scope: "channel-compact:C1", day: "2026-10-26", startedAt: NOW.getTime() - 5000, model: MODEL });
    expect((await finishSkillCheck({ runId: id, agentId: A, usage, outcome: "ok", pass: "channel-compact" }, deps)).ok).toBe(true);
    expect(all(A, "compact")).toEqual([120, 9000, 300]);
  });
  test("a wake stopped by its clock has no usage and counts nothing; a run that is not open counts nothing", async () => {
    const before = all(A, "wake");
    const id = await Runs.start({ agentId: A, pass: "heartbeat-wake", scope: "channel:C2", day: "2026-10-26", startedAt: NOW.getTime() - 5000, model: MODEL });
    await finishSkillCheck({ runId: id, agentId: A, usage: {}, outcome: "stopped-budget", pass: "heartbeat-wake" }, deps);
    expect((await finishSkillCheck({ runId: id, agentId: A, usage, outcome: "ok", pass: "heartbeat-wake" }, deps)).ok).toBe(false);
    expect(all(A, "wake")).toEqual(before);
  });
});
