/**
 * The options a channel session boots with, across boot kinds (spec 2026-12-09
 * section 6a): with SLAUDE_CHANNEL_STABLE_PREFIX on, the system prompt and the
 * tool-affecting options of a wake boot and a normal boot are the same, so the
 * provider's prompt cache matches the whole transcript. The fake SDK harness is
 * the one wake-caps.test.ts uses.
 */
import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test";

process.env.SLAUDE_MEMORY = "sqlite";
process.env.SLAUDE_AUTO_EVOLVE = "1";
process.env.SLAUDE_IDLE_MINUTES = "0";

const realSdk = await import("@anthropic-ai/claude-agent-sdk");
const realQuery = realSdk.query;
type QueryArgs = { prompt: AsyncIterable<any>; options: any };
const passthrough = (args: QueryArgs) => realQuery(args as any);
let currentQuery: (args: QueryArgs) => any = passthrough;
mock.module("@anthropic-ai/claude-agent-sdk", () => ({ ...realSdk, query: (args: QueryArgs) => currentQuery(args) }));

const { AgentManager, WakeBusyError } = await import("../../src/agent/manager");
const { dbSessionStore } = await import("../../src/agent/session-store");
const Sessions = await import("../../src/db/sessions");
const { resolveDocs, sessionGuardrails } = await import("../../src/guardrails/resolve");
const { liveCalls } = await import("../../src/voice/turn-flags");
import type { BackgroundTurnRun } from "../../src/agent/manager";
import type { ModelTokens } from "../../src/background/prices";

class FakeSession {
  out: any[] = [];
  ended = false;
  /** While set, the query keeps running after its input closes (a slow exit). */
  holdExit: Promise<void> | null = null;
  err: Error | null = null;
  users: any[] = [];
  onUser: ((um: any) => void) | null = null;
  _wake: (() => void) | null = null;
  wake() {
    const w = this._wake;
    this._wake = null;
    w?.();
  }
  emit(m: any) {
    this.out.push(m);
    this.wake();
  }
  start({ prompt, options }: QueryArgs) {
    const self = this;
    options.abortController?.signal.addEventListener("abort", () => {
      self.err = new Error("aborted by controller");
      self.wake();
    });
    (async () => {
      try {
        for await (const um of prompt) {
          self.users.push(um);
          self.onUser?.(um);
        }
        self.ended = true;
        self.wake();
      } catch (e) {
        self.err = e as Error;
        self.wake();
      }
    })();
    return {
      async *[Symbol.asyncIterator]() {
        while (true) {
          if (self.err) {
            const e = self.err;
            self.err = null;
            throw e;
          }
          if (self.out.length > 0) {
            yield self.out.shift();
            continue;
          }
          if (self.ended) {
            if (self.holdExit) await self.holdExit;
            return;
          }
          await new Promise<void>((r) => (self._wake = r));
        }
      },
      setPermissionMode: async () => ({}),
      mcpServerStatus: async () => [],
      interrupt: async () => {},
    };
  }
}

let pending: FakeSession[] = [];
function plan(onUser: (s: FakeSession, text: string) => void): FakeSession {
  const fs = new FakeSession();
  fs.onUser = (um) => onUser(fs, String(um.message.content));
  pending.push(fs);
  return fs;
}

let seq = 0;
const thread = () => ({ team_id: "T0TEAM", channel_id: "C0TEAM", thread_ts: `${Date.now()}.${++seq}` });
async function until(cond: () => boolean, ms = 3000, label = "condition") {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${label}`);
    await Bun.sleep(5);
  }
}
const MODEL = "claude-test-1";
const usage = (input: number, output: number) => ({ input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
/** modelUsage is the CLI process's running total. */
const modelUsage = (input: number, output: number) => ({ [MODEL]: { inputTokens: input, outputTokens: output, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 200_000 } });
const tool = (name: string) => ({ type: "tool_use", name, input: {} });
const asst = (blocks: any[], extra: Record<string, unknown> = {}) => ({ type: "assistant", message: { content: blocks, ...extra } });
const res = (over: Record<string, unknown> = {}) => ({ type: "result", subtype: "success", is_error: false, ...over });
const isCheck = (text: string) => text.includes("<auto-evolve>");


async function shutdown(mgr: InstanceType<typeof AgentManager>, id: string) {
  if (!mgr.isLive(id)) return;
  mgr.reload(id);
  await until(() => !mgr.isLive(id), 3000, `shutdown of ${id}`);
}


/** Microtask ticks a live, never-woken session's send takes to resolve. */
const TICKS = 3;
const BG = '<runtime-check kind="wake">look</runtime-check>';
function recorder(runId = "run-w1") {
  const finishes: { usage: ModelTokens; outcome: string; stats: unknown }[] = [];
  const run: BackgroundTurnRun = { runId, finish: async (usage, outcome, stats) => void finishes.push({ usage, outcome, stats }) };
  return { run, finishes };
}
let lastOptions: any;
beforeEach(() => {
  pending = [];
  lastOptions = undefined;
  currentQuery = (args) => {
    lastOptions = args.options;
    return (pending.shift() ?? new FakeSession()).start(args);
  };
});
afterAll(() => {
  currentQuery = passthrough;
});
function events(mgr: InstanceType<typeof AgentManager>, id: string) {
  const seen: string[] = [];
  mgr.on("event", (e: any) => {
    if (e.sessionId === id) seen.push(e.type);
  });
  return seen;
}


const CHANNEL = () => ({ team_id: "T0TEAM", channel_id: "C0STABLE", thread_ts: "channel:C0STABLE" });
/** A memory provider whose block changes at every boot, as a growing recent-turns list does. */
let memoryCalls = 0;
const changingMemory = { prefetch: async () => `<recent-turns>boot ${++memoryCalls}</recent-turns>`, syncTurn: async () => {} };
/** The baseline prompt names the tag in prose; the block itself opens with a newline and its content. */
const MEMORY_OPEN = "<memory-context>\n<recent-turns>";
const NORMAL_TEXT = "hello";

/** Boot the session once, as a wake or as a normal turn, and return the options it was given. */
async function boot(mgr: InstanceType<typeof AgentManager>, id: string, kind: "wake" | "normal") {
  lastOptions = undefined;
  plan((s) => {
    // The first assistant message is what marks the session started, so a later boot resumes.
    s.emit(asst([{ type: "text", text: "ok" }]));
    s.emit(res({ usage: usage(1, 1), modelUsage: modelUsage(1, 1) }));
  });
  if (kind === "wake") {
    const { run, finishes } = recorder();
    await mgr.sendMessage(id, BG, { backgroundRun: run, wake: { maxBudgetUsd: 0.5 } });
    await until(() => finishes.length === 1, 3000, "finish");
  } else {
    const seen = events(mgr, id);
    await mgr.sendMessage(id, NORMAL_TEXT);
    await until(() => seen.includes("done"), 3000, "done");
  }
  const o = lastOptions;
  await shutdown(mgr, id);
  return o;
}
const sysText = (o: any): string => (typeof o.systemPrompt === "string" ? o.systemPrompt : `${o.systemPrompt.preset}\n${o.systemPrompt.append}`);
/** What the CLI turns into the request's `tools`: built-in names stay in or out by disallowedTools; an MCP tool stays listed (measured). */
const builtinDenied = (o: any) => (o.disallowedTools as string[]).filter((t) => !t.startsWith("mcp__")).sort();

async function fourBoots() {
  const mgr = new AgentManager();
  mgr.setMemoryProvider(changingMemory);
  const row = await mgr.ensureSession(CHANNEL());
  const kinds = ["normal", "wake", "normal", "wake"] as const;
  const out: any[] = [];
  for (const k of kinds) out.push(await boot(mgr, row.id, k));
  return out;
}

describe("a channel session's options across boot kinds", () => {
  it("setting on: one system prompt for every boot, memory block not in it once the session resumes", async () => {
    process.env.SLAUDE_CHANNEL_STABLE_PREFIX = "on";
    try {
      const [n1, w1, n2, w2] = await fourBoots();
      // The first boot has no transcript yet, so it keeps what memory it has; every later boot is the same.
      expect(sysText(w1)).toBe(sysText(n2));
      expect(sysText(n2)).toBe(sysText(w2));
      expect(sysText(w1)).not.toContain(MEMORY_OPEN);
      expect(sysText(n1)).toContain(MEMORY_OPEN);
    } finally {
      delete process.env.SLAUDE_CHANNEL_STABLE_PREFIX;
    }
  });
  it("setting on: nothing that changes the tools differs between a wake and a normal boot", async () => {
    process.env.SLAUDE_CHANNEL_STABLE_PREFIX = "on";
    try {
      const [, w1, n2, w2] = await fourBoots();
      for (const [a, b] of [[w1, n2], [n2, w2]]) {
        expect(builtinDenied(a)).toEqual(builtinDenied(b));
        expect(a.model).toBe(b.model);
        expect(a.plugins).toEqual(b.plugins);
        expect(a.skills).toEqual(b.skills);
        expect(a.tools).toEqual(b.tools);
        expect(a.allowedTools).toEqual(b.allowedTools);
        expect(a.toolAliases).toEqual(b.toolAliases);
        expect(Object.keys(a.mcpServers ?? {})).toEqual(Object.keys(b.mcpServers ?? {}));
      }
    } finally {
      delete process.env.SLAUDE_CHANNEL_STABLE_PREFIX;
    }
  });
  it("a wake still hides what it may not call, and a normal boot hides the wake's own tools (call-time limits unchanged)", async () => {
    process.env.SLAUDE_CHANNEL_STABLE_PREFIX = "on";
    try {
      const [n1, w1] = await fourBoots();
      expect(w1.disallowedTools).toContain("mcp__slaude_slack__reply");
      expect(w1.disallowedTools).not.toContain("mcp__slaude_runtime__proactive_post");
      expect(n1.disallowedTools).toContain("mcp__slaude_runtime__proactive_post");
      expect(n1.disallowedTools).not.toContain("mcp__slaude_slack__reply");
    } finally {
      delete process.env.SLAUDE_CHANNEL_STABLE_PREFIX;
    }
  });
  it("setting off: memory is in the system prompt at every boot, as before", async () => {
    const [n1, w1, n2] = await fourBoots();
    for (const o of [n1, w1, n2]) expect(sysText(o)).toContain(MEMORY_OPEN);
    expect(sysText(w1)).not.toBe(sysText(n2));
  });
  it("a memory provider that fails leaves the boot without a memory block, and the turn still runs", async () => {
    const mgr = new AgentManager();
    mgr.setMemoryProvider({ prefetch: async () => Promise.reject(new Error("memory is down")), syncTurn: async () => {} });
    const row = await mgr.ensureSession({ team_id: "T0TEAM", channel_id: "C0STABLE", thread_ts: `${Date.now()}.${++seq}` });
    const o = await boot(mgr, row.id, "normal");
    // The runtime's own text names the tag; the block itself opens with the tag on a line of its own.
    expect(sysText(o)).not.toContain("<memory-context>\n");
  });
  it("setting on: a session that is not a channel session keeps its memory block", async () => {
    process.env.SLAUDE_CHANNEL_STABLE_PREFIX = "on";
    try {
      const mgr = new AgentManager();
      mgr.setMemoryProvider(changingMemory);
      const row = await mgr.ensureSession({ team_id: "T0TEAM", channel_id: "C0STABLE", thread_ts: `${Date.now()}.${++seq}` });
      await boot(mgr, row.id, "normal");
      const again = await boot(mgr, row.id, "normal");
      expect(sysText(again)).toContain(MEMORY_OPEN);
    } finally {
      delete process.env.SLAUDE_CHANNEL_STABLE_PREFIX;
    }
  });
});
