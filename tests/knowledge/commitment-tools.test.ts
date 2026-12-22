/**
 * commitment_close and commitment_list: closing in the original's memory, the
 * access rule, the collision guard, the list's place filter, and the one
 * cross-memory supersede memory_save allows.
 */
import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { db } from "../../src/db/schema";
import * as Commitments from "../../src/db/commitments";
import { flushAudits } from "../../src/audit/emit";
import { commitmentHandlers, CLOSE_REASON_MAX, COMMITMENT_ACCESS_REFUSAL, COMMITMENT_LOCKED_REFUSAL } from "../../src/knowledge/commitment-tools";
import { brainHandlers, createKbMcp, SUPERSEDE_REFUSAL, type BrainToolDeps } from "../../src/knowledge/mcp-tools";
import { resetStandingGrants, type GateInput } from "../../src/knowledge/gated-dispatch";
import { composePage, parseFrontmatter } from "../../src/knowledge/memory-pages";
import { SUPERSEDED_TAG } from "../../src/knowledge/memory-trail";
import { PUBLIC_SOURCE, SHARED_SOURCE, agentSourceId, userSourceId, type BrainScope } from "../../src/knowledge/scope";
import { indexCommitment, indexWritten } from "../../src/proactive/commitment-index";
import { placeSourceId } from "../../src/memory/place";
import { fakeBrain } from "../memory/fake-brain";

const AGENT = "AGENT1";
const PERSONA = agentSourceId(AGENT);
const PLACE = placeSourceId(AGENT, "b1");
const HERE = "C0HERE";
const THREAD = `${HERE}:100.000100`;
const NOW = new Date("2026-10-26T10:00:00Z");

beforeAll(() => {
  process.env.SLAUDE_AGENT_ID ??= AGENT;
});
beforeEach(async () => {
  resetStandingGrants();
  await db.run("DELETE FROM commitments");
});

type Brain = ReturnType<typeof fakeBrain>;
const at = (source: string): BrainScope => ({ clientId: "x", sourceId: source, allowedSources: [source] });
async function put(fb: Brain, source: string, slug: string, fields: Record<string, string>, o: { body?: string; supersedes?: string } = {}) {
  const c = composePage({ slug, content: o.body ?? "Send the report.", type: "commitment", fields: { beneficiary: "U0BOB", status: "open", ...fields }, ...(o.supersedes ? { supersedes: o.supersedes } : {}) }, NOW);
  if ("error" in c) throw new Error(c.error);
  await fb.call("put_page", { slug, content: c.content }, at(source));
}
/** A page as older turns wrote them: no thread, no due, no promiser. */
const putBare = (fb: Brain, source: string, slug: string) =>
  fb.call(
    "put_page",
    { slug, content: '---\ntype: commitment\nas_of: 2026-10-01\ncheck: "the dashboard"\nsource: "conversations/00000000-0000-0000-0000-000000000000"\nstatus: open\nbeneficiary: "U0BOB"\non_no_change: silent\n---\nReport the numbers.' },
    at(source),
  );

const scopeOf = (o: Partial<BrainScope> = {}): BrainScope => ({ clientId: AGENT, sourceId: PLACE, allowedSources: [PLACE, PERSONA, "agent", SHARED_SOURCE, PUBLIC_SOURCE, "kb-wiki"], placeAgent: AGENT, ...o });

function deps(fb: Brain, gate: Partial<GateInput> = {}, scope: BrainScope = scopeOf(), over: Partial<BrainToolDeps> = {}): BrainToolDeps {
  const userId = gate.userId === undefined ? "U0ALICE" : gate.userId;
  const g: GateInput = {
    userId, teamId: "T0TEAM", interactive: userId !== null, origin: "slack",
    turnSenders: userId ? [{ userId, teamId: "T0TEAM", origin: "slack" }] : [],
    lockedUser: null, channelTrust: "trusted", isManager: false, agentId: AGENT, threadKey: THREAD, place: { kind: "place", source: PLACE, boundaryId: "b1", boundaryKind: "channel" }, placesOn: true,
    ...gate,
  };
  return {
    scope: () => scope,
    gate: () => g,
    managers: () => [],
    requestApproval: async () => {
      throw new Error("no card expected");
    },
    call: fb.call,
    onWritten: (pages, s) =>
      indexWritten(pages, { agentId: AGENT, personaId: "default", teamId: "T0TEAM", runAs: null, allowedThreads: [g.threadKey!], writtenAt: NOW, readableSources: s.allowedSources }),
    ...over,
  };
}

const text = (r: { content: { text: string }[] }) => r.content[0]!.text;
const close = (d: BrainToolDeps, slug: string, status: "done" | "dropped" = "dropped", reason = "asked to drop it") =>
  commitmentHandlers.commitment_close({ slug, status, reason }, d);
const list = async (d: BrainToolDeps): Promise<Array<Record<string, string>>> => {
  const out = text(await commitmentHandlers.commitment_list({}, d));
  return out.startsWith("No open") ? [] : JSON.parse(out).commitments;
};

describe("commitment_close", () => {
  test("a bare persona page (no thread, no due, no index row) is closed in the persona memory, once", async () => {
    const fb = fakeBrain();
    await putBare(fb, PERSONA, "commitments/numbers");
    const d = deps(fb, { userId: "U0BOB" });
    expect((await list(d)).map((c) => [c.slug, c.source])).toEqual([["commitments/numbers", PERSONA]]);

    const r = await close(d, "numbers");
    expect(r.isError).toBeUndefined();
    expect(JSON.parse(text(r))).toEqual({ closed: "commitments/numbers", source: PERSONA, status: "dropped", page: "commitments/numbers-dropped" });
    const page = parseFrontmatter(fb.contentOf(PERSONA, "commitments/numbers-dropped")!);
    expect(page.meta).toMatchObject({ type: "commitment", status: "dropped", supersedes: "commitments/numbers", beneficiary: "U0BOB" });
    expect(page.meta.thread).toBeUndefined();
    expect(page.body).toBe("asked to drop it");
    expect(fb.tagsOf(PERSONA, "commitments/numbers")).toEqual([SUPERSEDED_TAG]);
    expect(fb.contentOf(PLACE, "commitments/numbers-dropped")).toBeUndefined();
    expect(await list(d)).toEqual([]);

    const again = await close(d, "commitments/numbers");
    expect(again.isError).toBeUndefined();
    expect(text(again)).toContain("already closed");
    expect(fb.contentOf(PERSONA, "commitments/numbers-dropped-2")).toBeUndefined();
  });

  test("closes the index row, takes a free slug, trims the reason and audits", async () => {
    await db.run("DELETE FROM audit_events");
    const fb = fakeBrain();
    await put(fb, PERSONA, "commitments/deploy", { thread: THREAD, due: "after the deploy" });
    await put(fb, PERSONA, "commitments/deploy-done", { status: "done" });
    await indexCommitment({ agentId: AGENT, source: PERSONA, slug: "commitments/deploy", content: fb.contentOf(PERSONA, "commitments/deploy")!, personaId: "default", teamId: "T0TEAM", runAs: null, allowedThreads: [THREAD], writtenAt: NOW });
    const d = deps(fb, {}, scopeOf(), { auditCtx: () => ({ persona: "default", sessionId: null }) });
    expect((await list(d))[0]).toMatchObject({ due: "after the deploy", thread: THREAD, next_check: expect.any(String) });

    const r = await close(d, "deploy", "done", `it is\n\nout ${"x".repeat(600)}`);
    expect(JSON.parse(text(r)).page).toBe("commitments/deploy-done-2");
    const body = parseFrontmatter(fb.contentOf(PERSONA, "commitments/deploy-done-2")!).body;
    expect(body.startsWith("it is out xxx")).toBe(true);
    expect(body.length).toBe(CLOSE_REASON_MAX);
    expect((await Commitments.get({ agentId: AGENT, source: PERSONA, slug: "commitments/deploy" }))?.status).toBe("done");
    await flushAudits();
    const events = await db.query<{ action: string; target_id: string; actor_id: string }>("SELECT action, target_id, actor_id FROM audit_events");
    expect(events).toEqual([{ action: "commitment.closed", target_id: `${PERSONA}/commitments/deploy`, actor_id: "U0ALICE" }]);
  });

  test("access: beneficiary, manager, approver, own place and thread channel; nobody else", async () => {
    const elsewhere = { thread: "C0AWAY:1.1" };
    const fresh = async (source: string, fields: Record<string, string>) => {
      const fb = fakeBrain();
      await put(fb, source, "commitments/a", fields);
      return fb;
    };
    let fb = await fresh(PERSONA, elsewhere);
    expect(text(await close(deps(fb), "a"))).toBe(COMMITMENT_ACCESS_REFUSAL);
    expect(fb.tagsOf(PERSONA, "commitments/a")).toEqual([]);
    for (const d of [
      deps(fb, { userId: "U0BOB" }),
      deps(await fresh(PERSONA, { beneficiary: "<@U0BOB>" }), { userId: "U0BOB" }),
      deps(await fresh(PERSONA, elsewhere), { isManager: true }),
      deps(await fresh(PERSONA, elsewhere), {}, scopeOf(), { privileged: async (u, c) => u === "U0ALICE" && c === "C0AWAY" }),
      deps(await fresh(PLACE, {})),
      deps(await fresh(PERSONA, { thread: `${HERE}:9.9` })),
    ]) {
      expect((await close(d, "a")).isError).toBeUndefined();
    }
  });

  test("an unattended turn closes only its own channel's commitments", async () => {
    const fb = fakeBrain();
    await put(fb, PERSONA, "commitments/away", { thread: "C0AWAY:1.1" });
    await put(fb, PERSONA, "commitments/bare", {});
    await put(fb, PERSONA, "commitments/mine", { thread: THREAD });
    const wake = deps(fb, { userId: null, isManager: true });
    expect(text(await close(wake, "away"))).toBe(COMMITMENT_ACCESS_REFUSAL);
    expect(text(await close(wake, "bare"))).toBe(COMMITMENT_ACCESS_REFUSAL);
    expect((await close(wake, "mine", "done")).isError).toBeUndefined();
  });

  test("the current place's commitment goes first, and another thread's same slug is left open", async () => {
    const fb = fakeBrain();
    await put(fb, PERSONA, "commitments/report", { thread: "C0AWAY:1.1" });
    await put(fb, PLACE, "commitments/report", { thread: THREAD });
    const d = deps(fb, { isManager: true, placesOn: false });
    expect(JSON.parse(text(await close(d, "report"))).source).toBe(PLACE);
    expect((await list(d)).map((c) => c.source)).toEqual([PERSONA]);
    expect(fb.tagsOf(PERSONA, "commitments/report")).toEqual([]);
  });

  test("refusals: unknown slug, empty reason, shared memory, a /1on1, a credential", async () => {
    const fb = fakeBrain();
    await put(fb, SHARED_SOURCE, "commitments/team", { thread: THREAD });
    await put(fb, PERSONA, "commitments/a", { thread: THREAD });
    expect(text(await close(deps(fb), "nope"))).toContain("no commitment");
    expect(text(await close(deps(fb), "a", "done", "  \n "))).toContain("needs a reason");
    expect(text(await close(deps(fb), "team"))).toContain("shared memory");
    const own = userSourceId("U0ALICE");
    const locked = deps(fb, { lockedUser: "U0ALICE" }, { clientId: "U0ALICE", sourceId: own, allowedSources: [own, PERSONA] });
    expect(text(await close(locked, "a"))).toBe(COMMITMENT_LOCKED_REFUSAL);
    const secret = await close(deps(fb), "a", "done", `token xoxb-${"1".repeat(12)}-${"a".repeat(24)}`);
    expect(secret.isError).toBe(true);
    expect(fb.tagsOf(PERSONA, "commitments/a")).toEqual([]);
  });

  test("a failed tag says to retry, and the retry finishes", async () => {
    const fb = fakeBrain();
    await putBare(fb, PERSONA, "commitments/a");
    let fail = true;
    const d = deps(fb, { userId: "U0BOB" }, scopeOf(), {
      call: async (n, p, s) => {
        if (n === "add_tag" && fail) throw new Error("boom");
        return fb.call(n, p, s);
      },
    });
    expect(text(await close(d, "a"))).toContain("Retry");
    fail = false;
    expect((await close(d, "a")).isError).toBeUndefined();
    expect(fb.tagsOf(PERSONA, "commitments/a")).toEqual([SUPERSEDED_TAG]);
  });

  test("a brain failure is an error, not a claim", async () => {
    const d = deps(fakeBrain(), {}, scopeOf(), {
      call: async () => {
        throw new Error("down");
      },
    });
    expect(text(await close(d, "a"))).toContain("brain commitment_close failed");
    expect((await commitmentHandlers.commitment_list({}, d)).isError).toBe(true);
  });
});

describe("a place's own report and an unrelated one in persona memory", () => {
  test("closing the place's leaves the persona's open, listed and indexed", async () => {
    const fb = fakeBrain();
    await putBare(fb, PERSONA, "commitments/report");
    await put(fb, PLACE, "commitments/report", {});
    await indexCommitment({ agentId: AGENT, source: PERSONA, slug: "commitments/report", content: "---\ntype: commitment\nstatus: open\nbeneficiary: U0BOB\nthread: C0AWAY:1.1\ndue: later\n---\nx", personaId: "default", teamId: "T0TEAM", runAs: null, allowedThreads: ["C0AWAY:1.1"], writtenAt: NOW });
    const d = deps(fb, { userId: "U0BOB" });
    expect(JSON.parse(text(await close(d, "report"))).source).toBe(PLACE);
    expect((await list(d)).map((c) => c.source)).toEqual([PERSONA]);
    expect((await Commitments.get({ agentId: AGENT, source: PERSONA, slug: "commitments/report" }))?.status).toBe("open");
  });

  test("the same when the place's is closed by memory_save, and re-indexing keeps it open", async () => {
    const fb = fakeBrain();
    await putBare(fb, PERSONA, "commitments/report");
    await put(fb, PLACE, "commitments/report", {});
    const d = deps(fb, { userId: "U0BOB" });
    const r = await brainHandlers.kb_memoize({ pages: [{ slug: "commitments/report-done", content: "Sent.", summary: "done", type: "commitment", fields: { status: "done", beneficiary: "U0BOB" }, supersedes: "commitments/report" }] }, d);
    expect(r.isError).toBeUndefined();
    expect((await list(d)).map((c) => c.source)).toEqual([PERSONA]);
  });
});

describe("commitment_list", () => {
  test("another channel's commitments stay hidden", async () => {
    const fb = fakeBrain();
    await put(fb, PERSONA, "commitments/away", { thread: "C0AWAY:1.1", beneficiary: "U0ALICE" });
    await put(fb, PERSONA, "commitments/others", {});
    await put(fb, PERSONA, "commitments/bare-mine", { beneficiary: "U0ALICE" });
    await put(fb, PERSONA, "commitments/closed", { status: "done", beneficiary: "U0ALICE" });
    await put(fb, PLACE, "commitments/here", {});
    await put(fb, "kb-wiki", "commitments/wiki", { beneficiary: "U0ALICE" });
    await put(fb, placeSourceId(AGENT, "other"), "commitments/unreadable", { beneficiary: "U0ALICE" });
    const slugs = async (d: BrainToolDeps) => (await list(d)).map((c) => c.slug).sort();
    expect(await slugs(deps(fb))).toEqual(["commitments/bare-mine", "commitments/here"]);
    // A manager sees what they may close, still without another channel's thread.
    expect(await slugs(deps(fb, { isManager: true }))).toEqual(["commitments/bare-mine", "commitments/here", "commitments/others"]);
    // A wake sees its own place only.
    expect(await slugs(deps(fb, { userId: null }))).toEqual(["commitments/here"]);
  });

  test("a long list is cut and says so", async () => {
    const fb = fakeBrain();
    for (let i = 0; i < 52; i++) await put(fb, PLACE, `commitments/c${i}`, {});
    const out = JSON.parse(text(await commitmentHandlers.commitment_list({}, deps(fb))));
    expect(out.commitments).toHaveLength(50);
    expect(out.more).toBe(2);
  });

  test("both tools are mounted on the memory server", () => {
    const server = createKbMcp(deps(fakeBrain()));
    const names = Object.keys((server.instance as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);
    expect(names).toContain("commitment_close");
    expect(names).toContain("commitment_list");
  });
});

describe("memory_save superseding a commitment of another memory", () => {
  const save = (d: BrainToolDeps, o: { status?: string; type?: string; supersedes?: string } = {}) =>
    brainHandlers.kb_memoize(
      {
        pages: [
          {
            slug: "commitments/a-dropped",
            content: "Dropped.",
            summary: "drop",
            type: o.type ?? "commitment",
            ...(o.type ? {} : { fields: { status: o.status ?? "dropped", beneficiary: "U0BOB" } }),
            supersedes: o.supersedes ?? "commitments/a",
          },
        ],
      },
      d,
    );

  test("a done or dropped page may, and the original is left untagged but retired", async () => {
    const fb = fakeBrain();
    await putBare(fb, PERSONA, "commitments/a");
    const d = deps(fb, { userId: "U0BOB" });
    expect((await save(d)).isError).toBeUndefined();
    expect(fb.contentOf(PLACE, "commitments/a-dropped")).toBeDefined();
    expect(fb.tagsOf(PERSONA, "commitments/a")).toEqual([]);
    expect(await list(d)).toEqual([]);
  });

  test("anything else keeps the refusal", async () => {
    const fb = fakeBrain();
    await putBare(fb, PERSONA, "commitments/a");
    const bob = deps(fb, { userId: "U0BOB" });
    expect(text(await save(bob, { status: "open" }))).toBe(SUPERSEDE_REFUSAL);
    expect(text(await save(bob, { type: "correction" }))).toBe(SUPERSEDE_REFUSAL);
    expect(text(await save(bob, { supersedes: "commitments/none" }))).toBe(SUPERSEDE_REFUSAL);
    // Not someone the close rule admits.
    expect(text(await save(deps(fb)))).toBe(SUPERSEDE_REFUSAL);
    expect(text(await save(deps(fb, { userId: "U0BOB", lockedUser: "U0BOB" }, scopeOf({ sourceId: userSourceId("U0BOB") }))))).toBe(SUPERSEDE_REFUSAL);
    expect(fb.contentOf(PLACE, "commitments/a-dropped")).toBeUndefined();
  });
});
