/**
 * A done or dropped commitment page retires only within its own memory: neither
 * `<open-commitments>` nor the commitment index reaches into another one.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { db } from "../../src/db/schema";
import * as Commitments from "../../src/db/commitments";
import { buildTurnMemoryContext } from "../../src/memory/turn-context";
import { composePage } from "../../src/knowledge/memory-pages";
import { SUPERSEDED_TAG } from "../../src/knowledge/memory-trail";
import { agentSourceId, type BrainScope } from "../../src/knowledge/scope";
import { placeSourceId } from "../../src/memory/place";
import { indexCommitment, type IndexInput } from "../../src/proactive/commitment-index";
import { fakeBrain } from "./fake-brain";

const PERSONA = agentSourceId("AGENT1");
const PLACE = placeSourceId("AGENT1", "b1");
const THREAD = "C0HERE:100.000100";
const AWAY = "C0AWAY:1.000100";
const scope: BrainScope = { clientId: "AGENT1", sourceId: PLACE, allowedSources: [PLACE, PERSONA], placeAgent: "AGENT1" };

const page = (fields: Record<string, string>, supersedes?: string) => {
  const c = composePage(
    { slug: "commitments/x", content: "Send the report.", type: "commitment", fields: { beneficiary: "U0ALICE", status: "open", ...fields }, ...(supersedes ? { supersedes } : {}) },
    new Date("2026-10-01T10:00:00Z"),
  );
  if ("error" in c) throw new Error(c.error);
  return c.content;
};

describe("<open-commitments> across memories", () => {
  const shown = async (tagIn?: string) => {
    const fb = fakeBrain();
    const put = (source: string, slug: string, content: string) => fb.call("put_page", { slug, content }, { clientId: "x", sourceId: source, allowedSources: [source] });
    await put(PERSONA, "commitments/report", page({}));
    await put(PLACE, "commitments/report-dropped", page({ status: "dropped" }, "commitments/report"));
    if (tagIn) await fb.call("add_tag", { slug: "commitments/report", tag: SUPERSEDED_TAG }, { clientId: "x", sourceId: tagIn, allowedSources: [tagIn] });
    const out = await buildTurnMemoryContext({ call: fb.call, scope, agentSource: PERSONA, speaker: "U0ALICE", threadKey: THREAD, channelId: "C0HERE" });
    return out?.includes("Send the report.") ?? false;
  };

  test("a closing page of another memory retires nothing; the tag in its own memory does", async () => {
    expect(await shown()).toBe(true);
    expect(await shown(PERSONA)).toBe(false);
  });
});

describe("the commitment index across memories", () => {
  beforeEach(async () => {
    await db.run("DELETE FROM commitments");
  });
  const base: Omit<IndexInput, "content" | "source" | "slug"> = { agentId: "AGENT1", personaId: "default", teamId: "T0TEAM", runAs: null, allowedThreads: [THREAD, AWAY], writtenAt: new Date("2026-10-01T10:00:00Z") };
  const seed = (source: string, thread: string) => indexCommitment({ ...base, source, slug: "commitments/report", content: page({ thread, due: "later" }) });
  const status = async (source: string) => (await Commitments.get({ agentId: "AGENT1", source, slug: "commitments/report" }))?.status;

  test("a supersede naming another channel's thread closes only its own memory's row", async () => {
    await seed(PERSONA, AWAY);
    await seed(PLACE, THREAD);
    const content = page({ status: "dropped", thread: AWAY }, "commitments/report");
    expect(await indexCommitment({ ...base, source: PLACE, slug: "commitments/report-dropped", content })).toBe("closed");
    expect(await status(PLACE)).toBe("dropped");
    expect(await status(PERSONA)).toBe("open");
  });
});
