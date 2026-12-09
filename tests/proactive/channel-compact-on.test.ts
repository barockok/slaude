/**
 * `considerCompaction` with the mode `on` (spec 2026-12-09, section 5): a decision to compact starts
 * the compaction through the registered starter, once, and respects the gap, a pause and an open run.
 * With `shadow` nothing is started. The `compacted` event's handler and the shrink after a compaction
 * are held here as well.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { db } from "../../src/db/schema";
import * as ChannelWake from "../../src/db/channel-wake-state";
import * as Sessions from "../../src/db/sessions";
import { metrics } from "../../src/metrics";
import { __setProactiveSoulSource } from "../../src/soul/proactive";
import { channelSessionKey } from "../../src/gateway/core/channel-session";
import { considerCompaction, onBeforeWake, onRecordingDelivered, onResultMeasured, onSessionCompacted, setCompactStarter } from "../../src/proactive/channel-compact-consider";
import type { CompactRequest, CompactStartResult } from "../../src/proactive/channel-compact-run";
import { backgroundAgentId } from "../../src/background/skill-check";

const SOUL = "## Channel C1\n### Proactive\n- Enabled: yes\n### Session\n- Mode: channel\n";
const A = "U0AGENT";
const NOW = 1_800_000_000_000;

function counted(result: string, agent = A): number {
  for (const line of metrics.render().split("\n")) {
    if (line.startsWith("slaude_channel_compact_total{") && line.includes(`agent="${agent}"`) && line.includes(`result="${result}"`)) return Number(line.slice(line.lastIndexOf(" ") + 1));
  }
  return 0;
}
function tokensObserved(agent: string, when: string): number {
  for (const line of metrics.render().split("\n")) {
    if (line.startsWith("slaude_channel_compact_tokens_count{") && line.includes(`agent="${agent}"`) && line.includes(`when="${when}"`)) return Number(line.slice(line.lastIndexOf(" ") + 1));
  }
  return 0;
}

const NAMES = ["SLAUDE_CHANNEL_COMPACT", "SLAUDE_CHANNEL_COMPACT_TOKENS", "SLAUDE_CHANNEL_COMPACT_HARD_TOKENS", "SLAUDE_CHANNEL_COMPACT_MIN_GAP_MINUTES"];
let started: CompactRequest[];
let answer: CompactStartResult;
let unset: () => void;

beforeEach(async () => {
  __setProactiveSoulSource(() => SOUL);
  await db.run("DELETE FROM channel_wake_state");
  await db.run("DELETE FROM sessions");
  process.env.SLAUDE_CHANNEL_COMPACT = "on";
  process.env.SLAUDE_CHANNEL_COMPACT_TOKENS = "1000";
  process.env.SLAUDE_CHANNEL_COMPACT_HARD_TOKENS = "5000";
  started = [];
  answer = "started";
  unset = setCompactStarter(async (req) => {
    started.push(req);
    return answer;
  });
});
afterEach(() => {
  unset();
  __setProactiveSoulSource(null);
  for (const n of NAMES) delete process.env[n];
});

const base = { agentId: A, personaId: "default", channelId: "C1", teamId: "T1", now: NOW };

describe("mode on starts what shadow only counts", () => {
  test("a result over the soft threshold starts one compaction, counted started-soft, waiting for its own turn to end", async () => {
    const n = counted("started-soft");
    await onResultMeasured({ ...base, totalInput: 2000 });
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ personaId: "default", channelId: "C1", teamId: "T1" });
    expect(started[0]!.waitIdleMs).toBeGreaterThan(0);
    expect(counted("started-soft")).toBe(n + 1);
  });
  test("a recording over the hard threshold starts one, counted started-hard, with no wait", async () => {
    const n = counted("started-hard");
    await onRecordingDelivered({ ...base, chars: 20_000 });
    expect(started).toHaveLength(1);
    expect(started[0]!.waitIdleMs).toBeUndefined();
    expect(counted("started-hard")).toBe(n + 1);
  });
  test("a recording under the hard threshold, or a soft crossing at a recording, starts nothing", async () => {
    await onRecordingDelivered({ ...base, chars: 3000 });
    expect(started).toHaveLength(0);
  });
  test("a start that did not happen is not counted as started", async () => {
    answer = "busy";
    const n = counted("started-soft");
    const out = await considerCompaction({ ...base, point: "result", turnRunning: false, state: { ...(await freshState(3000)) } });
    expect(out).toMatchObject({ act: "compact", reason: "soft" });
    expect(out?.started).toBeUndefined();
    expect(started).toHaveLength(1);
    expect(counted("started-soft")).toBe(n);
  });
  test("shadow starts nothing and counts shadow-soft", async () => {
    process.env.SLAUDE_CHANNEL_COMPACT = "shadow";
    const n = counted("shadow-soft");
    await onResultMeasured({ ...base, totalInput: 2000 });
    expect(started).toHaveLength(0);
    expect(counted("shadow-soft")).toBe(n + 1);
  });
  test("off starts nothing and reads nothing", async () => {
    process.env.SLAUDE_CHANNEL_COMPACT = "off";
    await onResultMeasured({ ...base, totalInput: 2000 });
    await onSessionCompacted({ sessionId: "none", postTokens: 10 });
    expect(started).toHaveLength(0);
    expect(await ChannelWake.get(A, "C1")).toBeNull();
  });
  test("no starter registered (a node): counted skipped-unavailable, nothing thrown", async () => {
    unset();
    const n = counted("skipped-unavailable");
    await onResultMeasured({ ...base, totalInput: 2000 });
    expect(counted("skipped-unavailable")).toBe(n + 1);
  });
  test("no team known: skipped-unavailable", async () => {
    const n = counted("skipped-unavailable");
    await onResultMeasured({ ...base, teamId: null, totalInput: 2000 });
    expect(started).toHaveLength(0);
    expect(counted("skipped-unavailable")).toBe(n + 1);
  });
});

async function freshState(tokens: number) {
  await ChannelWake.noteMeasured(A, "C1", tokens, NOW - 1000);
  return (await ChannelWake.get(A, "C1"))!;
}

describe("the guards of the decision still hold", () => {
  test("the gap since the last compaction, an open run and a pause each stop it", async () => {
    await db.run(`INSERT INTO channel_wake_state (agent_id, channel_id, last_compact_at, updated_at) VALUES (?, ?, ?, ?)`, [A, "C1", NOW - 60_000, NOW]);
    await onResultMeasured({ ...base, totalInput: 2000 });
    expect(started).toHaveLength(0);
    await db.run(`UPDATE channel_wake_state SET last_compact_at = NULL, compact_run_id = 'r1' WHERE agent_id = ?`, [A]);
    await onResultMeasured({ ...base, totalInput: 2000 });
    expect(started).toHaveLength(0);
    await db.run(`UPDATE channel_wake_state SET compact_run_id = NULL, compact_failures = 2, last_compact_at = ? WHERE agent_id = ?`, [NOW - 3_600_000 * 2, A]);
    await onResultMeasured({ ...base, totalInput: 2000 });
    expect(started).toHaveLength(0);
    // A day later the pause is over.
    await onResultMeasured({ ...base, now: NOW + 25 * 3_600_000, totalInput: 2000 });
    expect(started).toHaveLength(1);
  });
  test("a turn running stops it", async () => {
    await onRecordingDelivered({ ...base, chars: 20_000, turnRunning: true });
    expect(started).toHaveLength(0);
  });
  test("a channel with compaction off in agent.yaml is not watched", async () => {
    __setProactiveSoulSource(() => "");
    await onRecordingDelivered({ ...base, chars: 20_000 });
    expect(started).toHaveLength(0);
  });
});

describe("before a wake", () => {
  test("a hard decision that started a compaction says so; a soft size does not act at this point", async () => {
    await ChannelWake.noteMeasured(A, "C1", 9000, NOW - 1000);
    expect(await onBeforeWake({ ...base, state: await ChannelWake.get(A, "C1") })).toBe(true);
    expect(started).toHaveLength(1);
    started = [];
    await ChannelWake.noteMeasured(A, "C1", 2000, NOW - 500);
    expect(await onBeforeWake({ ...base, state: await ChannelWake.get(A, "C1") })).toBe(false);
    expect(started).toHaveLength(0);
  });
  test("a hard decision whose start did not happen lets the wake go on", async () => {
    answer = "busy";
    await ChannelWake.noteMeasured(A, "C1", 9000, NOW - 1000);
    expect(await onBeforeWake({ ...base, state: await ChannelWake.get(A, "C1") })).toBe(false);
  });
  test("shadow and off never say a compaction was started", async () => {
    await ChannelWake.noteMeasured(A, "C1", 9000, NOW - 1000);
    process.env.SLAUDE_CHANNEL_COMPACT = "shadow";
    expect(await onBeforeWake({ ...base, state: await ChannelWake.get(A, "C1") })).toBe(false);
    process.env.SLAUDE_CHANNEL_COMPACT = "off";
    expect(await onBeforeWake({ ...base, state: null })).toBe(false);
    expect(started).toHaveLength(0);
  });
});

describe("a compacted event", () => {
  async function channelSession() {
    return Sessions.createForThread({ thread: { team_id: "T1", channel_id: "C1", thread_ts: channelSessionKey("C1"), persona_id: "default" }, model: "m", working_dir: "/tmp/x" });
  }
  test("the size after becomes the measure, and both sizes are observed", async () => {
    const row = await channelSession();
    const agent = await backgroundAgentId("default");
    await ChannelWake.noteRecorded(agent, "C1", 5000, NOW);
    const before = tokensObserved(agent, "before");
    const after = tokensObserved(agent, "after");
    await onSessionCompacted({ sessionId: row.id, preTokens: 90_000, postTokens: 12_000 });
    expect(await ChannelWake.get(agent, "C1")).toMatchObject({ ctxTokensExact: 12_000, ctxRecordedChars: 0 });
    expect(tokensObserved(agent, "before")).toBe(before + 1);
    expect(tokensObserved(agent, "after")).toBe(after + 1);
  });
  test("without a size after it the estimate stays", async () => {
    const row = await channelSession();
    const agent = await backgroundAgentId("default");
    await ChannelWake.noteMeasured(agent, "C1", 80_000, NOW);
    await onSessionCompacted({ sessionId: row.id, preTokens: 80_000 });
    expect((await ChannelWake.get(agent, "C1"))?.ctxTokensExact).toBe(80_000);
  });
  test("a shrink does not corrupt the learned ratio", async () => {
    const row = await channelSession();
    const agent = await backgroundAgentId("default");
    await ChannelWake.noteMeasured(agent, "C1", 10_000, NOW);
    await ChannelWake.noteRecorded(agent, "C1", 9000, NOW);
    await ChannelWake.noteMeasured(agent, "C1", 13_000, NOW + 1);
    const learned = (await ChannelWake.get(agent, "C1"))!.ctxCharsPerToken;
    expect(learned).toBeCloseTo(3, 9);
    // 6000 characters recorded since, then the session shrinks to 4000 tokens.
    await ChannelWake.noteRecorded(agent, "C1", 6000, NOW + 2);
    await onSessionCompacted({ sessionId: row.id, preTokens: 13_000, postTokens: 4000 });
    expect(await ChannelWake.get(agent, "C1")).toMatchObject({ ctxTokensExact: 4000, ctxCharsPerToken: learned });
  });
  test("a session that is not a channel session, or is gone, is left alone", async () => {
    const thread = await Sessions.createForThread({ thread: { team_id: "T1", channel_id: "C1", thread_ts: "1700000000.000100", persona_id: "default" }, model: "m", working_dir: "/tmp/x" });
    await onSessionCompacted({ sessionId: thread.id, postTokens: 10 });
    await onSessionCompacted({ sessionId: "no-such-session", postTokens: 10 });
    expect(await ChannelWake.get(await backgroundAgentId("default"), "C1")).toBeNull();
  });
});
