import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { readLayout } from "../../src/gitops/layout";
import { resolveStage } from "../../src/gitops/resolve";
import { applyStagePatch, normalizeBoundary } from "../../src/gitops/stage-patch";
import { cleanupFixtureCopies, copyFixture } from "../helpers/agents-repo";

afterEach(cleanupFixtureCopies);

const SOUL = "# Persona\n\n## Identity\n- Name: Ana\n";
const U1 = "slack:user:U0EXAMPL1";
const U2 = "slack:user:U0EXAMPL2";
const U3 = "slack:user:U0EXAMPL3";
const C1 = "slack:channel:C0EXAMPL1";
const C2 = "slack:channel:C0EXAMPL2";

function base(): Record<string, unknown> {
  return {
    name: "ana",
    description: "Answers support questions",
    soul: SOUL,
    access: {
      manager: U1,
      backupManager: U2,
      approvalTimeoutSeconds: 60,
      approvers: [{ user: U1 }, { user: U2 }],
      dm: [U1, U2],
      blocked: [U3],
      redact: ["a", "b"],
      channels: { public: [C1, C2], trusted: [C1] },
    },
    channels: { [C1]: { session: "channel" }, [C2]: { session: "thread" } },
    mcp: { mcpServers: { a: { type: "http", url: "https://a.example/mcp", headers: { X: "1" } }, b: { type: "http", url: "https://b.example/mcp" } }, privateServices: ["x", "y"] },
    mandate: { global: "Help.", scoped: [{ boundary: C1, mode: "extend", text: "One." }, { boundary: "dm", text: "Two." }] },
    model: "base/model",
  };
}

const apply = (patch: unknown, b: Record<string, unknown> = base()) => applyStagePatch(b, patch, { persona: "ana", stage: "prod", file: "prod.yaml" });
const acc = (r: Record<string, unknown>) => r.access as Record<string, any>;

describe("applyStagePatch merge table", () => {
  test("an empty patch (null, {}) returns the base unchanged", () => {
    expect(apply(null)).toEqual(base());
    expect(apply({})).toEqual(base());
    expect(Object.keys(apply({}))).toEqual(Object.keys(base()));
  });

  test("the base is never mutated", () => {
    const b = base();
    apply({ model: "x", access: { dm: [U3] }, channels: { [C1]: null } }, b);
    expect(b).toEqual(base());
  });

  test("model replaces; null removes; added model is appended", () => {
    expect(apply({ model: "p/m" }).model).toBe("p/m");
    expect("model" in apply({ model: null })).toBe(false);
    const b = base();
    delete b.model;
    expect(Object.keys(apply({ model: "p/m" }, b)).at(-1)).toBe("model");
  });

  test("added keys are appended in the order model, mcp, mandate, access, channels", () => {
    const b = { name: "ana", description: "d", soul: SOUL };
    const r = apply(
      { channels: { [C1]: { session: "channel" } }, access: { manager: U1 }, mandate: { scoped: [{ boundary: "dm", text: "t" }] }, mcp: { privateServices: ["x"] }, model: "p/m" },
      b,
    );
    expect(Object.keys(r)).toEqual(["name", "description", "soul", "model", "mcp", "mandate", "access", "channels"]);
  });

  test("an mcp server entry replaces the whole entry, never merges headers", () => {
    const r = apply({ mcp: { mcpServers: { a: { type: "http", url: "https://a2.example/mcp" } } } });
    const m = r.mcp as any;
    expect(m.mcpServers.a).toEqual({ type: "http", url: "https://a2.example/mcp" });
    expect(m.mcpServers.b).toEqual({ type: "http", url: "https://b.example/mcp" });
    expect(m.privateServices).toEqual(["x", "y"]);
  });

  test("an mcp server can be added, and null removes one", () => {
    const m = apply({ mcp: { mcpServers: { c: { type: "http", url: "https://c.example/mcp" }, b: null } } }).mcp as any;
    expect(Object.keys(m.mcpServers)).toEqual(["a", "c"]);
  });

  test("mcp.privateServices is replaced whole", () => {
    expect((apply({ mcp: { privateServices: ["z"] } }).mcp as any).privateServices).toEqual(["z"]);
  });

  test("mcp with no base mcp is created", () => {
    const b = base();
    delete b.mcp;
    expect((apply({ mcp: { mcpServers: { c: { type: "http", url: "https://c.example/mcp" } } } }, b).mcp as any).mcpServers.c.url).toBe("https://c.example/mcp");
  });

  test("channels: the patch entry replaces the whole entry; null removes; new is appended", () => {
    const r = apply({ channels: { [C1]: { proactive: true }, [C2]: null, "slack:channel:C0EXAMPL3": { session: "channel" } } }).channels as any;
    expect(r).toEqual({ [C1]: { proactive: true }, "slack:channel:C0EXAMPL3": { session: "channel" } });
  });

  test("channels: a bare id and slack:channel:<id> are the same channel", () => {
    const r = apply({ channels: { C0EXAMPL1: { proactive: true } } }).channels as any;
    expect(Object.keys(r)).toEqual(["C0EXAMPL1", C2]);
    expect(r.C0EXAMPL1).toEqual({ proactive: true });
    const b = base();
    b.channels = { C0EXAMPL1: { session: "channel" } };
    expect(apply({ channels: { [C1]: { proactive: true } } }, b).channels).toEqual({ [C1]: { proactive: true } });
  });

  test("channels with no base channels are created", () => {
    const b = base();
    delete b.channels;
    expect(apply({ channels: { [C1]: { session: "channel" } } }, b).channels).toEqual({ [C1]: { session: "channel" } });
  });

  test("access scalars replace; null removes backupManager and approvalTimeoutSeconds", () => {
    const r = apply({ access: { manager: U3, backupManager: U1, approvalTimeoutSeconds: 5 } });
    expect(acc(r).manager).toBe(U3);
    expect(acc(r).backupManager).toBe(U1);
    expect(acc(r).approvalTimeoutSeconds).toBe(5);
    const r2 = apply({ access: { backupManager: null, approvalTimeoutSeconds: null } });
    expect("backupManager" in acc(r2)).toBe(false);
    expect("approvalTimeoutSeconds" in acc(r2)).toBe(false);
    expect(acc(r2).manager).toBe(U1);
  });

  test("access lists are replaced whole, never merged", () => {
    const r = apply({
      access: { approvers: [{ user: U3 }], dm: [U3], blocked: [U1], redact: ["c"], channels: { public: [C2] } },
    });
    expect(acc(r).approvers).toEqual([{ user: U3 }]);
    expect(acc(r).dm).toEqual([U3]);
    expect(acc(r).blocked).toEqual([U1]);
    expect(acc(r).redact).toEqual(["c"]);
    expect(acc(r).channels).toEqual({ public: [C2], trusted: [C1] });
    expect(apply({ access: { channels: { trusted: [] } } }).access).toMatchObject({ channels: { public: [C1, C2], trusted: [] } });
  });

  test("an access list can be removed with null", () => {
    expect("dm" in acc(apply({ access: { dm: null } }))).toBe(false);
  });

  test("access.channels with no base is created", () => {
    const b = base();
    delete acc(b).channels;
    expect(acc(apply({ access: { channels: { public: [C1] } } }, b)).channels).toEqual({ public: [C1] });
  });

  test("an access block with no base access is created", () => {
    const b = base();
    delete b.access;
    expect(acc(apply({ access: { dm: [U1] } }, b))).toEqual({ dm: [U1] });
  });

  test("mandate.scoped upserts by boundary in place, appends new ones in patch order", () => {
    const r = apply({
      mandate: { scoped: [{ boundary: "dm", text: "New two." }, { boundary: C2, text: "Three." }, { boundary: "trust:public", text: "Four." }] },
    });
    const m = r.mandate as any;
    expect(m.global).toBe("Help.");
    expect(m.scoped).toEqual([
      { boundary: C1, mode: "extend", text: "One." },
      { boundary: "dm", text: "New two." },
      { boundary: C2, text: "Three." },
      { boundary: "trust:public", text: "Four." },
    ]);
  });

  test("mandate.scoped matches a bare channel id and the older channel:<id> form", () => {
    const m = apply({ mandate: { scoped: [{ boundary: "C0EXAMPL1", text: "Bare." }, { boundary: "channel:C0EXAMPL1", text: "Old." }] } }).mandate as any;
    expect(m.scoped).toEqual([{ boundary: "channel:C0EXAMPL1", text: "Old." }, { boundary: "dm", text: "Two." }]);
  });

  test("mandate.scoped with no base is created; an entry with no usable boundary is appended for the schema to refuse", () => {
    const b = base();
    delete b.mandate;
    expect((apply({ mandate: { scoped: [{ boundary: "dm", text: "t" }, { text: "no boundary" }] } }, b).mandate as any).scoped).toEqual([{ boundary: "dm", text: "t" }, { text: "no boundary" }]);
  });

  test("mandate.scoped that is not a list is set as written, for the schema to refuse", () => {
    expect((apply({ mandate: { scoped: "x" } }).mandate as any).scoped).toBe("x");
  });

  test("normalizeBoundary", () => {
    expect(normalizeBoundary(" C0EXAMPL1 ")).toBe(C1);
    expect(normalizeBoundary("channel:C0EXAMPL1")).toBe(C1);
    expect(normalizeBoundary(C1)).toBe(C1);
    expect(normalizeBoundary("dm")).toBe("dm");
  });
});

describe("applyStagePatch errors", () => {
  test.each([["name"], ["soul"], ["description"], ["skills"], ["box"], ["environment"], ["proactive"], ["guardrails"], ["memory"], ["soulInclude"], ["bogus"]])("top-level key %s is refused", (k) => {
    expect(() => apply({ [k]: "x" })).toThrow(
      `persona 'ana': stages/prod.yaml key '${k}' is not a stage key; a stage patch may set only channels, access, mcp, model, mandate.scoped`,
    );
  });

  test("mandate.global is refused with its own text", () => {
    expect(() => apply({ mandate: { global: "x" } })).toThrow("persona 'ana': stages/prod.yaml mandate.global is not a stage key; a stage patch may set only mandate.scoped");
  });

  test("another mandate key, an access key, and an mcp key name the dotted key", () => {
    expect(() => apply({ mandate: { other: 1 } })).toThrow("stages/prod.yaml key 'mandate.other' is not a stage key");
    expect(() => apply({ access: { provider: {} } })).toThrow("stages/prod.yaml key 'access.provider' is not a stage key");
    expect(() => apply({ access: { runsOn: "x" } })).toThrow("stages/prod.yaml key 'access.runsOn' is not a stage key");
    expect(() => apply({ access: { channels: { other: [] } } })).toThrow("stages/prod.yaml key 'access.channels.other' is not a stage key");
    expect(() => apply({ mcp: { other: 1 } })).toThrow("stages/prod.yaml key 'mcp.other' is not a stage key");
  });

  test("access.manager cannot be removed", () => {
    expect(() => apply({ access: { manager: null } })).toThrow("persona 'ana': stages/prod.yaml access.manager cannot be removed by a stage patch");
  });

  test("mandate.scoped cannot be removed", () => {
    expect(() => apply({ mandate: { scoped: null } })).toThrow("persona 'ana': stages/prod.yaml mandate.scoped cannot be removed by a stage patch");
  });

  test("a patch that is not a mapping is refused", () => {
    for (const p of [[1], "x", 3, true]) expect(() => apply(p)).toThrow("persona 'ana': stages/prod.yaml must be a mapping");
  });

  test("a block that is not a mapping is refused", () => {
    for (const k of ["channels", "access", "mcp", "mandate"]) expect(() => apply({ [k]: ["x"] })).toThrow(`persona 'ana': stages/prod.yaml ${k} must be a mapping`);
    expect(() => apply({ access: { channels: ["x"] } })).toThrow("stages/prod.yaml access.channels must be a mapping");
    expect(() => apply({ mcp: { mcpServers: ["x"] } })).toThrow("stages/prod.yaml mcp.mcpServers must be a mapping");
  });
});

describe("resolveStage with stage patches", () => {
  /** The fixture with ana's soulInclude (P7) taken out. */
  function repo(): string {
    const dir = copyFixture("agents-repo");
    const f = join(dir, "personas", "ana", "agent.yaml");
    writeFileSync(f, readFileSync(f, "utf8").replace("soulInclude: [conduct]\n", ""));
    return dir;
  }
  const ana = (dir: string, stage: string) => resolveStage(dir, readLayout(dir), stage).personas.find((p) => p.name === "ana")!;

  test("the stage's patch is applied and emitted with the generated header and modeline", () => {
    const dir = repo();
    const text = ana(dir, "prod").agentYaml;
    const lines = text.split("\n");
    expect(lines[0]).toBe("# Generated by slaude bundle from personas/ana/agent.yaml (stage prod). Do not edit.");
    expect(lines[1]).toBe("# yaml-language-server: $schema=https://barockok.github.io/slaude/schemas/agent.schema.json");
    const doc = parse(text);
    expect(doc.model).toBe("provider/model-name");
    expect(doc.channels).toEqual({ "slack:channel:C0EXAMPLE": { session: "channel", proactive: true } });
    expect(doc.access).toEqual({ manager: "slack:user:U0EXAMPLE" });
    expect(Object.keys(doc).slice(0, 3)).toEqual(["name", "description", "soul"]);
  });

  test("a stage with no patch file keeps the authored text unchanged", () => {
    const dir = repo();
    expect(ana(dir, "uat").agentYaml).toBe(readFileSync(join(dir, "personas", "ana", "agent.yaml"), "utf8"));
  });

  test("an empty patch file leaves the document the same", () => {
    const dir = repo();
    writeFileSync(join(dir, "personas", "ana", "stages", "prod.yaml"), "");
    const doc = parse(ana(dir, "prod").agentYaml);
    expect(doc).toEqual(parse(readFileSync(join(dir, "personas", "ana", "agent.yaml"), "utf8")));
  });

  test("a patch for a stage that does not exist is refused, whichever stage is resolved", () => {
    const dir = repo();
    writeFileSync(join(dir, "personas", "ana", "stages", "qa.yaml"), "model: x/y\n");
    expect(() => resolveStage(dir, readLayout(dir), "uat")).toThrow("persona 'ana': stages/qa.yaml names no stage of slaude.yaml (stages: uat, prod)");
    rmSync(join(dir, "personas", "ana", "stages", "qa.yaml"));
    writeFileSync(join(dir, "personas", "ana", "stages", "notes.txt"), "x");
    expect(() => resolveStage(dir, readLayout(dir), "uat")).toThrow("stages/notes.txt names no stage of slaude.yaml");
  });

  test("dot files and subfolders named like files are not stage files", () => {
    const dir = repo();
    writeFileSync(join(dir, "personas", "ana", "stages", ".keep"), "");
    expect(() => ana(dir, "prod")).not.toThrow();
  });

  test("a patch file that is not YAML is refused", () => {
    const dir = repo();
    writeFileSync(join(dir, "personas", "ana", "stages", "prod.yaml"), "a: [unclosed\n");
    expect(() => ana(dir, "prod")).toThrow(/persona 'ana': stages\/prod\.yaml is not valid YAML/);
  });

  test("a patch with a refused key names the key and the file", () => {
    const dir = repo();
    writeFileSync(join(dir, "personas", "ana", "stages", "prod.yaml"), "soul: x\n");
    expect(() => ana(dir, "prod")).toThrow("persona 'ana': stages/prod.yaml key 'soul' is not a stage key");
  });

  test("the merged result is validated: a failure carries the persona and stage", () => {
    const dir = repo();
    writeFileSync(join(dir, "personas", "ana", "stages", "prod.yaml"), "channels:\n  not-a-channel: {}\n");
    expect(() => ana(dir, "prod")).toThrow(/^persona 'ana' \(stage prod\): agent\.yaml channels/);
  });

  test("a patch on a persona whose agent.yaml is not a mapping is refused", () => {
    const dir = repo();
    writeFileSync(join(dir, "personas", "ana", "agent.yaml"), "- a\n");
    expect(() => ana(dir, "prod")).toThrow("persona 'ana': agent.yaml must be a mapping");
  });

  test("the result is a valid agent definition for every stage of the fixture", () => {
    const dir = repo();
    mkdirSync(join(dir, "personas", "default", "stages"));
    writeFileSync(join(dir, "personas", "default", "stages", "uat.yaml"), "access:\n  dm: [slack:user:U0EXAMPLE]\n");
    for (const s of ["uat", "prod"]) expect(() => resolveStage(dir, readLayout(dir), s)).not.toThrow();
  });
});
