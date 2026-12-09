/**
 * Input tokens of a channel session by call and kind (spec 2026-12-09 section 6a): a wake's and a
 * compaction's whole usage is counted when their ledger run ends; zero kinds add nothing.
 */
import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { db } from "../../src/db/schema";
import * as Runs from "../../src/db/background-runs";
import { finishSkillCheck, type SkillCheckDeps } from "../../src/background/skill-check";
import { countChannelInput, countsOfEvent, noteTurnInput } from "../../src/proactive/channel-input-metrics";
import * as Sessions from "../../src/db/sessions";
import { backgroundAgentId } from "../../src/background/skill-check";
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

describe("a normal turn of a channel session", () => {
  const thread = (thread_ts: string) => ({ team_id: "T0INPUT", channel_id: "C0INPUT", thread_ts });
  const make = (thread_ts: string) => Sessions.createForThread({ thread: thread(thread_ts), model: MODEL, working_dir: "/tmp" });

  test("is counted as a turn for the session's agent", async () => {
    const row = await make(`channel:C0INPUT`);
    const agent = await backgroundAgentId("default");
    const before = all(agent, "turn");
    await noteTurnInput({ sessionId: row.id, counts: { fresh: 7, cacheRead: 900, cacheWrite: 30 } });
    expect(all(agent, "turn")).toEqual([before[0]! + 7, before[1]! + 900, before[2]! + 30]);
  });

  test("a thread's session, an unknown session and a turn with no input count nothing", async () => {
    const agent = await backgroundAgentId("default");
    const before = all(agent, "turn");
    const threadRow = await make("1700000000.000100");
    await noteTurnInput({ sessionId: threadRow.id, counts: { fresh: 5, cacheRead: 5, cacheWrite: 5 } });
    await noteTurnInput({ sessionId: "no-such-session", counts: { fresh: 5, cacheRead: 5, cacheWrite: 5 } });
    const channelRow = await Sessions.findByThread(thread("channel:C0INPUT"));
    await noteTurnInput({ sessionId: channelRow!.id, counts: { fresh: 0, cacheRead: 0, cacheWrite: 0 } });
    expect(all(agent, "turn")).toEqual(before);
  });

  test("a session read that fails is logged and counts nothing; it never throws", async () => {
    const agent = await backgroundAgentId("default");
    const before = all(agent, "turn");
    const find = spyOn(Sessions, "findById").mockRejectedValue(new Error("db is down"));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await noteTurnInput({ sessionId: "any", counts: { fresh: 5, cacheRead: 5, cacheWrite: 5 } });
      expect(String(warn.mock.calls[0]?.[0])).toContain("not counted: db is down");
    } finally {
      find.mockRestore();
      warn.mockRestore();
    }
    expect(all(agent, "turn")).toEqual(before);
  });

  test("an event's counts are the turn's sum when it carries one, else the snapshot's last call", () => {
    const snapshot = { inputTokens: 3, cacheReadInputTokens: 40, cacheCreationInputTokens: 5 };
    expect(countsOfEvent({ snapshot, turnInput: { fresh: 9, cacheRead: 80, cacheWrite: 10 } })).toEqual({ fresh: 9, cacheRead: 80, cacheWrite: 10 });
    expect(countsOfEvent({ snapshot })).toEqual({ fresh: 3, cacheRead: 40, cacheWrite: 5 });
  });
});
