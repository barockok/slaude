/**
 * The three compaction hooks and the one function they feed (channel session
 * auto-compaction, shadow release): they count, they never run anything, they do
 * nothing at all with the mode off, and they never throw.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { db } from "../../src/db/schema";
import * as Sessions from "../../src/db/sessions";
import { setCompactStarter } from "../../src/proactive/channel-compact-consider";
import * as ChannelWake from "../../src/db/channel-wake-state";
import { backgroundAgentId } from "../../src/background/skill-check";
import { metrics } from "../../src/metrics";
import { __setProactiveSoulSource } from "../../src/soul/proactive";
import { considerCompaction, onBeforeWake, onRecordingDelivered, onResultMeasured } from "../../src/proactive/channel-compact-consider";

const SOUL = "## Channel C1\n### Proactive\n- Enabled: yes\n### Session\n- Mode: channel\n";
const A = "U0AGENT";
const NOW = 1_800_000_000_000;

/** One series of a counter or histogram count, from the rendered exposition. */
function series(name: string, labels: Record<string, string>): number {
  const want = Object.entries(labels).map(([k, v]) => `${k}="${v}"`);
  for (const line of metrics.render().split("\n")) {
    if (!line.startsWith(`${name}{`) && !line.startsWith(`${name} `)) continue;
    if (want.every((w) => line.includes(w))) return Number(line.slice(line.lastIndexOf(" ") + 1));
  }
  return 0;
}
const counted = (result: string) => series("slaude_channel_compact_total", { agent: A, result });
const observed = () => series("slaude_channel_session_estimate_tokens_count", { agent: A });

const NAMES = ["SLAUDE_CHANNEL_COMPACT", "SLAUDE_CHANNEL_COMPACT_TOKENS", "SLAUDE_CHANNEL_COMPACT_HARD_TOKENS", "SLAUDE_CHANNEL_COMPACT_MIN_GAP_MINUTES"];

beforeEach(async () => {
  __setProactiveSoulSource(() => SOUL);
  await db.run("DELETE FROM channel_wake_state");
  process.env.SLAUDE_CHANNEL_COMPACT = "shadow";
  process.env.SLAUDE_CHANNEL_COMPACT_TOKENS = "1000";
  process.env.SLAUDE_CHANNEL_COMPACT_HARD_TOKENS = "5000";
});
afterEach(() => {
  __setProactiveSoulSource(null);
  for (const n of NAMES) delete process.env[n];
});

const base = { agentId: A, personaId: "default", channelId: "C1", now: NOW };

describe("mode off", () => {
  test("every hook does nothing: no write, no count", async () => {
    process.env.SLAUDE_CHANNEL_COMPACT = "off";
    const before = counted("under");
    await onRecordingDelivered({ ...base, chars: 9000 });
    await onResultMeasured({ ...base, totalInput: 9000 });
    await onBeforeWake({ ...base, state: null });
    expect(await considerCompaction({ ...base, point: "result", turnRunning: false })).toBeNull();
    expect(await ChannelWake.get(A, "C1")).toBeNull();
    expect(counted("under")).toBe(before);
  });
  test("an unset mode is off", async () => {
    delete process.env.SLAUDE_CHANNEL_COMPACT;
    await onRecordingDelivered({ ...base, chars: 9000 });
    expect(await ChannelWake.get(A, "C1")).toBeNull();
  });
});

describe("only a channel with proactive on is watched", () => {
  test("another channel, or no proactive at all, writes nothing", async () => {
    await onRecordingDelivered({ ...base, channelId: "C9", chars: 900 });
    __setProactiveSoulSource(() => "");
    await onRecordingDelivered({ ...base, chars: 900 });
    await onResultMeasured({ ...base, totalInput: 900 });
    expect(await ChannelWake.get(A, "C1")).toBeNull();
    expect(await ChannelWake.get(A, "C9")).toBeNull();
  });
});

describe("a recording", () => {
  test("adds its characters and checks at the recording point: the hard threshold counts, the soft one does not", async () => {
    const under = counted("under");
    await onRecordingDelivered({ ...base, chars: 1000 });
    expect((await ChannelWake.get(A, "C1"))?.ctxRecordedChars).toBe(1000);
    expect(counted("under")).toBe(under + 1);
    const hard = counted("shadow-hard");
    await onRecordingDelivered({ ...base, chars: 12_000 });
    expect((await ChannelWake.get(A, "C1"))?.ctxRecordedChars).toBe(13_000);
    expect(counted("shadow-hard")).toBe(hard + 1);
  });
  test("the estimate is observed once per check", async () => {
    const n = observed();
    await onRecordingDelivered({ ...base, chars: 100 });
    expect(observed()).toBe(n + 1);
  });
  test("a turn in the way counts as busy", async () => {
    const busy = counted("busy");
    await onRecordingDelivered({ ...base, chars: 20_000, turnRunning: true });
    expect(counted("busy")).toBe(busy + 1);
  });
  test("the ledger agent id is resolved from the persona when the caller has none", async () => {
    const agentId = await backgroundAgentId("default");
    await onRecordingDelivered({ personaId: "default", channelId: "C1", chars: 321, now: NOW });
    expect((await ChannelWake.get(agentId, "C1"))?.ctxRecordedChars).toBe(321);
  });
});

describe("a result", () => {
  test("measures the exact size and checks at the result point: the soft threshold counts", async () => {
    const soft = counted("shadow-soft");
    await onResultMeasured({ ...base, totalInput: 2000 });
    expect(await ChannelWake.get(A, "C1")).toMatchObject({ ctxTokensExact: 2000, ctxRecordedChars: 0 });
    expect(counted("shadow-soft")).toBe(soft + 1);
  });
  test("a snapshot of zero (a recorded input's result) is ignored", async () => {
    await ChannelWake.noteRecorded(A, "C1", 400, NOW);
    const n = observed();
    await onResultMeasured({ ...base, totalInput: 0 });
    expect(await ChannelWake.get(A, "C1")).toMatchObject({ ctxTokensExact: null, ctxRecordedChars: 400 });
    expect(observed()).toBe(n);
  });
  test("a recent compaction holds it back by the gap, an open run by its own reason", async () => {
    await db.run(
      `INSERT INTO channel_wake_state (agent_id, channel_id, last_compact_at, updated_at) VALUES (?, ?, ?, ?)`,
      [A, "C1", NOW - 60_000, NOW],
    );
    const gap = counted("gap");
    await onResultMeasured({ ...base, totalInput: 2000 });
    expect(counted("gap")).toBe(gap + 1);
    await db.run(`UPDATE channel_wake_state SET last_compact_at = NULL, compact_run_id = 'r1' WHERE agent_id = ?`, [A]);
    const open = counted("open-run");
    await onResultMeasured({ ...base, totalInput: 2000 });
    expect(counted("open-run")).toBe(open + 1);
  });
  test("a channel switched off by its own compactAt counts as off and observes nothing", async () => {
    process.env.SLAUDE_CHANNEL_COMPACT_TOKENS = "0";
    const off = counted("off");
    const n = observed();
    await onResultMeasured({ ...base, totalInput: 2000 });
    expect(counted("off")).toBe(off + 1);
    expect(observed()).toBe(n);
  });
});

describe("before a wake", () => {
  test("checks the state the wake read and writes nothing", async () => {
    const state = { ...(await readyState()), ctxTokensExact: 9000 };
    const hard = counted("shadow-hard");
    await onBeforeWake({ ...base, state });
    expect(counted("shadow-hard")).toBe(hard + 1);
    expect(await ChannelWake.get(A, "C1")).toBeNull();
  });
  test("a channel with no state yet is under", async () => {
    const under = counted("under");
    await onBeforeWake({ ...base, state: null });
    expect(counted("under")).toBe(under + 1);
  });
});

describe("a session with a transcript and no measured size", () => {
  const TEAM = "T0TEAM";
  async function session(started: boolean) {
    await db.run("DELETE FROM sessions");
    const row = await Sessions.createForThread({ thread: { team_id: TEAM, channel_id: "C1", thread_ts: "channel:C1", persona_id: "default" }, model: "m", working_dir: "/tmp" });
    if (started) await Sessions.markStarted(row.id);
  }
  const unmeasuredState = async () => {
    await ChannelWake.noteRecorded(A, "C1", 10, NOW);
    return (await ChannelWake.get(A, "C1"))!;
  };

  test("shadow: counted as shadow-unmeasured before a wake", async () => {
    await session(true);
    const state = await unmeasuredState();
    const n = counted("shadow-unmeasured");
    expect(await onBeforeWake({ ...base, teamId: TEAM, state })).toBe(false);
    expect(counted("shadow-unmeasured")).toBe(n + 1);
  });
  test("a new session (no transcript yet) is left alone", async () => {
    await session(false);
    const state = await unmeasuredState();
    const n = counted("shadow-unmeasured");
    await onBeforeWake({ ...base, teamId: TEAM, state });
    expect(counted("shadow-unmeasured")).toBe(n);
    expect(counted("under")).toBeGreaterThan(0);
  });
  test("a session already measured, or already compacted once, is not asked again", async () => {
    await session(true);
    await ChannelWake.noteMeasured(A, "C1", 100, NOW);
    const n = counted("shadow-unmeasured");
    await onBeforeWake({ ...base, teamId: TEAM, state: (await ChannelWake.get(A, "C1"))! });
    await db.run("UPDATE channel_wake_state SET ctx_tokens_exact = NULL, compactions = 1");
    await onBeforeWake({ ...base, teamId: TEAM, state: (await ChannelWake.get(A, "C1"))! });
    expect(counted("shadow-unmeasured")).toBe(n);
  });
  test("a result or a recording never starts one for it", async () => {
    await session(true);
    await unmeasuredState();
    const n = counted("shadow-unmeasured");
    await considerCompaction({ ...base, point: "result", turnRunning: false, teamId: TEAM });
    await considerCompaction({ ...base, point: "recording", turnRunning: false, teamId: TEAM });
    expect(counted("shadow-unmeasured")).toBe(n);
  });
  test("on: a compaction is started, counted as started-unmeasured, and the wake defers", async () => {
    process.env.SLAUDE_CHANNEL_COMPACT = "on";
    await session(true);
    const state = await unmeasuredState();
    const asked: unknown[] = [];
    const unset = setCompactStarter(async (req) => {
      asked.push(req);
      return "started";
    });
    try {
      const n = counted("started-unmeasured");
      expect(await onBeforeWake({ ...base, teamId: TEAM, state })).toBe(true);
      expect(asked).toHaveLength(1);
      expect(counted("started-unmeasured")).toBe(n + 1);
    } finally {
      unset();
    }
  });
});

describe("a failure never reaches the caller", () => {
  test("a database error is logged", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const spy = spyOn(ChannelWake, "noteRecorded").mockRejectedValue(new Error("boom"));
    try {
      await expect(onRecordingDelivered({ ...base, chars: 10 })).resolves.toBeUndefined();
      expect(warn.mock.calls.some((c) => String(c[0]).includes("recording failed") && String(c[0]).includes("boom"))).toBe(true);
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
  });
  test("a non-error throw is logged too", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const spy = spyOn(ChannelWake, "noteMeasured").mockRejectedValue("plain");
    try {
      await expect(onResultMeasured({ ...base, totalInput: 10 })).resolves.toBeUndefined();
      expect(warn.mock.calls.some((c) => String(c[0]).includes("plain"))).toBe(true);
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
  });
});

async function readyState(): Promise<ChannelWake.ChannelWakeState> {
  await ChannelWake.noteRecorded(A, "C1", 1, NOW);
  const s = (await ChannelWake.get(A, "C1"))!;
  await db.run("DELETE FROM channel_wake_state");
  return s;
}
