import { beforeEach, describe, expect, test } from "bun:test";
import { db } from "../../src/db/schema";
import { claimSlot } from "../../src/db/background-slots";
import {
  checkHandover,
  HANDOVER_PASS,
  handoverClaimKey,
  handoverQueueFor,
  dropHandoverQueue,
  readThreadFacts,
  type HandoverDeps,
  type HandoverRule,
  type ThreadFacts,
} from "../../src/proactive/thread-handover";

const NOW = new Date("2026-12-17T12:00:00Z");
const nowSec = NOW.getTime() / 1000;
const ago = (min: number): string => (nowSec - min * 60).toFixed(6);
const input = { channel: "C0CHAN", threadTs: "1700000000.000100", agentId: "U0AGENT", personaId: "default" };

function facts(over: Partial<ThreadFacts> = {}): ThreadFacts {
  return { lastBy: "person", lastTs: ago(60), lastUserId: "U0PERSON", lastPersonId: "U0PERSON", agentRun: 0, agentTookPart: true, recent: [], ...over };
}

function deps(over: Partial<HandoverDeps> = {}): HandoverDeps & { claims: Set<string>; calls: string[] } {
  const claims = new Set<string>();
  const calls: string[] = [];
  const base: HandoverDeps = {
    mode: () => "own",
    session: async () => ({ id: "S1", engaged: true }),
    authorAllowed: async () => true,
    locked: async () => false,
    busy: async () => false,
    quietMinutes: () => 30,
    now: () => NOW,
    facts: async () => {
      calls.push("facts");
      return facts();
    },
    claimed: async (k) => claims.has(k),
    claim: async (k) => {
      if (claims.has(k)) return false;
      claims.add(k);
      return true;
    },
    release: async (k) => void claims.delete(k),
    wakeCount: () => 0,
    maxPerWake: () => 2,
    dayCount: async () => 0,
    maxPerDay: () => 20,
    budgetOk: async () => true,
    ...over,
  };
  return Object.assign(base, { claims, calls });
}

const refused = async (d: HandoverDeps, rule: HandoverRule) => expect(await checkHandover(d, input, { take: false })).toEqual({ ok: false, rule });

describe("checkHandover guards, in the spec's order", () => {
  test("all hold: ok, and it takes the claim once", async () => {
    const d = deps();
    const r = await checkHandover(d, input);
    expect(r.ok).toBe(true);
    expect(d.claims.has(handoverClaimKey("S1", facts().lastTs))).toBe(true);
    expect(await checkHandover(d, input)).toEqual({ ok: false, rule: "already-handed-over" });
  });
  test("1 mode: legacy and off refuse before any read", async () => {
    for (const mode of ["legacy", "off"] as const) {
      const d = deps({ mode: () => mode });
      await refused(d, "mode");
      expect(d.calls).toEqual([]);
    }
  });
  test("2 no session", () => refused(deps({ session: async () => null }), "no-session"));
  test("3 not engaged", () => refused(deps({ session: async () => ({ id: "S1", engaged: false }) }), "not-engaged"));
  test("3 the last human author is ignored or denied", async () => {
    const seen: string[] = [];
    await refused(deps({ authorAllowed: async (u) => (seen.push(u), false) }), "not-engaged");
    expect(seen).toEqual(["U0PERSON"]);
  });
  test("3 no human in the thread: the author check is skipped", async () => {
    const d = deps({ authorAllowed: async () => false, facts: async () => facts({ lastBy: "agent", lastPersonId: null, agentRun: 1 }) });
    expect((await checkHandover(d, input, { take: false })).ok).toBe(true);
  });
  test("4 locked", () => refused(deps({ locked: async () => true }), "locked"));
  test("5 busy", () => refused(deps({ busy: async () => true }), "busy"));
  test("6 not quiet: newer than the quiet time", () => refused(deps({ facts: async () => facts({ lastTs: ago(10) }) }), "not-quiet"));
  test("6 quiet time is read per check", async () => {
    const d = deps({ facts: async () => facts({ lastTs: ago(40) }), quietMinutes: () => 45 });
    await refused(d, "not-quiet");
    expect((await checkHandover({ ...d, quietMinutes: () => 30 }, input, { take: false })).ok).toBe(true);
  });
  test("7 unanswered: two agent messages at the end", async () => {
    await refused(deps({ facts: async () => facts({ lastBy: "agent", agentRun: 2 }) }), "unanswered");
    expect((await checkHandover(deps({ facts: async () => facts({ lastBy: "agent", agentRun: 1 }) }), input, { take: false })).ok).toBe(true);
  });
  test("8 already handed over", async () => {
    const d = deps();
    d.claims.add(handoverClaimKey("S1", facts().lastTs));
    await refused(d, "already-handed-over");
  });
  test("9 wake limit", () => refused(deps({ wakeCount: () => 2 }), "wake-limit"));
  test("10 day limit", () => refused(deps({ dayCount: async () => 20 }), "day-limit"));
  test("11 budget", () => refused(deps({ budgetOk: async () => false }), "budget"));

  test("order: each rule wins over every later one", async () => {
    // everything fails at once; remove one failure at a time from the front
    const bad = (over: Partial<HandoverDeps> = {}) =>
      deps({ session: async () => ({ id: "S1", engaged: false }), locked: async () => true, busy: async () => true, facts: async () => facts({ lastTs: ago(1), lastBy: "agent", agentRun: 3 }), wakeCount: () => 9, dayCount: async () => 99, budgetOk: async () => false, ...over });
    await refused(bad({ mode: () => "off" }), "mode");
    await refused(bad({ session: async () => null }), "no-session");
    await refused(bad(), "not-engaged");
    await refused(bad({ session: async () => ({ id: "S1", engaged: true }) }), "locked");
    await refused(bad({ session: async () => ({ id: "S1", engaged: true }), locked: async () => false }), "busy");
    await refused(bad({ session: async () => ({ id: "S1", engaged: true }), locked: async () => false, busy: async () => false }), "not-quiet");
    const q = { session: async () => ({ id: "S1", engaged: true }), locked: async () => false, busy: async () => false, facts: async () => facts({ lastBy: "agent", agentRun: 3 }) };
    await refused(bad(q), "unanswered");
    const u = { ...q, facts: async () => facts() };
    const key = handoverClaimKey("S1", facts().lastTs);
    const taken = bad(u);
    taken.claims.add(key);
    await refused(taken, "already-handed-over");
    await refused(bad(u), "wake-limit");
    await refused(bad({ ...u, wakeCount: () => 0 }), "day-limit");
    await refused(bad({ ...u, wakeCount: () => 0, dayCount: async () => 0 }), "budget");
  });

  test("a refusal after the claim gives the claim back", async () => {
    const d = deps({ wakeCount: () => 2 });
    expect(await checkHandover(d, input)).toEqual({ ok: false, rule: "wake-limit" });
    expect(d.claims.size).toBe(0);
  });
  test("a dry run takes nothing", async () => {
    const d = deps();
    expect((await checkHandover(d, input, { take: false })).ok).toBe(true);
    expect(d.claims.size).toBe(0);
  });
  test("one Slack read per check, and none when facts are given", async () => {
    const d = deps();
    await checkHandover(d, input, { take: false });
    expect(d.calls).toEqual(["facts"]);
    const d2 = deps();
    await checkHandover(d2, input, { take: false, facts: facts() });
    expect(d2.calls).toEqual([]);
  });
});

describe("the claim in background_slots", () => {
  beforeEach(async () => {
    await db.run("DELETE FROM background_slots WHERE pass = ?", [HANDOVER_PASS]);
  });
  test("compare-and-set: the second taker loses; release lets it back; the day count follows", async () => {
    const { slotClaims } = await import("../../src/proactive/thread-handover");
    const c = slotClaims("U0AGENT");
    const key = handoverClaimKey("S1", "1.0");
    expect(await c.claimed(key)).toBe(false);
    expect(await c.claim(key)).toBe(true);
    expect(await c.claim(key)).toBe(false);
    expect(await c.claimed(key)).toBe(true);
    expect(await c.countSince(Date.now() - 1000)).toBe(1);
    await c.release(key);
    expect(await c.claimed(key)).toBe(false);
    expect(await c.countSince(Date.now() - 1000)).toBe(0);
    expect(await c.claim(key)).toBe(true);
    await claimSlot("U0AGENT", HANDOVER_PASS, "handover:S2@2.0", Date.now() - 3 * 86_400_000);
    expect(await c.countSince(Date.now() - 86_400_000)).toBe(1);
  });
});

describe("readThreadFacts", () => {
  const client = (messages: Record<string, unknown>[]) => ({ conversations: { replies: async () => ({ messages }) } }) as never;
  test("who spoke last, the run, the last three as data", async () => {
    const f = await readThreadFacts(
      client([
        { ts: "1.1", user: "U0PERSON", text: "hi" },
        { ts: "2.1", user: "U0AGENT", text: "on it" },
        { ts: "3.1", user: "U0AGENT", text: `token ${"xo" + "xb"}-123456789012-abcdefghijkl` },
        { ts: "4.1", user: "U0OTHER", bot_id: "B1", text: "bot" },
      ]),
      "C0CHAN",
      "1.1",
      "U0AGENT",
    );
    expect(f.lastBy).toBe("other");
    expect(f.lastTs).toBe("4.1");
    expect(f.agentRun).toBe(0);
    expect(f.agentTookPart).toBe(true);
    expect(f.lastPersonId).toBe("U0PERSON");
    expect(f.recent).toHaveLength(3);
    expect(JSON.stringify(f.recent)).not.toContain("123456789012-abcdefghijkl");
  });
  test("agent last: run counted", async () => {
    const f = await readThreadFacts(client([{ ts: "1.1", user: "U0PERSON", text: "q" }, { ts: "2.1", user: "U0AGENT", text: "a" }]), "C0CHAN", "1.1", "U0AGENT");
    expect(f.lastBy).toBe("agent");
    expect(f.agentRun).toBe(1);
  });
});

describe("the queue of a wake run", () => {
  test("enqueue, list, count, per run, dropped after", () => {
    const q = handoverQueueFor("run-q");
    expect(q.count()).toBe(0);
    q.enqueue({ agentId: "U0AGENT", personaId: "default", sessionId: "S1", channel: "C0CHAN", threadTs: "1.1", note: "n", lastTs: "2.1", claimKey: "handover:S1@2.1" });
    expect(handoverQueueFor("run-q")).toBe(q);
    expect(q.count()).toBe(1);
    expect(q.list()[0]!.note).toBe("n");
    expect(handoverQueueFor("run-other").count()).toBe(0);
    dropHandoverQueue("run-q");
    expect(handoverQueueFor("run-q").count()).toBe(0);
  });
});
