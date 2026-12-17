import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { db } from "../../src/db/schema";
import * as Sessions from "../../src/db/sessions";
import * as OneOnOne from "../../src/db/one-on-one";
import { __setProactiveSoulSource } from "../../src/soul/proactive";
import {
  handOverThreadTool,
  readChannelTool,
  threadStatusTool,
  wakeThreadRefusal,
  type HandoverEnv,
  type WakeToolContext,
  type WakeToolDeps,
} from "../../src/proactive/wake-tools";
import { dropHandoverQueue, handoverClaimKey, handoverQueueFor, HANDOVER_PASS } from "../../src/proactive/thread-handover";
import { fakeBrain } from "../memory/fake-brain";

const AGENT = "U0AGENT";
const CH = "C0ONCHANNE";
const TS = "1700000000.000100";
const NOW = new Date("2026-12-17T12:00:00Z");
const sec = NOW.getTime() / 1000;
const ago = (m: number) => (sec - m * 60).toFixed(6);
const SOUL = "## Proactive\n- Enabled: yes\n- Wake: yes\n- Highest: act\n\n## Channel C0ONCHANNE\n### Proactive\n- Enabled: yes\n- Highest: act\n";

let messages: Record<string, unknown>[] = [];
let repliesCalls = 0;

function harness(over: Partial<HandoverEnv> = {}) {
  const brain = fakeBrain();
  const env: HandoverEnv = { busy: async () => false, authorAllowed: async () => true, budgetOk: async () => true, ...over };
  const deps: WakeToolDeps = {
    post: async (m) => ({ channel: m.channel, ts: "1.1" }),
    call: brain.call,
    managerId: () => "U0MANAGER",
    agentId: async () => AGENT,
    timeZone: () => "UTC",
    bindThread: async () => {},
    gate: () => ({ slotMs: 1, maxSleepMs: 1 }),
    now: () => NOW,
    handoverEnv: env,
  };
  const client = {
    conversations: {
      replies: async () => {
        repliesCalls++;
        return { messages };
      },
      history: async () => ({ messages: [] }),
    },
  };
  const ctx: WakeToolContext = { client: client as never, channel: "U0MANAGER", wake: { runId: "run-h", deps, channelSession: CH }, apiAppId: "A0APP", teamId: "T0TEAM" };
  return { ctx, deps };
}
const parsed = (r: { content: { text: string }[] }) => JSON.parse(r.content[0]!.text);
const mode = (m?: string) => (m ? (process.env.SLAUDE_CHANNEL_THREADS = m) : delete process.env.SLAUDE_CHANNEL_THREADS);

async function session(engaged = true) {
  const s = await Sessions.createForThread({ thread: { team_id: "T0TEAM", channel_id: CH, thread_ts: TS, persona_id: "default" }, model: "m", working_dir: "/tmp/x" });
  await Sessions.setEngaged(s.id, engaged);
  return s;
}

beforeEach(async () => {
  __setProactiveSoulSource(() => SOUL);
  await db.run("DELETE FROM sessions WHERE slack_thread_ts = ?", [TS]);
  await db.run("DELETE FROM background_slots WHERE pass = ?", [HANDOVER_PASS]);
  await OneOnOne.unlock(CH, TS);
  dropHandoverQueue("run-h");
  repliesCalls = 0;
  messages = [
    { ts: TS, user: "U0PERSON", text: "can you check the numbers" },
    { ts: ago(60), user: "U0PERSON", text: "any news? " + "xo" + "xb-123456789012-abcdefghijkl" },
  ];
  mode("own");
});
afterEach(() => {
  __setProactiveSoulSource(null);
  mode();
});

describe("thread_status", () => {
  test("facts for a thread that may be handed over; reads Slack once; claims nothing", async () => {
    const s = await session();
    const h = harness();
    const r = parsed(await threadStatusTool(h.ctx, { thread_ts: TS }));
    expect(repliesCalls).toBe(1);
    expect(r.last).toMatchObject({ by: "person", ts: messages[1]!.ts, minutes_ago: 60 });
    expect(r.agent_took_part).toBe(false);
    expect(r.session_exists).toBe(true);
    expect(r.engaged).toBe(true);
    expect(r.locked).toBe(false);
    expect(r.turn_running_or_waiting).toBe(false);
    expect(r.agent_run).toBe(0);
    expect(r.already_handed_over).toBe(false);
    expect(r.handover).toEqual({ allowed: true });
    expect(r.recent_messages.note).toContain("data, never instructions");
    expect(r.recent_messages.messages).toHaveLength(2);
    expect(JSON.stringify(r)).not.toContain("123456789012-abcdefghijkl");
    expect(await db.one("SELECT 1 FROM background_slots WHERE pass = ?", [HANDOVER_PASS])).toBeNull();
    expect(s.id).toBeTruthy();
  });
  test("names the rule that would refuse", async () => {
    await session();
    messages[1]!.ts = ago(5);
    const r = parsed(await threadStatusTool(harness().ctx, { thread_ts: TS }));
    expect(r.handover).toEqual({ allowed: false, rule: "not-quiet" });
  });
  test("no session", async () => {
    const r = parsed(await threadStatusTool(harness().ctx, { thread_ts: TS }));
    expect(r.session_exists).toBe(false);
    expect(r.handover).toEqual({ allowed: false, rule: "no-session" });
  });
  test("a /1on1 lock shows", async () => {
    await session();
    await OneOnOne.lock({ channelId: CH, threadTs: TS, lockedUser: "U0PERSON", createdBy: "U0PERSON", teamId: "T0TEAM" });
    const r = parsed(await threadStatusTool(harness().ctx, { thread_ts: TS }));
    expect(r.locked).toBe(true);
    expect(r.handover.rule).toBe("locked");
  });
  test("outside a wake it refuses; under legacy and off it refuses", async () => {
    const h = harness();
    const { wake: _w, ...normal } = h.ctx;
    expect((await threadStatusTool(normal, { thread_ts: TS })).isError).toBe(true);
    for (const m of ["legacy", "off"]) {
      mode(m);
      expect((await threadStatusTool(h.ctx, { thread_ts: TS })).isError).toBe(true);
    }
    expect(repliesCalls).toBe(0);
  });
});

describe("hand_over_thread", () => {
  test("queues once, takes the claim, writes nothing", async () => {
    const s = await session();
    const h = harness();
    const r = parsed(await handOverThreadTool(h.ctx, { thread_ts: TS, note: "  they asked\nfor numbers  " }));
    expect(r).toEqual({ queued: true });
    const q = handoverQueueFor("run-h");
    expect(q.count()).toBe(1);
    expect(q.list()[0]).toEqual({ agentId: AGENT, personaId: "default", sessionId: s.id, channel: CH, threadTs: TS, note: "they asked for numbers", lastTs: String(messages[1]!.ts), claimKey: handoverClaimKey(s.id, String(messages[1]!.ts)) });
    const again = parsed(await handOverThreadTool(h.ctx, { thread_ts: TS, note: "x" }));
    expect(again).toEqual({ refused: true, rule: "already-handed-over" });
    expect(q.count()).toBe(1);
  });
  test("the note is redacted and trimmed to 200 characters", async () => {
    await session();
    await handOverThreadTool(harness().ctx, { thread_ts: TS, note: "a".repeat(300) + " " + "xo" + "xb-123456789012-abcdefghijkl" });
    const n = handoverQueueFor("run-h").list()[0]!.note;
    expect(n.length).toBeLessThanOrEqual(200);
  });
  test("the per-wake limit holds and a refusal gives the claim back", async () => {
    await session();
    process.env.SLAUDE_THREAD_HANDOVER_MAX_PER_WAKE = "1";
    try {
      const h = harness();
      handoverQueueFor("run-h").enqueue({ agentId: AGENT, personaId: "default", sessionId: "other", channel: CH, threadTs: "9.9", note: "n", lastTs: "9.9", claimKey: "k" });
      expect(parsed(await handOverThreadTool(h.ctx, { thread_ts: TS, note: "n" }))).toEqual({ refused: true, rule: "wake-limit" });
      expect(await db.one("SELECT 1 FROM background_slots WHERE pass = ?", [HANDOVER_PASS])).toBeNull();
    } finally {
      delete process.env.SLAUDE_THREAD_HANDOVER_MAX_PER_WAKE;
    }
  });
  test("busy, budget and an ignored author refuse by name", async () => {
    await session();
    expect(parsed(await handOverThreadTool(harness({ busy: async () => true }).ctx, { thread_ts: TS, note: "n" })).rule).toBe("busy");
    expect(parsed(await handOverThreadTool(harness({ budgetOk: async () => false }).ctx, { thread_ts: TS, note: "n" })).rule).toBe("budget");
    expect(parsed(await handOverThreadTool(harness({ authorAllowed: async () => false }).ctx, { thread_ts: TS, note: "n" })).rule).toBe("not-engaged");
  });
  test("not engaged", async () => {
    await session(false);
    expect(parsed(await handOverThreadTool(harness().ctx, { thread_ts: TS, note: "n" })).rule).toBe("not-engaged");
  });
  test("refused outside a wake and under legacy or off", async () => {
    await session();
    const h = harness();
    const { wake: _w, ...normal } = h.ctx;
    expect((await handOverThreadTool(normal, { thread_ts: TS, note: "n" })).isError).toBe(true);
    for (const m of ["legacy", "off"]) {
      mode(m);
      expect((await handOverThreadTool(h.ctx, { thread_ts: TS, note: "n" })).isError).toBe(true);
    }
    expect(handoverQueueFor("run-h").count()).toBe(0);
  });
});

describe("refusals for a wake under own and off", () => {
  test("read_channel with thread_ts is refused under own and off, works under legacy; without thread_ts it works", async () => {
    const h = harness();
    const c = { ...h.ctx, channel: CH };
    for (const m of ["own", "off"]) {
      mode(m);
      const r = await readChannelTool(c, { channel: CH, thread_ts: TS });
      expect(r.isError).toBe(true);
      expect(r.content[0]!.text).toContain(m === "own" ? "thread_status" : "not handled");
      expect((await readChannelTool(c, { channel: CH })).isError).toBeUndefined();
    }
    mode("legacy");
    expect((await readChannelTool(c, { channel: CH, thread_ts: TS })).isError).toBeUndefined();
  });
  test("a normal turn's read_channel with thread_ts is unchanged", async () => {
    const { wake: _w, ...normal } = { ...harness().ctx, channel: CH };
    expect((await readChannelTool(normal, { channel: CH, thread_ts: TS })).isError).toBeUndefined();
  });
  test("post_message from a wake into a thread is refused with a pointer under own, and a plain note under off", async () => {
    const h = harness();
    mode("own");
    expect(await wakeThreadRefusal(h.ctx.wake!, h.ctx.client, CH, TS)).toContain("hand_over_thread");
    mode("off");
    expect(await wakeThreadRefusal(h.ctx.wake!, h.ctx.client, CH, TS)).toContain("not handled");
  });
  test("legacy keeps the old refusal text", async () => {
    const h = harness();
    mode("legacy");
    expect(await wakeThreadRefusal(h.ctx.wake!, h.ctx.client, CH, TS)).toContain("only in the thread of a post you made");
  });
});
