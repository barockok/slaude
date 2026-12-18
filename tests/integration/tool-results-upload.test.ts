/**
 * An MCP image the real CLI saves under the session's tool-results directory
 * can be uploaded from there: the real AgentManager and CLI, a mock Anthropic
 * API (aimock) in a Node child, a stub stdio MCP server that returns an image.
 * The mock model calls the stub tool, reads the `[Image: source: <path>]` line
 * out of its result and passes that path to the surface upload tool.
 *
 * Armed like channel-session.test.ts (SLAUDE_REDIS_TEST_URL, node on the PATH).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { realEnabled, until } from "./harness";
import { makePng } from "../fixtures/make-png.mjs";

const armed = realEnabled && !!Bun.which("node");
const REPO = resolve(import.meta.dir, "../..");
const MODEL = "claude-sonnet-4-6";
const BOT = "U0BOT";
const REPLY_TOOL = "mcp__slaude_surface__reply";
const UPLOAD_TOOL = "mcp__slaude_surface__upload";
const SHOT_TOOL = "mcp__imgstub__shot";
const IMAGE_LINE = "\\[Image: source: ([^\\]\\s\"]+)\\]";

/** One tool call a request, from the plan's start; `argsFrom` takes an argument from a regex over the last tool result. */
const MOCK_SCRIPT = `
import { LLMock } from "@copilotkit/aimock";
import { createServer } from "node:http";
let plan = { steps: [] };
let next = 0;
let calls = [];
const textOf = (c) => (typeof c === "string" ? c : JSON.stringify(c ?? ""));
const lastToolResult = (messages) => {
  for (let i = messages.length - 1; i >= 0 && messages[i].role !== "assistant"; i--) if (messages[i].role === "tool") return textOf(messages[i].content);
  return null;
};
const mock = new LLMock({ port: 0 });
mock.on({ predicate: () => true }, (req) => {
  const messages = req.messages ?? [];
  const result = lastToolResult(messages);
  calls.push({ tools: (req.tools ?? []).map((t) => t.function?.name ?? t.name), toolResult: result });
  const usage = { input_tokens: 100, output_tokens: 150 };
  const step = plan.steps[next++];
  if (!step) return { content: "done", usage };
  const args = { ...(step.args ?? {}) };
  for (const [k, re] of Object.entries(step.argsFrom ?? {})) {
    const m = new RegExp(re).exec(result ?? "");
    if (m) args[k] = m[1];
  }
  return { toolCalls: [{ name: step.tool, arguments: JSON.stringify(args) }], usage };
});
const url = await mock.start();
const control = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    if (req.method === "POST") { plan = JSON.parse(body); next = 0; }
    res.end(JSON.stringify(calls));
  });
});
control.listen(0, "127.0.0.1", () => console.log("READY " + url + " " + control.address().port));
setInterval(() => {}, 60000);
`;

describe.skipIf(!armed)("an MCP image is uploadable from the session's tool-results directory", () => {
  let mock: ChildProcess;
  let controlUrl: string;
  let configDir: string;
  let plugins: string;
  let g: any;
  const uploads: Array<{ filename: string; bytes: Buffer }> = [];
  const saved: Record<string, string | undefined> = {};

  const plan = (steps: object[]) => fetch(controlUrl, { method: "POST", body: JSON.stringify({ steps }) });
  const calls = async (): Promise<Array<{ tools: string[]; toolResult: string | null }>> => (await (await fetch(controlUrl)).json()) as any;

  beforeAll(async () => {
    configDir = mkdtempSync(join(tmpdir(), "slaude-img-it-"));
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
    })) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }

    const { db } = await import("../../src/db/schema");
    const { AgentManager } = await import("../../src/agent/manager");
    const { createGateway } = await import("../../src/gateway/core/gateway");
    const { makeSlackSurfaceFactory } = await import("../../src/gateway/slack/surface");
    const { writeSoulFixture, WORLD } = await import("../../src/gateway/sim/soul-fixture");
    const { paths, ensureHome } = await import("../../src/config/home");
    ensureHome();
    plugins = join(paths.claudeConfig, "plugins");
    writeSoulFixture({ ...WORLD, trusted: ["C1"] });
    appendFileSync(paths.soul, `\n## Channel <#C1>\n### Session\n- Mode: channel\n`);

    // The stub MCP server rides in as an installed plugin's .mcp.json.
    const plugin = join(plugins, "imgstub");
    mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
    writeFileSync(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "imgstub", version: "1.0.0" }));
    writeFileSync(join(plugin, ".mcp.json"), JSON.stringify({ mcpServers: { imgstub: { command: "node", args: [join(REPO, "tests/fixtures/image-mcp.mjs")] } } }));
    writeFileSync(
      join(plugins, "installed_plugins.json"),
      JSON.stringify({ version: 2, plugins: { "imgstub@local": [{ scope: "user", installPath: plugin, version: "1.0.0" }] } }),
    );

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
      files: {
        uploadV2: async (a: any) => {
          const chunks: Buffer[] = [];
          for await (const c of a.file) chunks.push(Buffer.from(c));
          uploads.push({ filename: a.filename, bytes: Buffer.concat(chunks) });
          return { files: [{ id: "F1" }] };
        },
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
    g = { agent, h, posts, WORLD, emit: async (name: string, a: any) => handlers.get(name)?.(a), client };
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
    // The home is shared with other suites in this process: leave no plugin behind.
    if (plugins) {
      rmSync(join(plugins, "imgstub"), { recursive: true, force: true });
      rmSync(join(plugins, "installed_plugins.json"), { force: true });
    }
  }, 30_000);

  test("the saved image path in the tool result uploads the image", async () => {
    await plan([
      { tool: SHOT_TOOL },
      { tool: UPLOAD_TOOL, argsFrom: { path: IMAGE_LINE } },
      { tool: REPLY_TOOL, args: { text: "IMG-DONE" } },
    ]);
    await g.emit("message", {
      event: { type: "message", channel: "C1", channel_type: "channel", user: g.WORLD.manager, team: "T", ts: "9100.1", text: `<@${BOT}> take a screenshot and upload it` },
      client: g.client,
      context: { teamId: "T" },
    });
    await until(() => g.posts.some((p: any) => String(p.text).includes("IMG-DONE")), 60_000);

    const seen = await calls();
    // The stub tool was offered, and its result names a saved file.
    expect(seen[0]!.tools).toContain(SHOT_TOOL);
    expect(seen[1]!.toolResult).toMatch(/\[Image: source: [^\]]+\]/);
    // The upload was not refused, and Slack got the image's bytes.
    expect(seen[2]!.toolResult).not.toMatch(/upload refused/i);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.bytes.equals(makePng())).toBe(true);
    // The file came from this install's tool-results directory, not the working directory.
    expect(uploads[0]!.filename).toMatch(/\.png$/);
  }, 120_000);
});
