/**
 * Channel session mode against the real CLI: the real AgentManager and the
 * real Claude CLI binary, a mock Anthropic API (aimock) in a Node child,
 * since aimock does not load under Bun.
 *
 * Armed like the other integration suites (SLAUDE_REDIS_TEST_URL) and also
 * needs node on the PATH. Nothing here uses Redis: the gateway runs in mono
 * mode, in this process.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { realEnabled, until } from "./harness";
import { cacheMarks, prefixDiff, sharedMessagePrefix, type RawBody } from "../helpers/prefix-diff";

const armed = realEnabled && !!Bun.which("node");
const REPO = resolve(import.meta.dir, "../..");
const MODEL = "claude-sonnet-4-6";
const BOT = "U0BOT";
const REPLY_TOOL = "mcp__slaude_surface__reply";
const POST_TOOL = "mcp__slaude_runtime__proactive_post";
const FINISH_TOOL = "mcp__slaude_runtime__finish_round";

/** About 0.003 USD a request at this model's prices. */
const CHEAP = { input_tokens: 100, output_tokens: 150 };
/** About 0.60 USD a request, inside the context window (a transcript over it is refused on resume). */
const COSTLY = { input_tokens: 1000, output_tokens: 40_000 };
const LOW_CAP = 0.25;
/** A deny rule, a wake hook or a permission refusal; any of them means the call did not run. */
// A hidden tool is refused, or (newer CLIs) not offered at all: "No such tool available".
const REFUSED = /denied|refused|not available|no such tool|haven't granted/i;
const FINISH_ARGS = { journal: "nothing to do yet" };

/**
 * The mock. Each request is recorded here because aimock's own journal drops
 * bodies over 64 KB and the CLI's system prompt is about that size. `steps` are
 * the tool calls the model makes, one a request from the last plan's start,
 * then a plain answer, so the must-reply guard can be satisfied or not.
 */
const MOCK_SCRIPT = `
import { LLMock } from "@copilotkit/aimock";
import { createServer, request as httpRequest } from "node:http";
let raws = [];
let plan = { steps: [], usage: { input_tokens: 100, output_tokens: 150 } };
let next = 0;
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
  const usage = plan.usage;
  const step = plan.steps[next++];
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
      plan = { ...plan, ...JSON.parse(body) };
      next = 0;
    }
    res.end(JSON.stringify(calls));
  });
});
control.listen(0, "127.0.0.1", () => console.log("READY " + proxyUrl + " " + control.address().port));
setInterval(() => {}, 60000);
`;

interface Step { tool: string; args?: object }
interface RawRequest { url: string; body: RawBody }
interface Call { model: string; tools: string[]; text: string; toolResult: string | null }

describe.skipIf(!armed)("channel session against the real CLI", () => {
  let mock: ChildProcess;
  let controlUrl: string;
  let configDir: string;
  let g: any;
  let Sessions: typeof import("../../src/db/sessions");
  let Runs: typeof import("../../src/db/background-runs");
  let db: typeof import("../../src/db/schema").db;
  let manager: string;
  const saved: Record<string, string | undefined> = {};
  let tsCounter = 9000;

  const plan = (p: { steps: Step[]; usage: object }) => fetch(controlUrl, { method: "POST", body: JSON.stringify(p) });
  const reply = (text: string): Step => ({ tool: REPLY_TOOL, args: { text } });
  const calls = async (): Promise<Call[]> => (await (await fetch(controlUrl)).json()) as Call[];
  const raw = async (): Promise<RawRequest[]> => (await (await fetch(`${controlUrl}/raw`)).json()) as RawRequest[];
  const nextTs = () => `${++tsCounter}.1`;
  const key = (channel: string, thread_ts = `channel:${channel}`) => ({ team_id: "T", channel_id: channel, thread_ts, persona_id: "default" });

  function transcripts(): string[] {
    const out: string[] = [];
    const walk = (dir: string) => {
      // The CLI creates and removes lock directories while this walks: one gone between stat and read is not a transcript.
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        return;
      }
      for (const name of names) {
        const p = join(dir, name);
        if (p.endsWith(".jsonl")) {
          out.push(p);
          continue;
        }
        // The CLI writes its config through short-lived temporary files.
        const stat = statSync(p, { throwIfNoEntry: false });
        if (stat?.isDirectory()) walk(p);
      }
    };
    walk(configDir);
    return out;
  }
  const transcriptHas = (marker: string) => transcripts().some((p) => readFileSync(p, "utf8").includes(marker));

  async function say(channel: string, text: string, o: { user?: string; ts?: string } = {}): Promise<string> {
    const ts = o.ts ?? nextTs();
    await g.emit("message", {
      event: { type: "message", channel, channel_type: "channel", user: o.user ?? manager, team: "T", ts, text },
      client: g.client,
      context: { teamId: "T" },
    });
    return ts;
  }
  const session = (channel: string) => Sessions.findByThread(key(channel));
  async function idle(sessionId: string) {
    await until(() => !g.agent.turnRunning(sessionId) && !g.agent.isTurnInFlight(sessionId), 45_000);
  }
  async function posted(marker: string) {
    await until(() => g.posts.some((p: any) => String(p.text).includes(marker)), 45_000);
  }
  async function mention(channel: string, text: string, answer: string, usage: object = CHEAP, before: Step[] = []) {
    await plan({ steps: [...before, reply(answer)], usage });
    await say(channel, `<@${BOT}> ${text}`);
    await posted(answer);
    const s = await session(channel);
    await idle(s!.id);
    return s!;
  }
  async function wake(channel: string, text: string, caps: object, usage: object = CHEAP, steps: Step[] = []) {
    await plan({ steps, usage });
    // An open ledger row, as the scheduler opens one: the manager finishes it.
    const runId = await Runs.start({ agentId: "U0AGENT", pass: "heartbeat-wake", scope: `channel:${channel}`, model: MODEL, day: "2026-11-10" });
    const target = { teamId: "T", managerId: manager, channelId: channel, threadTs: `channel:${channel}`, personaId: "default", agentId: "U0AGENT", appId: undefined };
    await g.h.__wake.dispatch(target, text, { runId, agentId: "U0AGENT" }, caps);
    let outcome: string | null | undefined;
    await until(async () => {
      outcome = (await Runs.get(runId))?.outcome;
      return !!outcome;
    }, 45_000);
    return outcome!;
  }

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
      // A wake refuses every permission prompt, its own tools included, so a
      // wake can only act in a session that never asks: bypass.
      SLAUDE_DEFAULT_MODE: "bypass",
    })) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }

    ({ db } = await import("../../src/db/schema"));
    Sessions = await import("../../src/db/sessions");
    Runs = await import("../../src/db/background-runs");
    const { AgentManager } = await import("../../src/agent/manager");
    const { createGateway } = await import("../../src/gateway/core/gateway");
    const { makeSlackSurfaceFactory } = await import("../../src/gateway/slack/surface");
    const { writeSoulFixture, WORLD } = await import("../../src/gateway/sim/soul-fixture");
    const { paths, ensureHome } = await import("../../src/config/home");
    ensureHome();
    manager = WORLD.manager;
    writeSoulFixture({ ...WORLD, trusted: ["C1", "C2", "C3", "C4", "C5", "C6", "C7"] });
    const modeBlock = (ch: string) => `\n## Channel <#${ch}>\n### Session\n- Mode: channel\n`;
    appendFileSync(paths.soul, ["C1", "C2", "C3", "C5", "C6", "C7"].map(modeBlock).join(""));

    const posts: any[] = [];
    const handlers = new Map<string, (a: any) => Promise<void>>();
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
      conversations: { info: async () => ({}), members: async () => ({ members: [] }), replies: async () => ({ messages: [] }) },
      users: { info: async () => ({ user: { real_name: "Test" } }), profile: { set: async () => ({}) } },
      search: { messages: async () => ({}) },
      assistant: { threads: { setStatus: async () => ({ ok: true }) } },
    };
    const transport: any = {
      client,
      action: () => {},
      use: () => {},
      start: async () => {},
      stop: async () => {},
      event: (name: string, fn: any) => void handlers.set(name, fn),
    };
    const agent = new AgentManager();
    const h = createGateway(agent, transport, { surfaceFactory: makeSlackSurfaceFactory(client) });
    g = { agent, h, client, posts, emit: async (name: string, a: any) => handlers.get(name)?.(a) };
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

  test("1: recorded messages reach the next mention, and recording makes no model call", async () => {
    const before = (await calls()).length;
    await say("C1", "RECORD-ALPHA the deploy looks stuck");
    await until(async () => !!(await session("C1")), 10_000);
    await until(() => transcriptHas("RECORD-ALPHA"), 45_000);
    await say("C1", "RECORD-BETA I restarted the worker");
    await until(() => transcriptHas("RECORD-BETA"), 45_000);
    expect((await calls()).length).toBe(before);

    const s = await mention("C1", "MENTION-GAMMA what happened?", "REPLY-GAMMA");
    const fresh = (await calls()).slice(before);
    expect(fresh.length).toBeGreaterThan(0);
    expect(fresh[0]!.text).toContain("RECORD-ALPHA");
    expect(fresh[0]!.text).toContain("RECORD-BETA");
    expect(fresh[0]!.text).toContain("MENTION-GAMMA");
    expect(s.slack_thread_ts).toBe("channel:C1");
    // Root: the reply has no thread.
    expect(g.posts.find((p: any) => p.text.includes("REPLY-GAMMA")).thread_ts).toBeUndefined();
  }, 120_000);

  test("2: mention, wake, mention share one transcript; caps and tools follow the boot", async () => {
    const CAPS = { maxBudgetUsd: LOW_CAP, maxTurns: 20, maxMinutes: 5 };
    // A first process that spends far more than the wake's cap.
    const first = await mention("C2", "MENTION-ONE start", "REPLY-ONE", COSTLY);

    // The wake restarts on the transcript; its cap is not charged with what came before.
    let mark = (await calls()).length;
    expect(await wake("C2", "WAKE-MARKER look around", CAPS, CHEAP, [reply("NOT-FROM-A-WAKE"), { tool: FINISH_TOOL, args: FINISH_ARGS }])).toBe("ok");
    const wakeCalls = (await calls()).slice(mark);
    expect(wakeCalls[0]!.text).toContain("MENTION-ONE");
    expect(wakeCalls[0]!.text).toContain("WAKE-MARKER");
    // A wake's tool set: a person's reply tool is refused, its own finish_round runs.
    expect(wakeCalls[1]!.toolResult).toMatch(REFUSED);
    expect(wakeCalls[2]!.toolResult).not.toMatch(REFUSED);
    expect(g.posts.some((p: any) => String(p.text).includes("NOT-FROM-A-WAKE"))).toBe(false);

    // The cap is real: a wake that overspends is stopped by it.
    expect(await wake("C2", "WAKE-OVER spend", CAPS, COSTLY)).toBe("stopped-budget");

    // A person's turn restarts as a normal boot: no cap, a wake's tools refused, its own reply runs.
    mark = (await calls()).length;
    const second = await mention("C2", "MENTION-TWO again", "REPLY-TWO", COSTLY, [{ tool: POST_TOOL, args: { text: "NOT-FROM-A-MENTION" } }]);
    const secondCalls = (await calls()).slice(mark);
    expect(secondCalls[0]!.text).toContain("MENTION-ONE");
    expect(secondCalls[0]!.text).toContain("WAKE-MARKER");
    expect(secondCalls[0]!.text).toContain("MENTION-TWO");
    expect(secondCalls[1]!.toolResult).toMatch(REFUSED);
    expect(secondCalls[2]!.toolResult).not.toMatch(REFUSED);
    expect(g.posts.some((p: any) => String(p.text).includes("NOT-FROM-A-MENTION"))).toBe(false);
    expect(second.id).toBe(first.id);
    // One transcript carries the whole conversation.
    expect(transcripts().filter((p) => readFileSync(p, "utf8").includes("MENTION-ONE"))).toHaveLength(1);
  }, 180_000);

  test("3: /new starts clean", async () => {
    const old = await mention("C3", "OLD-MARKER keep this", "REPLY-OLD");
    await say("C3", `<@${BOT}> /new`);
    await until(async () => (await session("C3")) === null, 15_000);
    const before = (await calls()).length;
    const fresh = await mention("C3", "NEW-MARKER hello again", "REPLY-NEW");
    expect(fresh.id).not.toBe(old.id);
    const next = (await calls())[before]!;
    expect(next.text).toContain("NEW-MARKER");
    expect(next.text).not.toContain("OLD-MARKER");
  }, 120_000);

  test("4: a channel without the mode behaves as before", async () => {
    const before = (await calls()).length;
    await plan({ steps: [reply("REPLY-PLAIN")], usage: CHEAP });
    const ts = await say("C4", `<@${BOT}> PLAIN-MARKER hello`);
    await posted("REPLY-PLAIN");
    expect(await Sessions.findByThread(key("C4"))).toBeNull();
    const s = await Sessions.findByThread(key("C4", ts));
    expect(s).not.toBeNull();
    await idle(s!.id);
    expect(g.posts.find((p: any) => p.text.includes("REPLY-PLAIN")).thread_ts).toBe(ts);
    expect((await calls()).length).toBeGreaterThan(before);

    // An unmentioned root message starts nothing.
    const count = (await calls()).length;
    const unmentioned = await say("C4", "PLAIN-UNMENTIONED nothing for the bot");
    await Bun.sleep(1500);
    expect(await Sessions.findByThread(key("C4", unmentioned))).toBeNull();
    expect((await calls()).length).toBe(count);
  }, 120_000);

  test("7: a compaction run: a recorded backlog, one /compact input, a ledger row with a cost, the next turn resumes", async () => {
    const { startChannelCompaction } = await import("../../src/proactive/channel-compact-run");
    const ChannelWake = await import("../../src/db/channel-wake-state");
    await db.run("DELETE FROM channel_wake_state");
    // Mode on for this test: the `compacted` event's size is then recorded as the new measure.
    process.env.SLAUDE_CHANNEL_COMPACT = "on";
    const first = await mention("C5", "COMPACT-MENTION-ONE start", "REPLY-C5-ONE");
    await say("C5", "COMPACT-RECORD-A the queue is backed up");
    await until(() => transcriptHas("COMPACT-RECORD-A"), 45_000);
    await say("C5", "COMPACT-RECORD-B I drained it");
    await until(() => transcriptHas("COMPACT-RECORD-B"), 45_000);
    const postsBefore = g.posts.length;

    // The compaction's own model request (the summary) is answered by the mock like any other.
    await plan({ steps: [], usage: CHEAP });
    const mark = (await calls()).length;
    expect(await startChannelCompaction({ personaId: "default", channelId: "C5", teamId: "T", now: Date.now() }, { transport: g.h.__compact })).toBe("started");
    const { backgroundAgentId } = await import("../../src/background/skill-check");
    const agentId = await backgroundAgentId("default");
    const compactRuns = async () => (await Runs.listBetween(agentId, "2000-01-01", "2100-01-01")).filter((r) => r.pass === "channel-compact");
    await until(async () => !!(await compactRuns())[0]?.outcome, 90_000);
    const run = (await compactRuns())[0]!;
    expect(run).toMatchObject({ pass: "channel-compact", scope: "channel-compact:C5", outcome: "ok" });
    // The usage is in modelUsage, not in the result's own usage: the row must still have a cost.
    expect(run.costUsd).toBeGreaterThan(0);
    // The request carried the instructions, and nothing was said in the channel.
    const sent = (await calls()).slice(mark);
    expect(sent.some((c) => c.text.includes("open questions"))).toBe(true);
    expect(g.posts.length).toBe(postsBefore);
    await until(async () => (await ChannelWake.get(agentId, "C5"))?.compactions === 1, 15_000);
    expect(await ChannelWake.get(agentId, "C5")).toMatchObject({ compactRunId: null, compactFailures: 0 });
    expect((await ChannelWake.get(agentId, "C5"))!.compactCostUsd).toBeGreaterThan(0);

    // The next turn resumes the same session.
    const again = await mention("C5", "COMPACT-MENTION-TWO again", "REPLY-C5-TWO");
    expect(again.id).toBe(first.id);
    delete process.env.SLAUDE_CHANNEL_COMPACT;
  }, 240_000);

  /**
   * One channel session through four boots, a mention (normal boot), a wake, a
   * mention and a wake, and the raw first request each boot sent. The memory
   * provider is the process's (sqlite here), whose recent-turns block grows by
   * a turn at every boot, as the brain provider's does.
   */
  async function fourBoots(channel: string): Promise<{ name: string; first: RawRequest["body"]; last: RawRequest["body"] }[]> {
    const CAPS = { maxBudgetUsd: LOW_CAP, maxTurns: 20, maxMinutes: 5 };
    const out: { name: string; first: RawRequest["body"]; last: RawRequest["body"] }[] = [];
    const grab = async (name: string, from: number) => {
      const sent = (await raw()).slice(from).filter((r) => (r.body.tools ?? []).length > 0);
      out.push({ name, first: sent[0]!.body, last: sent.at(-1)!.body });
    };
    let mark = (await raw()).length;
    await mention(channel, "STABLE-ONE start", "REPLY-S1");
    await grab("normal 1", mark);
    mark = (await raw()).length;
    expect(await wake(channel, "STABLE-WAKE-ONE look", CAPS, CHEAP, [{ tool: FINISH_TOOL, args: FINISH_ARGS }])).toBe("ok");
    await grab("wake 1", mark);
    mark = (await raw()).length;
    await mention(channel, "STABLE-TWO again", "REPLY-S2");
    await grab("normal 2", mark);
    mark = (await raw()).length;
    expect(await wake(channel, "STABLE-WAKE-TWO look", CAPS, CHEAP, [{ tool: FINISH_TOOL, args: FINISH_ARGS }])).toBe("ok");
    await grab("wake 2", mark);
    return out;
  }

  test("8: setting off: the tool list is the same across boots, whatever the boot kind", async () => {
    const boots = await fourBoots("C6");
    // The disallowed MCP tools of a wake and of a normal boot differ, yet the CLI sends every MCP tool listed.
    for (const b of boots.slice(1)) expect(prefixDiff(boots[0]!.first, b.first).filter((l) => l.startsWith("tools"))).toEqual([]);
    // Not asserted: with the setting off the system prompt differs between boots whenever the memory block has
    // content (the session's recent turns). Whether it has any by the next boot depends on when the turn was
    // recorded, so the difference is covered with a fake provider in tests/agent/channel-stable-prefix.test.ts.
  }, 240_000);

  test("9: setting on: tools and system are byte-identical across four boots, the transcript prefix is shared, the cache marks sit alike", async () => {
    process.env.SLAUDE_CHANNEL_STABLE_PREFIX = "on";
    try {
      const boots = await fourBoots("C7");
      for (const b of boots.slice(1)) expect(prefixDiff(boots[0]!.first, b.first), `${boots[0]!.name} vs ${b.name}`).toEqual([]);
      // The billing header's own fields, apart from its per-request hash, are the same too.
      const billing = (x: RawBody) => (x.system as Array<{ text: string }>)[0]!.text.replace(/cch=[0-9a-f]+/, "");
      for (const b of boots.slice(1)) expect(billing(b.first)).toBe(billing(boots[0]!.first));
      // The recorded transcript is a prefix of the next boot's first request: a resume rewrites nothing.
      for (let i = 1; i < boots.length; i++) {
        const prev = boots[i - 1]!.last;
        expect(sharedMessagePrefix(prev, boots[i]!.first), `${boots[i - 1]!.name} to ${boots[i]!.name}`).toBe(prev.messages.length);
      }
      // Cache breakpoints: the same system blocks, and one on the last message of every request.
      const systemMarks = (x: RawBody) => cacheMarks(x).filter((m) => m.startsWith("system"));
      for (const b of boots) {
        expect(systemMarks(b.first)).toEqual(systemMarks(boots[0]!.first));
        expect(cacheMarks(b.first).filter((m) => m.startsWith("messages.")).map((m) => Number(m.split(".")[1]))).toEqual([b.first.messages.length - 1]);
      }
    } finally {
      delete process.env.SLAUDE_CHANNEL_STABLE_PREFIX;
    }
  }, 240_000);

  describe("the CLI itself", () => {
    let query: typeof import("@anthropic-ai/claude-agent-sdk").query;
    const env = () => ({ ...process.env, DISABLE_TELEMETRY: "1", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_ERROR_REPORTING: "1" });
    let cwd: string;

    beforeAll(async () => {
      ({ query } = await import("@anthropic-ai/claude-agent-sdk"));
      cwd = mkdtempSync(join(tmpdir(), "slaude-cli-cwd-"));
    });

    async function headless(prompt: string, options: object): Promise<any> {
      let result: any;
      try {
        for await (const m of query({ prompt, options: { cwd, env: env(), model: MODEL, settingSources: [], ...options } as any })) {
          if (m.type === "result") result = m;
        }
      } catch (e) {
        // The SDK throws after yielding an error result; the result is what counts.
        if (!result) throw e;
      }
      return result;
    }

    test("5: a resumed process starts its budget at zero", async () => {
      await plan({ steps: [], usage: COSTLY });
      const first = await headless("BUDGET-ONE spend", {});
      expect(first.subtype).toBe("success");
      expect(first.total_cost_usd).toBeGreaterThan(LOW_CAP);

      await plan({ steps: [], usage: CHEAP });
      const resumed = await headless("BUDGET-TWO cheap", { resume: first.session_id, maxBudgetUsd: LOW_CAP });
      expect(resumed.subtype).toBe("success");
      // Newer CLIs report a resumed run's total_cost_usd cumulative (the earlier
      // turns included); older ones started it at zero. What this run itself
      // spent is the difference either way.
      expect(resumed.total_cost_usd - first.total_cost_usd).toBeLessThan(LOW_CAP);

      // The same cap does stop a resumed run that overspends by itself, and
      // the cost it reports is this process's alone.
      await plan({ steps: [], usage: COSTLY });
      const over = await headless("BUDGET-THREE spend", { resume: first.session_id, maxBudgetUsd: LOW_CAP });
      // The cap stops it. (The reported cost is cumulative on newer CLIs, so
      // it is not bounded by this run's own cap.)
      expect(over.subtype).toBe("error_max_budget_usd");
    }, 120_000);

    test("6: UserPromptSubmit does not fire for a raw /compact", async () => {
      await plan({ steps: [], usage: CHEAP });
      const prompts: string[] = [];
      const hook = async (input: any) => {
        if (input.hook_event_name === "UserPromptSubmit") prompts.push(input.prompt);
        return { continue: true };
      };
      let compacted = false;
      let results = 0;
      let release!: () => void;
      const firstDone = new Promise<void>((r) => (release = r));
      let compactDone!: () => void;
      const secondDone = new Promise<void>((r) => (compactDone = r));
      const user = (text: string) => ({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null }) as any;
      async function* input() {
        yield user("COMPACT-ONE hello");
        await firstDone;
        yield user("/compact");
        await secondDone;
      }
      for await (const m of query({
        prompt: input(),
        options: { cwd, env: env(), model: MODEL, settingSources: [], hooks: { UserPromptSubmit: [{ hooks: [hook] }], PreCompact: [{ hooks: [async () => ((compacted = true), { continue: true })] }] } } as any,
      })) {
        if (m.type === "result") {
          results++;
          if (results === 1) release();
          else {
            compactDone();
            break;
          }
        }
      }
      expect(prompts.some((p) => p.includes("COMPACT-ONE"))).toBe(true);
      // The command did run: the assertion below is not vacuous.
      expect(compacted).toBe(true);
      expect(prompts.filter((p) => p.includes("/compact"))).toEqual([]);
    }, 120_000);
  });
});
