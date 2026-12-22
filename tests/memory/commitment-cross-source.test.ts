/**
 * A done or dropped commitment of one memory retires the open one it
 * supersedes in another: in `<open-commitments>` and in the commitment index.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { db } from "../../src/db/schema";
import * as Commitments from "../../src/db/commitments";
import { buildTurnMemoryContext } from "../../src/memory/turn-context";
import { threadsAllow } from "../../src/knowledge/commitment-pages";
import { composePage } from "../../src/knowledge/memory-pages";
import { agentSourceId, type BrainScope } from "../../src/knowledge/scope";
import { placeSourceId } from "../../src/memory/place";
import { indexCommitment, type IndexInput } from "../../src/proactive/commitment-index";
import { fakeBrain } from "./fake-brain";

const PERSONA = agentSourceId("AGENT1");
const PLACE = placeSourceId("AGENT1", "b1");
const THREAD = "C0HERE:100.000100";
const scope: BrainScope = { clientId: "AGENT1", sourceId: PLACE, allowedSources: [PLACE, PERSONA], placeAgent: "AGENT1" };

const page = (fields: Record<string, string>, supersedes?: string, on = "2026-10-01") => {
  const c = composePage(
    { slug: "commitments/x", content: "Send the report.", type: "commitment", fields: { beneficiary: "U0ALICE", status: "open", ...fields }, ...(supersedes ? { supersedes } : {}) },
    new Date(`${on}T10:00:00Z`),
  );
  if ("error" in c) throw new Error(c.error);
  return c.content;
};

async function shown(pages: Array<[string, string, string]>): Promise<boolean> {
  const fb = fakeBrain();
  for (const [source, slug, content] of pages) await fb.call("put_page", { slug, content }, { clientId: "x", sourceId: source, allowedSources: [source] });
  const out = await buildTurnMemoryContext({ call: fb.call, scope, agentSource: PERSONA, speaker: "U0ALICE", threadKey: THREAD, channelId: "C0HERE" });
  return out?.includes("Send the report.") ?? false;
}

const open = (fields: Record<string, string> = {}, on?: string): [string, string, string] => [PERSONA, "commitments/report", page(fields, undefined, on)];
const closer = (fields: Record<string, string> = {}, on?: string): [string, string, string] => [
  PLACE,
  "commitments/report-dropped",
  page({ status: "dropped", ...fields }, "commitments/report", on),
];

describe("<open-commitments> across memories", () => {
  test("a closing page of another memory retires the open one", async () => {
    expect(await shown([open()])).toBe(true);
    expect(await shown([open(), closer()])).toBe(false);
    expect(await shown([open({ thread: THREAD }), closer()])).toBe(false);
    expect(await shown([open(), closer({ thread: THREAD })])).toBe(false);
    expect(await shown([open({ thread: THREAD }), closer({ thread: THREAD })])).toBe(false);
  });

  test("not when both name different threads, or the closing page is older", async () => {
    expect(await shown([open({ thread: THREAD }), closer({ thread: "C0AWAY:1.1" })])).toBe(true);
    expect(await shown([open({}, "2026-10-05"), closer({}, "2026-10-01")])).toBe(true);
  });

  test("an open page, or one with no supersedes, retires nothing", async () => {
    expect(await shown([open(), [PLACE, "commitments/report-dropped", page({ status: "dropped" })]])).toBe(true);
    expect(await shown([open(), [PLACE, "commitments/again", page({ beneficiary: "U0BOB" }, "commitments/report")]])).toBe(true);
  });

  test("the thread guard falls back to the slug when either side names none", () => {
    expect(threadsAllow(undefined, THREAD)).toBe(true);
    expect(threadsAllow(THREAD, undefined)).toBe(true);
    expect(threadsAllow(THREAD, "C0AWAY:1.1")).toBe(false);
  });
});

describe("the commitment index across memories", () => {
  beforeEach(async () => {
    await db.run("DELETE FROM commitments");
  });
  const base: Omit<IndexInput, "content" | "source" | "slug"> = { agentId: "AGENT1", personaId: "default", teamId: "T0TEAM", runAs: null, allowedThreads: [THREAD], writtenAt: new Date("2026-10-01T10:00:00Z") };
  const seed = () => indexCommitment({ ...base, source: PERSONA, slug: "commitments/report", content: page({ thread: THREAD, due: "later" }) });
  const status = async () => (await Commitments.get({ agentId: "AGENT1", source: PERSONA, slug: "commitments/report" }))?.status;
  const write = (fields: Record<string, string>, over: Partial<IndexInput> = {}) =>
    indexCommitment({ ...base, source: PLACE, slug: "commitments/report-dropped", content: page({ status: "dropped", ...fields }, "commitments/report"), readableSources: [PLACE, PERSONA, "kb-wiki"], ...over });

  test("closes the same agent's row in a readable source", async () => {
    await seed();
    expect(await write({})).toBe("closed");
    expect(await status()).toBe("dropped");
  });

  test("not one it cannot read, another agent's, or another thread's", async () => {
    await seed();
    expect(await write({}, { readableSources: [PLACE] })).toBe("ignored");
    expect(await write({}, { agentId: "AGENT2" })).toBe("ignored");
    expect(await write({ thread: "C0AWAY:1.1" })).toBe("ignored");
    expect(await status()).toBe("open");
  });
});
