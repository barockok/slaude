/**
 * memory_get (kb_get_page) with places on: a slug that exists in both the turn's place and the persona's slice
 * answers from the place first, then falls back to the generic read. A scope without a place is untouched.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { db } from "../../src/db/schema";
import { env } from "../../src/config/env";
import { brainHandlers, type BrainToolDeps } from "../../src/knowledge/mcp-tools";
import { resetStandingGrants, turnBrainScope, type GateInput } from "../../src/knowledge/gated-dispatch";
import { agentSourceId, type BrainScope } from "../../src/knowledge/scope";
import { placeSourceId, type PlaceRef } from "../../src/memory/place";
import { __resetPlaceBindingForTests } from "../../src/memory/place-binding";
import { fakeBrain } from "./fake-brain";

const AGENT = "AGENT1";
const A = agentSourceId(AGENT);
const CH1: PlaceRef = { kind: "place", source: placeSourceId(AGENT, "ch1"), boundaryId: "ch1", boundaryKind: "channel" };

beforeAll(() => {
  process.env.SLAUDE_AGENT_ID ??= AGENT;
});
beforeEach(async () => {
  resetStandingGrants();
  __resetPlaceBindingForTests();
  await db.run("DELETE FROM memory_scopes");
});
afterEach(() => {
  delete process.env.SLAUDE_MEMORY_BOUNDARIES;
});

function world(over: Partial<GateInput> = {}, miss: "null" | "coded" | "message" = "null") {
  const brain = fakeBrain();
  const seen: Array<{ name: string; sources: string[] }> = [];
  // Like the real engine on a federated read: the persona's slice answers before the place does.
  const call: NonNullable<BrainToolDeps["call"]> = async (name, params, scope: BrainScope) => {
    seen.push({ name, sources: scope.allowedSources });
    if (name === "get_page" && miss !== "null") {
      const r = await brain.call(name, params, scope);
      if (r === null || r === undefined) {
        // The real engine throws on a miss; a remote brain keeps only the message.
        throw Object.assign(new Error("Page not found: " + String(params.slug)), miss === "coded" ? { code: "page_not_found" } : {});
      }
      return r;
    }
    if (name !== "get_page" || scope.allowedSources.length === 1) return brain.call(name, params, scope);
    const personaFirst = [...scope.allowedSources].sort((a, b) => Number(b === A) - Number(a === A));
    return brain.call(name, params, { ...scope, allowedSources: personaFirst });
  };
  const gate = (): GateInput => ({
    userId: "U0ALICE", teamId: "T0TEAM", interactive: true, origin: "slack", lockedUser: null, channelTrust: "trusted", isManager: false,
    place: CH1, agentId: AGENT, threadKey: "C0CHAN:1.1", turnSenders: [{ userId: "U0ALICE", teamId: "T0TEAM", origin: "slack" }],
    ...(env.memory.placesOn(AGENT) ? { placesOn: true } : {}), ...over,
  });
  const deps: BrainToolDeps = { scope: async () => turnBrainScope(gate(), []), gate, managers: () => ["U0MGR"], requestApproval: async () => ({ approved: true, by: "U0MGR" }), call };
  const put = (source: string, slug: string, content: string) =>
    brain.call("put_page", { slug, content }, { clientId: AGENT, sourceId: source, allowedSources: [source] });
  const get = async (slug: string) => (await brainHandlers.kb_get_page({ slug }, deps)).content[0]!.text;
  return { put, get, seen };
}

describe("memory_get reads the turn's place first", () => {
  test("place page wins over a persona-slice page with the same slug when places are on", async () => {
    process.env.SLAUDE_MEMORY_BOUNDARIES = "on";
    const w = world();
    await w.put(A, "people/u1", "old persona page");
    await w.put(CH1.kind === "place" ? CH1.source : "", "people/u1", "new place page");
    const text = await w.get("people/u1");
    expect(text).toContain("new place page");
    expect(text).not.toContain("old persona page");
  });

  test("falls back to the persona page when the place has none", async () => {
    process.env.SLAUDE_MEMORY_BOUNDARIES = "on";
    const w = world();
    await w.put(A, "people/u2", "persona only page");
    expect(await w.get("people/u2")).toContain("persona only page");
    expect(await w.get("people/missing")).toBe("null");
  });

  test("places off: the generic read answers, the place is not tried first", async () => {
    process.env.SLAUDE_MEMORY_BOUNDARIES = "off";
    const w = world();
    await w.put(A, "people/u1", "old persona page");
    await w.put(CH1.kind === "place" ? CH1.source : "", "people/u1", "new place page");
    expect(await w.get("people/u1")).toContain("old persona page");
    expect(w.seen.filter((c) => c.name === "get_page").length).toBe(1);
  });

  test("a scope with no place, or one that cannot read it, never reads the place page", async () => {
    process.env.SLAUDE_MEMORY_BOUNDARIES = "on";
    const placeSrc = CH1.kind === "place" ? CH1.source : "";
    const locked = world({ lockedUser: "U0OTHER" });
    await locked.put(placeSrc, "people/u3", "place secret");
    expect(await locked.get("people/u3")).toBe("null");
    const noPlace = world({ place: { kind: "none" } as unknown as PlaceRef });
    await noPlace.put(placeSrc, "people/u3", "place secret");
    expect(await noPlace.get("people/u3")).toBe("null");
    for (const w of [locked, noPlace]) expect(w.seen.every((c) => !c.sources.includes(placeSrc) || c.sources.length > 1)).toBe(true);
  });

  for (const miss of ["coded", "message"] as const) {
    test(`a thrown miss in the place (${miss}) falls back to the generic read`, async () => {
      process.env.SLAUDE_MEMORY_BOUNDARIES = "on";
      const w = world({}, miss);
      await w.put(A, "people/u4", "persona only page");
      expect(await w.get("people/u4")).toContain("persona only page");
    });
  }

  test("a real failure in the place read is reported, not swallowed", async () => {
    process.env.SLAUDE_MEMORY_BOUNDARIES = "on";
    const gate = (): GateInput => ({
      userId: "U0ALICE", teamId: "T0TEAM", interactive: true, origin: "slack", lockedUser: null, channelTrust: "trusted", isManager: false,
      place: CH1, agentId: AGENT, threadKey: "C0CHAN:1.1", turnSenders: [{ userId: "U0ALICE", teamId: "T0TEAM", origin: "slack" }], placesOn: true,
    });
    const deps: BrainToolDeps = { scope: async () => turnBrainScope(gate(), []), gate, managers: () => [], requestApproval: async () => ({ approved: true, by: "x" }), call: async () => { throw new Error("connection reset"); } };
    const r = await brainHandlers.kb_get_page({ slug: "people/u5" }, deps);
    expect(r.content[0]!.text).toContain("connection reset");
  });
});
