/**
 * Thread hand-over against the real CLI (spec 2026-12-17): a channel in `own` mode, a wake that calls
 * `hand_over_thread`, and the thread's own session picking the thread up after the wake ends. The real
 * AgentManager and the real Claude CLI binary, a mock Anthropic API (aimock) in a Node child.
 *
 * Armed like the other integration suites (SLAUDE_REDIS_TEST_URL) and also needs node on the PATH. Nothing
 * here uses Redis: the gateway runs in mono mode, in this process.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { realEnabled, until } from "./harness";

const armed = realEnabled && !!Bun.which("node");
const REPO = resolve(import.meta.dir, "../..");
const MODEL = "claude-sonnet-4-6";
const BOT = "U0BOT";
const REPLY_TOOL = "mcp__slaude_surface__reply";
const PASS_TOOL = "mcp__slaude_surface__pass";
const FINISH_TOOL = "mcp__slaude_runtime__finish_round";
const HAND_OVER_TOOL = "mcp__slaude_runtime__hand_over_thread";
const POST_TOOL = "mcp__slaude_runtime__proactive_post";
const CHEAP = { input_tokens: 100, output_tokens: 150 };
/** About 0.60 USD a request. */
const COSTLY = { input_tokens: 1000, output_tokens: 40_000 };
/** A deny rule, a wake hook or a permission refusal; any of them means the call did not run. */
// A hidden tool is refused, or (newer CLIs) not offered at all: "No such tool available".
const REFUSED = /denied|refused|not available|no such tool|haven't granted/i;
const FINISH_ARGS = { journal: "handed a thread over" };
const THREAD = "1700000000.000100";
const LAST_MESSAGE = "1700000500.000200";

const MOCK_SCRIPT = `
import { LLMock } from "@copilotkit/aimock";
import { createServer, request as httpRequest } from "node:http";
let raws = [];
let plan = { steps: [], usage: { input_tokens: 100, output_tokens: 150 } };
let next = 0;
let handoverPlan = { steps: [], usage: { input_tokens: 100, output_tokens: 150 } };
let nextH = 0;
let calls = [];
const textOf = (c) => (typeof c === "string" ? c : JSON.stringify(c ?? ""));
// The CLI can append a reminder after a tool result, so the result need not be last.
const lastToolResult = (messages) => {
  for (let i = messages.length - 1; i >= 0 && messages[i].role !== "assistant"; i--) if (messages[i].role === "tool") return textOf(messages[i].content);
  return null;
};
const mock = new LLMock({ port: 0 });
mock.on({ predicate: () => true }, (req) => {
  const messages = req.messages ?? [];
  calls.push({
    model: req.model,
    tools: (req.tools ?? []).map((t) => t.function?.name ?? t.name),
    text: messages.filter((m) => m.role !== "system").map((m) => textOf(m.content)).join("\\n"),
    toolResult: lastToolResult(messages),
  });
  // The fired hand-over turn has its own script, told apart by its envelope; the wake keeps the first.
  const fired = calls[calls.length - 1].text.includes('kind="thread-handover"');
  const usage = fired ? handoverPlan.usage : plan.usage;
  const step = fired ? handoverPlan.steps[nextH++] : plan.steps[next++];
  if (step) return { toolCalls: [{ name: step.tool, arguments: JSON.stringify(step.args ?? {}) }], usage };
  return { content: "done", usage };
});
const url = await mock.start();
// The CLI talks to this proxy, which keeps every raw /v1/messages body (the
// mock's own view is normalised, and drops cache_control, system blocks and
// tool schemas) and forwards it to the mock unchanged.
const upstream = new URL(url);
const proxy = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    if (req.method === "POST" && req.url.startsWith("/v1/messages")) {
      try { raws.push({ url: req.url, body: JSON.parse(body.toString("utf8")) }); } catch {}
    }
    const up = httpRequest({ host: upstream.hostname, port: upstream.port, path: req.url, method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on("error", () => { res.statusCode = 502; res.end(); });
    up.end(body);
  });
});
await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
const proxyUrl = "http://127.0.0.1:" + proxy.address().port;
const control = createServer((req, res) => {
  if (req.url === "/raw") { res.end(JSON.stringify(raws)); return; }
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    if (req.method === "POST") {
      const p = JSON.parse(body);
      if (p.handover) {
        handoverPlan = { ...handoverPlan, ...p.handover };
        nextH = 0;
      } else {
        plan = { ...plan, ...p };
        next = 0;
      }
    }
    res.end(JSON.stringify(calls));
  });
});
control.listen(0, "127.0.0.1", () => console.log("READY " + proxyUrl + " " + control.address().port));
setInterval(() => {}, 60000);
`;


interface Step { tool: string; args?: object }
interface Call { model: string; tools: string[]; text: string; toolResult: string | null }

describe.skipIf(!armed)("thread hand-over against the real CLI", () => {
  let mock: ChildProcess;
  let controlUrl: string;
  let configDir: string;
  let g: any;
  let Sessions: typeof import("../../src/db/sessions");
  let Runs: typeof import("../../src/db/background-runs");
  let Slots: typeof import("../../src/db/background-slots");
  let db: typeof import("../../src/db/schema").db;
  let manager: string;
  const saved: Record<string, string | undefined> = {};
  let channelCounter = 0;

  const post = (body: object) => fetch(controlUrl, { method: "POST", body: JSON.stringify(body) });
  const calls = async (): Promise<Call[]> => (await (await fetch(controlUrl)).json()) as Call[];
  const idle = (sessionId: string) => until(() => !g.agent.turnRunning(sessionId) && !g.agent.isTurnInFlight(sessionId), 45_000);

  /** A thread of this agent in a fresh channel, engaged, whose last message is long past. Returns the channel and the session. */
  async function threadIn(): Promise<{ channel: string; sessionId: string }> {
    const channel = `CHO${++channelCounter}`;
    g.threads.set(channel, [
      { ts: THREAD, user: manager, text: "can you check the numbers when the data is back" },
      { ts: LAST_MESSAGE, user: manager, text: "any news on the numbers" },
    ]);
    const s = await g.agent.ensureSession({ team_id: "T", channel_id: channel, thread_ts: THREAD, persona_id: "default" });
    await Sessions.setEngaged(s.id, true);
    return { channel, sessionId: s.id };
  }

  /** A wake in this channel, as the scheduler starts one: an open ledger row the manager finishes. Resolves with its outcome. */
  async function wake(channel: string, steps: Step[], caps: object = { maxBudgetUsd: 1, maxTurns: 20, maxMinutes: 5 }): Promise<string> {
    await post({ steps, usage: CHEAP });
    const runId = await Runs.start({ agentId: "U0AGENT", pass: "heartbeat-wake", scope: `channel:${channel}`, model: MODEL, day: "2026-12-17" });
    await g.h.__wake.dispatch({ teamId: "T", managerId: manager, channelId: channel, threadTs: `channel:${channel}`, personaId: "default", agentId: "U0AGENT", appId: undefined }, "WAKE-MARKER look around", { runId, agentId: "U0AGENT" }, caps);
    let outcome: string | null | undefined;
    await until(async () => {
      outcome = (await Runs.get(runId))?.outcome;
      return !!outcome;
    }, 60_000);
    return outcome!;
  }
  const handoverRuns = async (channel: string) => (await Runs.listBetween(await handoverAgent(), "2000-01-01", "2100-01-01")).filter((r) => r.pass === "thread-handover" && r.scope.startsWith(`thread:${channel}/`));
  const handoverAgent = async () => (await import("../../src/background/skill-check")).backgroundAgentId("default");
  const roots = () => g.posts.filter((p: any) => !p.thread_ts);

  beforeAll(async () => {
    configDir = mkdtempSync(join(tmpdir(), "slaude-cli-it-"));
    mock = spawn("node", ["--input-type=module", "-e", MOCK_SCRIPT], { cwd: REPO, stdio: ["ignore", "pipe", "inherit"] });
    const base = await new Promise<string>((res, rej) => {
      mock.once("exit", (c) => rej(new Error(`mock exited ${c}`)));
      mock.stdout!.on("data", (d) => {
        const m = String(d).match(/READY (\S+) (\d+)/);
        if (m) {
          controlUrl = `http://127.0.0.1:${m[2]}`;
          res(m[1]!);
        }
      });
    });
    for (const [k, v] of Object.entries({
      ANTHROPIC_BASE_URL: base,
      ANTHROPIC_API_KEY: "mock",
      CLAUDE_CONFIG_DIR: configDir,
      SLAUDE_MODEL: MODEL,
      SLAUDE_BRAIN_DISABLED: "1",
      SLAUDE_DEFAULT_MODE: "bypass",
      SLAUDE_CHANNEL_THREADS: "own",
    })) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }

    ({ db } = await import("../../src/db/schema"));
    Sessions = await import("../../src/db/sessions");
    Runs = await import("../../src/db/background-runs");
    Slots = await import("../../src/db/background-slots");
    const { AgentManager } = await import("../../src/agent/manager");
    const { createGateway } = await import("../../src/gateway/core/gateway");
    const { makeSlackSurfaceFactory } = await import("../../src/gateway/slack/surface");
    const { writeSoulFixture, WORLD } = await import("../../src/gateway/sim/soul-fixture");
    const { paths, ensureHome } = await import("../../src/config/home");
    ensureHome();
    manager = WORLD.manager;
    const channels = Array.from({ length: 12 }, (_, i) => `CHO${i + 1}`);
    writeSoulFixture({ ...WORLD, trusted: channels });
    appendFileSync(paths.soul, channels.map((ch) => `\n## Channel <#${ch}>\n### Session\n- Mode: channel\n`).join(""));

    const posts: any[] = [];
    const threads = new Map<string, Record<string, unknown>[]>();
    const client: any = {
      auth: { test: async () => ({ user_id: BOT, bot_id: `B${BOT}`, team: "T", url: "x" }) },
      chat: {
        postMessage: async (a: any) => {
          const ts = `${Date.now()}.${posts.length}`;
          posts.push({ ...a, ts });
          return { ok: true, ts };
        },
        update: async () => ({ ok: true }),
        postEphemeral: async () => ({ ok: true }),
      },
      reactions: { add: async () => ({ ok: true }), remove: async () => ({ ok: true }) },
      conversations: { info: async () => ({}), members: async () => ({ members: [] }), history: async () => ({ messages: [] }), replies: async (a: any) => ({ messages: threads.get(a.channel) ?? [] }) },
      users: { info: async () => ({ user: { real_name: "Test" } }), profile: { set: async () => ({}) } },
      search: { messages: async () => ({}) },
      assistant: { threads: { setStatus: async () => ({ ok: true }) } },
    };
    const transport: any = { client, action: () => {}, use: () => {}, start: async () => {}, stop: async () => {}, event: () => {} };
    const agent = new AgentManager();
    const h = createGateway(agent, transport, { surfaceFactory: makeSlackSurfaceFactory(client) });
    g = { agent, h, client, posts, threads };
    await db.run("DELETE FROM seen_events");
  }, 60_000);

  afterAll(async () => {
    await g?.h?.stop?.().catch(() => {});
    mock?.kill("SIGTERM");
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(configDir, { recursive: true, force: true });
  }, 30_000);

  test("own: the wake hands a thread over, and the thread's own session answers in the thread after the wake ends; nothing at the root", async () => {
    const { channel, sessionId } = await threadIn();
    await post({ handover: { steps: [{ tool: REPLY_TOOL, args: { text: "THREAD-REPLY the numbers are in" } }], usage: CHEAP } });
    const mark = (await calls()).length;
    expect(await wake(channel, [{ tool: HAND_OVER_TOOL, args: { thread_ts: THREAD, note: "the numbers they asked for are owed" } }, { tool: FINISH_TOOL, args: FINISH_ARGS }])).toBe("ok");

    // The wake saw the thread tools and its hand-over was accepted.
    const wakeCalls = (await calls()).slice(mark).filter((c) => !c.text.includes('kind="thread-handover"'));
    expect(wakeCalls[1]!.toolResult).toContain("queued");

    // After it ended, the thread's own session got the turn: its envelope, the note as data, in the thread's own history.
    await until(() => g.posts.some((p: any) => String(p.text).includes("THREAD-REPLY")), 60_000);
    const reply = g.posts.find((p: any) => String(p.text).includes("THREAD-REPLY"));
    expect(reply.channel).toBe(channel);
    expect(reply.thread_ts).toBe(THREAD);
    expect(roots().filter((p: any) => p.channel === channel)).toEqual([]);
    const fired = (await calls()).slice(mark).filter((c) => c.text.includes('kind="thread-handover"'));
    expect(fired.length).toBeGreaterThan(0);
    expect(fired[0]!.text).toContain("the numbers they asked for are owed");
    // The thread session speaks with its own tools: its reply ran, and was not refused as a wake's would be.
    expect(fired[1]?.toolResult ?? "").not.toMatch(REFUSED);
    await idle(sessionId);

    // Its own ledger pass, scoped to the thread, finished with a cost; the claim stays.
    await until(async () => !!(await handoverRuns(channel))[0]?.outcome, 60_000);
    const run = (await handoverRuns(channel))[0]!;
    expect(run).toMatchObject({ pass: "thread-handover", outcome: "ok" });
    expect(run.costUsd).toBeGreaterThan(0);
    expect(await Slots.claimedAt(await handoverAgent(), "thread-handover", `handover:${sessionId}@${LAST_MESSAGE}`)).not.toBeNull();
  }, 240_000);

  test("own: a second wake does not hand the same stretch over again", async () => {
    const { channel, sessionId } = await threadIn();
    await post({ handover: { steps: [{ tool: PASS_TOOL, args: { reason: "nothing due" } }], usage: CHEAP } });
    const mark = (await calls()).length;
    expect(await wake(channel, [{ tool: HAND_OVER_TOOL, args: { thread_ts: THREAD, note: "look again" } }, { tool: FINISH_TOOL, args: FINISH_ARGS }])).toBe("ok");
    await until(async () => !!(await handoverRuns(channel))[0]?.outcome, 60_000);
    await idle(sessionId);
    // A pass posts nothing, at the root or in the thread.
    expect(g.posts.filter((p: any) => p.channel === channel)).toEqual([]);
    const before = (await handoverRuns(channel)).length;
    expect(await wake(channel, [{ tool: HAND_OVER_TOOL, args: { thread_ts: THREAD, note: "look again" } }, { tool: FINISH_TOOL, args: FINISH_ARGS }])).toBe("ok");
    const second = (await calls()).slice(mark).filter((c) => !c.text.includes('kind="thread-handover"'));
    expect(second.some((c) => (c.toolResult ?? "").includes("already-handed-over"))).toBe(true);
    await Bun.sleep(1500);
    expect((await handoverRuns(channel)).length).toBe(before);
  }, 240_000);

  test("own: the fired turn has its own cap, and a turn over it is stopped", async () => {
    process.env.SLAUDE_THREAD_HANDOVER_MAX_USD = "0.25";
    try {
      const { channel } = await threadIn();
      await post({ handover: { steps: [], usage: COSTLY } });
      expect(await wake(channel, [{ tool: HAND_OVER_TOOL, args: { thread_ts: THREAD, note: "costly" } }, { tool: FINISH_TOOL, args: FINISH_ARGS }])).toBe("ok");
      await until(async () => !!(await handoverRuns(channel))[0]?.outcome, 90_000);
      expect((await handoverRuns(channel))[0]!.outcome).toBe("stopped-budget");
    } finally {
      delete process.env.SLAUDE_THREAD_HANDOVER_MAX_USD;
    }
  }, 240_000);

  test("legacy: the thread tools are not offered, nothing is handed over, and the wake's root post still works", async () => {
    process.env.SLAUDE_CHANNEL_THREADS = "legacy";
    try {
      const { channel } = await threadIn();
      const mark = (await calls()).length;
      expect(await wake(channel, [{ tool: HAND_OVER_TOOL, args: { thread_ts: THREAD, note: "nope" } }, { tool: POST_TOOL, args: { destination: "channel", kind: "update", needs_reply: false, text: "LEGACY-ROOT-POST", evidence: "e", item_id: "i" } }, { tool: FINISH_TOOL, args: FINISH_ARGS }])).toBe("ok");
      const wakeCalls = (await calls()).slice(mark);
      // The tool is hidden from a wake in a legacy channel: its call is refused, and the root post goes through.
      expect(wakeCalls[1]!.toolResult).toMatch(REFUSED);
      await Bun.sleep(1500);
      expect(await handoverRuns(channel)).toEqual([]);
      expect(wakeCalls.some((c) => c.text.includes('kind="thread-handover"'))).toBe(false);
    } finally {
      process.env.SLAUDE_CHANNEL_THREADS = "own";
    }
  }, 240_000);
});
