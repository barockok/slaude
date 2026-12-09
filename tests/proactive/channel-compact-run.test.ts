/**
 * Starting a channel session's compaction (spec 2026-12-09, section 6): the busy and budget refusals,
 * the claim on the channel, the undo when a turn got there first, and the one input it dispatches.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { db } from "../../src/db/schema";
import * as Runs from "../../src/db/background-runs";
import * as ChannelWake from "../../src/db/channel-wake-state";
import { startSkillCheck } from "../../src/background/skill-check";
import { compactInput, startChannelCompaction, type CompactTarget, type CompactTransport } from "../../src/proactive/channel-compact-run";
import { WakeTargetBusyError } from "../../src/proactive/wake";
import { metrics } from "../../src/metrics";
import { resetAgentId, setAgentId } from "../../src/knowledge/agent-identity";

const A = "U0AGENT";
const NOW = 1_800_000_000_000;
const REQ = { personaId: "default", channelId: "C1", teamId: "T1", now: NOW };

function counted(result: string): number {
  for (const line of metrics.render().split("\n")) {
    if (line.startsWith("slaude_channel_compact_total{") && line.includes(`agent="${A}"`) && line.includes(`result="${result}"`)) return Number(line.slice(line.lastIndexOf(" ") + 1));
  }
  return 0;
}

function fakeTransport(over: Partial<CompactTransport> = {}) {
  const sent: { target: CompactTarget; input: string; run: { runId: string; agentId: string } }[] = [];
  const t: CompactTransport = {
    busy: async () => false,
    dispatch: async (target, input, run) => void sent.push({ target, input, run }),
    ...over,
  };
  return { t, sent };
}
const noSleep = async () => {};

let spies: Array<ReturnType<typeof spyOn>> = [];
beforeEach(async () => {
  setAgentId(A);
  await db.run("DELETE FROM channel_wake_state");
  await db.run("DELETE FROM background_runs");
  spies = (["log", "warn", "error"] as const).map((k) => spyOn(console, k).mockImplementation(() => {}));
});
afterEach(() => {
  for (const s of spies) s.mockRestore();
  resetAgentId();
});

describe("the compaction's input", () => {
  test("is `/compact ` and the instructions on one line", () => {
    const input = compactInput();
    expect(input.startsWith("/compact ")).toBe(true);
    expect(input).not.toContain("\n");
    expect(input).toContain("open questions");
  });
});

describe("startChannelCompaction", () => {
  test("happy path: one run, the channel claimed, one `/compact` input dispatched with the run and no caps", async () => {
    const { t, sent } = fakeTransport();
    expect(await startChannelCompaction(REQ, { transport: t })).toBe("started");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.input.startsWith("/compact ")).toBe(true);
    expect(sent[0]!.target).toEqual({ teamId: "T1", channelId: "C1", threadTs: expect.stringContaining("C1"), personaId: "default", agentId: A });
    const runs = (await Runs.listBetween(A, "2000-01-01", "2100-01-01")).filter((r) => r.pass === "channel-compact");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ id: sent[0]!.run.runId, scope: "channel-compact:C1", outcome: null });
    expect((await ChannelWake.get(A, "C1"))?.compactRunId).toBe(sent[0]!.run.runId);
  });

  test("a turn or wake running: busy, no run opened, nothing claimed", async () => {
    const { t, sent } = fakeTransport({ busy: async () => true });
    const before = counted("skipped-busy");
    expect(await startChannelCompaction(REQ, { transport: t })).toBe("busy");
    expect(sent).toHaveLength(0);
    expect(await Runs.listOpen("channel-compact", NOW + 1e12)).toHaveLength(0);
    expect(await ChannelWake.get(A, "C1")).toBeNull();
    expect(counted("skipped-busy")).toBe(before + 1);
  });

  test("a turn that is ending is waited for, up to the wait given", async () => {
    let calls = 0;
    const { t, sent } = fakeTransport({ busy: async () => ++calls < 3 });
    expect(await startChannelCompaction({ ...REQ, waitIdleMs: 5000 }, { transport: t, sleep: noSleep })).toBe("started");
    expect(calls).toBe(3);
    expect(sent).toHaveLength(1);
    const never = fakeTransport({ busy: async () => true });
    expect(await startChannelCompaction({ ...REQ, channelId: "C2", waitIdleMs: 1000 }, { transport: never.t, sleep: noSleep })).toBe("busy");
  });

  test("no budget left: counted, nothing claimed or dispatched", async () => {
    const { t, sent } = fakeTransport();
    const before = counted("skipped-budget");
    const startRun = ((a: Parameters<typeof startSkillCheck>[0]) => startSkillCheck(a, { budget: () => ({ limitUsd: 0.01, timeZone: "UTC" }) })) as typeof startSkillCheck;
    expect(await startChannelCompaction(REQ, { transport: t, startRun })).toBe("no-budget");
    expect(sent).toHaveLength(0);
    expect(await ChannelWake.get(A, "C1")).toBeNull();
    expect(counted("skipped-budget")).toBe(before + 1);
  });

  test("no model for the run (an unpriced model today): counted skipped-model, no claim, nothing dispatched", async () => {
    const { t, sent } = fakeTransport();
    const startRun = (async () => ({ ok: false, reason: "model" })) as unknown as typeof startSkillCheck;
    const before = counted("skipped-model");
    const budget = counted("skipped-budget");
    expect(await startChannelCompaction(REQ, { transport: t, startRun })).toBe("no-model");
    expect(sent).toHaveLength(0);
    expect(await ChannelWake.get(A, "C1")).toBeNull();
    expect(counted("skipped-model")).toBe(before + 1);
    expect(counted("skipped-budget")).toBe(budget);
  });

  test("the run is for the compact pass and the channel's scope", async () => {
    const seen: unknown[] = [];
    const { t } = fakeTransport();
    const startRun = ((a: Parameters<typeof startSkillCheck>[0]) => {
      seen.push(a);
      return startSkillCheck(a);
    }) as typeof startSkillCheck;
    await startChannelCompaction(REQ, { transport: t, startRun });
    expect(seen[0]).toMatchObject({ personaId: "default", scope: "channel-compact:C1", pass: "channel-compact" });
  });

  test("a lost claim closes the run with no usage and dispatches nothing", async () => {
    // Another compaction holds the channel with an open run.
    const holder = await Runs.start({ agentId: A, pass: "channel-compact", scope: "channel-compact:C1", day: "2026-10-26", startedAt: NOW });
    await ChannelWake.noteCompactStart(A, "C1", holder, NOW);
    const { t, sent } = fakeTransport();
    expect(await startChannelCompaction(REQ, { transport: t })).toBe("busy");
    expect(sent).toHaveLength(0);
    const mine = (await Runs.listBetween(A, "2000-01-01", "2100-01-01")).filter((r) => r.pass === "channel-compact" && r.id !== holder);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ outcome: "ok", costUsd: 0 });
    expect((await ChannelWake.get(A, "C1"))?.compactRunId).toBe(holder);
    // The holder is not settled by the loser's close.
    expect((await ChannelWake.get(A, "C1"))?.compactions).toBe(0);
  });

  test("a turn that began first (WakeTargetBusyError): the claim is undone, the run closed empty, busy returned", async () => {
    const { t } = fakeTransport({
      dispatch: async () => {
        throw new WakeTargetBusyError("a turn is running");
      },
    });
    expect(await startChannelCompaction(REQ, { transport: t })).toBe("busy");
    const runs = (await Runs.listBetween(A, "2000-01-01", "2100-01-01")).filter((r) => r.pass === "channel-compact");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ outcome: "ok", costUsd: 0 });
    expect(await ChannelWake.get(A, "C1")).toMatchObject({ compactRunId: null, compactFailures: 0, compactions: 0 });
  });

  test("any other dispatch error closes the run as an error and counts a failure", async () => {
    const { t } = fakeTransport({
      dispatch: async () => {
        throw new Error("queue is down");
      },
    });
    expect(await startChannelCompaction(REQ, { transport: t })).toBe("failed");
    const runs = (await Runs.listBetween(A, "2000-01-01", "2100-01-01")).filter((r) => r.pass === "channel-compact");
    expect(runs[0]).toMatchObject({ outcome: "error" });
    expect(await ChannelWake.get(A, "C1")).toMatchObject({ compactRunId: null, compactFailures: 1, compactions: 0 });
  });

  test("a second start for a channel already starting is refused without a second run", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { t, sent } = fakeTransport({ dispatch: async (target, input, run) => { await gate; sent.push({ target, input, run }); } });
    const first = startChannelCompaction(REQ, { transport: t });
    await Bun.sleep(20);
    expect(await startChannelCompaction(REQ, { transport: t })).toBe("busy");
    release();
    expect(await first).toBe("started");
    expect(sent).toHaveLength(1);
  });

  test("a failure of the check itself is reported as failed, never thrown", async () => {
    const { t } = fakeTransport({ busy: async () => false });
    const startRun = (() => {
      throw new Error("ledger down");
    }) as unknown as typeof startSkillCheck;
    expect(await startChannelCompaction(REQ, { transport: t, startRun })).toBe("failed");
  });
});
