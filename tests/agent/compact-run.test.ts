/**
 * A channel compaction at the manager (spec 2026-12-09, section 6): the CLI's `compact_boundary`
 * message becomes a `compacted` event, and a `/compact` result (zero usage, the cost only in the
 * running `modelUsage`) closes its ledger run with what the compaction used. The fake SDK harness
 * is the one wake-caps.test.ts uses.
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
    const mgr = new AgentManager();

const COMPACT = "/compact keep the open questions";

describe("a channel compaction", () => {
  it("turns the CLI's compact_boundary into a compacted event", async () => {
    const mgr = new AgentManager();
    const row = await mgr.ensureSession(thread());
    const got: any[] = [];
    mgr.on("event", (e: any) => e.sessionId === row.id && got.push(e));
    plan((s) => {
      s.emit({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 90_000, post_tokens: 12_000 } });
      s.emit(res({ usage: usage(0, 0), modelUsage: modelUsage(1, 1) }));
    });
    await mgr.sendMessage(row.id, COMPACT);
    await until(() => got.some((e) => e.type === "done"), 3000, "done");
    expect(got.find((e) => e.type === "compacted")).toEqual({ type: "compacted", sessionId: row.id, trigger: "manual", preTokens: 90_000, postTokens: 12_000 });
    await shutdown(mgr, row.id);
  });
  it("leaves the sizes out when the CLI gives none, and ignores other system messages", async () => {
    const mgr = new AgentManager();
    const row = await mgr.ensureSession(thread());
    const got: any[] = [];
    mgr.on("event", (e: any) => e.sessionId === row.id && got.push(e));
    plan((s) => {
      s.emit({ type: "system", subtype: "status" });
      s.emit({ type: "system", subtype: "compact_boundary" });
      s.emit({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto" } });
      s.emit(res({ usage: usage(0, 0), modelUsage: modelUsage(1, 1) }));
    });
    await mgr.sendMessage(row.id, COMPACT);
    await until(() => got.some((e) => e.type === "done"), 3000, "done");
    expect(got.filter((e) => e.type === "compacted")).toEqual([{ type: "compacted", sessionId: row.id, trigger: "auto" }]);
    await shutdown(mgr, row.id);
  });
  it("closes its run with the modelUsage growth when the result's usage is zero", async () => {
    const mgr = new AgentManager();
    const row = await mgr.ensureSession(thread());
    let n = 0;
    plan((s) => {
      n++;
      if (n === 1) s.emit(res({ usage: usage(100, 10), modelUsage: modelUsage(100, 10) }));
      else s.emit(res({ usage: usage(0, 0), modelUsage: modelUsage(5100, 910) }));
    });
    await mgr.sendMessage(row.id, "first");
    await until(() => n === 1, 3000, "first turn");
    const { run, finishes } = recorder("run-c1");
    await Bun.sleep(20);
    await mgr.sendMessage(row.id, COMPACT, { backgroundRun: run });
    await until(() => finishes.length === 1, 3000, "finish");
    expect(finishes[0]!.outcome).toBe("ok");
    expect(finishes[0]!.usage).toEqual({ [MODEL]: { input: 5000, output: 900, cache_read: 0, cache_write: 0 } });
    await shutdown(mgr, row.id);
  });
});
