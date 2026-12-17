/**
 * Firing queued hand-overs (spec 2026-12-17, Firing): the fire-time recheck, the sequential fire, the
 * release of a claim that never started, and the drain at the end of a wake run.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { db } from "../../src/db/schema";
import { claimedAt, claimSlot } from "../../src/db/background-slots";
import { metrics } from "../../src/metrics";
import * as Runs from "../../src/db/background-runs";
import { finishSkillCheck } from "../../src/background/skill-check";
import { sweepStaleRuns } from "../../src/background/stale-runs";
import { settleWakeRun } from "../../src/proactive/wake-settle";
import { drainHandovers, fireHandovers, setHandoverFirer, type FireDeps } from "../../src/proactive/thread-handover-fire";
import {
  handoverClaimKey,
  handoverQueueFor,
  HANDOVER_PASS,
  recheckHandover,
  type HandoverDeps,
  type HandoverItem,
  type ThreadFacts,
} from "../../src/proactive/thread-handover";

const AGENT = "U0FIRE";
const LAST = "1700000000.000200";
const item = (over: Partial<HandoverItem> = {}): HandoverItem => ({
  agentId: AGENT,
  personaId: "default",
  sessionId: "S1",
  channel: "C0CHAN",
  threadTs: "1700000000.000100",
  note: "the answer is owed",
  lastTs: LAST,
  claimKey: handoverClaimKey("S1", LAST),
  ...over,
});

function series(result: string): number {
  for (const line of metrics.render().split("\n")) {
    if (line.startsWith("slaude_thread_handover_total{") && line.includes(`agent="${AGENT}"`) && line.includes(`result="${result}"`)) return Number(line.slice(line.lastIndexOf(" ") + 1));
  }
  return 0;
}

function facts(over: Partial<ThreadFacts> = {}): ThreadFacts {
  return { lastBy: "person", lastTs: LAST, lastUserId: "U0P", lastPersonId: "U0P", agentRun: 0, agentTookPart: true, recent: [], ...over };
}

function deps(over: Partial<HandoverDeps> = {}): HandoverDeps {
  return {
    mode: () => "own",
    session: async () => ({ id: "S1", engaged: true }),
    authorAllowed: async () => true,
    locked: async () => false,
    busy: async () => false,
    quietMinutes: () => 30,
    now: () => new Date(),
    facts: async () => facts(),
    claimed: async () => true,
    claim: async () => true,
    release: async () => {},
    wakeCount: () => 0,
    maxPerWake: () => 2,
    dayCount: async () => 0,
    maxPerDay: () => 20,
    budgetOk: async () => true,
    ...over,
  };
}

describe("recheckHandover", () => {
  test("everything still holds: null, and the claim, wake count, day count and budget are not asked", async () => {
    const asked: string[] = [];
    const d = deps({
      claimed: async () => (asked.push("claimed"), true),
      claim: async () => (asked.push("claim"), true),
      wakeCount: () => (asked.push("wakeCount"), 99),
      dayCount: async () => (asked.push("dayCount"), 99),
      budgetOk: async () => (asked.push("budget"), false),
    });
    expect(await recheckHandover(d, item())).toBeNull();
    expect(asked).toEqual([]);
  });
  test("the setting changed", async () => expect(await recheckHandover(deps({ mode: () => "legacy" }), item())).toBe("mode"));
  test("the session is gone, or is another one", async () => {
    expect(await recheckHandover(deps({ session: async () => null }), item())).toBe("no-session");
    expect(await recheckHandover(deps({ session: async () => ({ id: "S2", engaged: true }) }), item())).toBe("no-session");
  });
  test("disengaged, or the last person is now ignored", async () => {
    expect(await recheckHandover(deps({ session: async () => ({ id: "S1", engaged: false }) }), item())).toBe("not-engaged");
    expect(await recheckHandover(deps({ authorAllowed: async () => false }), item())).toBe("not-engaged");
  });
  test("locked, then busy", async () => {
    expect(await recheckHandover(deps({ locked: async () => true }), item())).toBe("locked");
    expect(await recheckHandover(deps({ busy: async () => true }), item())).toBe("busy");
  });
  test("the thread changed: a message after the claimed one, from anyone", async () => {
    expect(await recheckHandover(deps({ facts: async () => facts({ lastTs: "1700000999.000300" }) }), item())).toBe("changed");
    expect(await recheckHandover(deps({ facts: async () => facts({ lastTs: "1700000999.000300", lastBy: "agent", agentRun: 1 }) }), item())).toBe("changed");
  });
  test("a run of the agent's own messages at the limit", async () => expect(await recheckHandover(deps({ facts: async () => facts({ agentRun: 2 }) }), item())).toBe("unanswered"));
});

function fireDeps(over: Partial<FireDeps> = {}): FireDeps & { released: string[]; started: string[]; slept: number[] } {
  const released: string[] = [];
  const started: string[] = [];
  const slept: number[] = [];
  return Object.assign(
    {
      recheck: async () => null,
      start: async (i: HandoverItem) => (started.push(i.threadTs), { started: true as const }),
      release: async (i: HandoverItem) => void released.push(i.claimKey),
      stopped: () => false,
      sleep: async (ms: number) => void slept.push(ms),
      ...over,
    },
    { released, started, slept },
  );
}

describe("fireHandovers", () => {
  test("fires each item in order, one after the other, and releases none", async () => {
    const order: string[] = [];
    const d = fireDeps({
      start: async (i) => {
        order.push(`start ${i.threadTs}`);
        await Promise.resolve();
        order.push(`end ${i.threadTs}`);
        return { started: true };
      },
    });
    const before = series("fired");
    await fireHandovers([item({ threadTs: "1.1" }), item({ threadTs: "2.2", claimKey: "k2" })], d);
    expect(order).toEqual(["start 1.1", "end 1.1", "start 2.2", "end 2.2"]);
    expect(d.released).toEqual([]);
    expect(series("fired") - before).toBe(2);
  });

  test("a recheck refusal skips the item, releases its claim and counts the rule; the next item still fires", async () => {
    const d = fireDeps({ recheck: async (i) => (i.threadTs === "1.1" ? "changed" : null) });
    const before = series("refused:recheck-changed");
    await fireHandovers([item({ threadTs: "1.1", claimKey: "k1" }), item({ threadTs: "2.2", claimKey: "k2" })], d);
    expect(d.started).toEqual(["2.2"]);
    expect(d.released).toEqual(["k1"]);
    expect(series("refused:recheck-changed") - before).toBe(1);
  });

  test("busy is asked again a few times before it refuses, and clears if the session frees up", async () => {
    let n = 0;
    const d = fireDeps({ recheck: async () => (++n < 3 ? "busy" : null) });
    await fireHandovers([item()], d);
    expect(d.started).toEqual(["1700000000.000100"]);
    expect(d.slept.length).toBe(2);
    expect(d.released).toEqual([]);
    const stuck = fireDeps({ recheck: async () => "busy" });
    await fireHandovers([item({ claimKey: "kb" })], stuck);
    expect(stuck.started).toEqual([]);
    expect(stuck.released).toEqual(["kb"]);
  });

  test("a dispatch that throws before the turn started counts failed and releases the claim", async () => {
    const d = fireDeps({
      start: async () => {
        throw new Error("no slack client");
      },
    });
    const before = series("failed");
    await fireHandovers([item({ claimKey: "kf" }), item({ threadTs: "2.2", claimKey: "k2" })], d);
    expect(d.released).toEqual(["kf", "k2"]);
    expect(series("failed") - before).toBe(2);
  });

  test("a start refused by the budget releases the claim and counts the rule", async () => {
    const d = fireDeps({ start: async () => ({ started: false, rule: "budget" }) });
    const before = series("refused:budget");
    await fireHandovers([item({ claimKey: "kbud" })], d);
    expect(d.released).toEqual(["kbud"]);
    expect(series("refused:budget") - before).toBe(1);
  });

  test("a dispatch that fails after start() resolved, before the turn began, releases the claim late", async () => {
    const d = fireDeps({
      start: async (_i, late) => {
        queueMicrotask(() => late(new Error("boot failed")));
        return { started: true };
      },
    });
    const before = series("failed");
    await fireHandovers([item({ claimKey: "klate" })], d);
    await Promise.resolve();
    await Promise.resolve();
    expect(d.released).toEqual(["klate"]);
    expect(series("failed") - before).toBe(1);
  });

  test("a started turn never releases its claim, even when the turn later ends in error", async () => {
    const d = fireDeps();
    await fireHandovers([item({ claimKey: "kstarted" })], d);
    expect(d.released).toEqual([]);
  });

  test("shutting down: nothing fires and every claim goes back", async () => {
    let down = false;
    const d = fireDeps({ stopped: () => down });
    down = true;
    await fireHandovers([item({ claimKey: "a" }), item({ threadTs: "2.2", claimKey: "b" })], d);
    expect(d.started).toEqual([]);
    expect(d.released).toEqual(["a", "b"]);
  });

  test("shutdown that arrives during the first item's wait stops the rest", async () => {
    let down = false;
    const d = fireDeps({
      stopped: () => down,
      recheck: async () => {
        down = true;
        return null;
      },
    });
    await fireHandovers([item({ claimKey: "a" })], d);
    expect(d.started).toEqual([]);
    expect(d.released).toEqual(["a"]);
  });

  test("a recheck that throws is a failure of that item only", async () => {
    const d = fireDeps({
      recheck: async (i) => {
        if (i.claimKey === "boom") throw new Error("slack down");
        return null;
      },
    });
    await fireHandovers([item({ claimKey: "boom" }), item({ threadTs: "2.2", claimKey: "ok" })], d);
    expect(d.released).toEqual(["boom"]);
    expect(d.started).toEqual(["2.2"]);
  });
});

describe("drainHandovers", () => {
  let off: (() => void) | undefined;
  beforeEach(async () => {
    off?.();
    off = undefined;
    await db.run("DELETE FROM background_slots");
  });

  test("nothing fires while the wake runs: the queue only fills until the drain is asked", async () => {
    const fired: HandoverItem[][] = [];
    off = setHandoverFirer(async (items) => void fired.push(items));
    handoverQueueFor("run-a").enqueue(item());
    expect(fired).toEqual([]);
    await drainHandovers("run-a");
    expect(fired.length).toBe(1);
    expect(fired[0]!.map((i) => i.threadTs)).toEqual(["1700000000.000100"]);
  });

  test("the queue is taken once: a second drain of the same run fires nothing", async () => {
    const fired: HandoverItem[][] = [];
    off = setHandoverFirer(async (items) => void fired.push(items));
    handoverQueueFor("run-b").enqueue(item());
    await drainHandovers("run-b");
    await drainHandovers("run-b");
    expect(fired.length).toBe(1);
    expect(handoverQueueFor("run-b").count()).toBe(0);
  });

  test("an empty queue calls no firer", async () => {
    const fired: HandoverItem[][] = [];
    off = setHandoverFirer(async (items) => void fired.push(items));
    await drainHandovers("run-empty");
    expect(fired).toEqual([]);
  });

  test("with no firer (shutting down) the claims are released and nothing fires", async () => {
    const key = handoverClaimKey("S9", "5.5");
    await claimSlot(AGENT, HANDOVER_PASS, key);
    handoverQueueFor("run-c").enqueue(item({ sessionId: "S9", lastTs: "5.5", claimKey: key }));
    await drainHandovers("run-c");
    expect(await claimedAt(AGENT, HANDOVER_PASS, key)).toBeNull();
  });

  test("a firer that throws does not escape", async () => {
    off = setHandoverFirer(async () => {
      throw new Error("boom");
    });
    handoverQueueFor("run-d").enqueue(item());
    await drainHandovers("run-d");
  });
});

describe("what ends a wake run drains its queue", () => {
  let off: (() => void) | undefined;
  const fired: string[] = [];
  beforeEach(async () => {
    off?.();
    fired.length = 0;
    off = setHandoverFirer(async (items) => void fired.push(...items.map((i) => i.threadTs)));
    await db.run("DELETE FROM background_runs");
  });
  test("settling the wake run fires after it, whatever the outcome, and an unrelated run fires nothing", async () => {
    for (const outcome of ["ok", "stopped-budget", "error"]) {
      fired.length = 0;
      handoverQueueFor(`run-${outcome}`).enqueue(item({ threadTs: `t-${outcome}` }));
      await settleWakeRun({ agentId: AGENT, runId: `run-${outcome}`, outcome, costUsd: 0, now: Date.now() });
      await Bun.sleep(0);
      expect(fired).toEqual([`t-${outcome}`]);
    }
    fired.length = 0;
    await settleWakeRun({ agentId: AGENT, runId: "run-unrelated", outcome: "ok", costUsd: 0, now: Date.now() });
    await Bun.sleep(0);
    expect(fired).toEqual([]);
  });

  test("the wake's turn ending through its ledger finish fires; the wake's tool call itself does not", async () => {
    const day = "2026-12-17";
    const id = await Runs.start({ agentId: AGENT, pass: "heartbeat-wake", scope: "channel:C0CHAN", day, startedAt: Date.now() });
    handoverQueueFor(id).enqueue(item({ threadTs: "via-finish" }));
    // Queued during the wake: nothing yet.
    await Bun.sleep(0);
    expect(fired).toEqual([]);
    await finishSkillCheck({ runId: id, agentId: AGENT, usage: {}, outcome: "error", pass: "heartbeat-wake" });
    await Bun.sleep(5);
    expect(fired).toEqual(["via-finish"]);
  });

  test("a wake that lost its finish: the stale sweep closes it and its queue fires", async () => {
    const id = await Runs.start({ agentId: AGENT, pass: "heartbeat-wake", scope: "channel:C0CHAN", day: "2026-12-17", startedAt: Date.now() - 3 * 3_600_000 });
    handoverQueueFor(id).enqueue(item({ threadTs: "via-sweep" }));
    expect(await sweepStaleRuns(new Date())).toBe(1);
    await Bun.sleep(5);
    expect(fired).toEqual(["via-sweep"]);
  });
});
