import { afterEach, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LayoutSchema, readLayout } from "../../src/gitops/layout";
import { cleanupFixtureCopies, copyFixture } from "../helpers/agents-repo";

afterEach(cleanupFixtureCopies);

function layoutError(doc: unknown): string {
  const r = LayoutSchema.safeParse(doc);
  if (r.success) throw new Error("expected the layout to be refused");
  return r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("\n");
}

const disk = (extra: Record<string, unknown> = {}) => ({ name: "uat", mode: "disk", machine: "main", ...extra });

describe("readLayout", () => {
  test("the fixtures parse", () => {
    const layout = readLayout(copyFixture("agents-repo"));
    expect(layout.stages.map((s) => s.name)).toEqual(["uat", "prod"]);
    expect(layout.stages[1]!.promotesFrom).toBe("uat");
    const sync = readLayout(copyFixture("agents-repo-sync"));
    expect(sync.stages[0]).toMatchObject({ mode: "sync", boxes: true, minBoxTier: "gvisor" });
  });

  test("a missing file says to run slaude init", () => {
    const dir = copyFixture("agents-repo");
    rmSync(join(dir, "slaude.yaml"));
    expect(() => readLayout(dir)).toThrow(`no slaude.yaml in ${dir}; run slaude init`);
  });

  test("an unreadable yaml names the file", () => {
    const dir = copyFixture("agents-repo");
    writeFileSync(join(dir, "slaude.yaml"), "stages: [unclosed\n");
    expect(() => readLayout(dir)).toThrow(/slaude\.yaml is not valid YAML/);
  });

  test("a schema failure names the file and the key", () => {
    const dir = copyFixture("agents-repo");
    writeFileSync(join(dir, "slaude.yaml"), "version: 1\nstages:\n  - { name: uat, mode: disk, machine: main, colour: red }\n");
    expect(() => readLayout(dir)).toThrow(/slaude\.yaml: stages\.0.*colour/s);
  });
});

describe("LayoutSchema", () => {
  test("a top-level unknown key fails", () => {
    expect(layoutError({ version: 1, stages: [disk()], extra: 1 })).toContain("extra");
  });

  test("the version must be 1 and there must be a stage", () => {
    expect(layoutError({ version: 2, stages: [disk()] })).toContain("version");
    expect(layoutError({ version: 1, stages: [] })).toContain("stages");
  });

  test("an unknown stage key fails", () => {
    expect(layoutError({ version: 1, stages: [disk({ colour: "red" })] })).toContain("colour");
  });

  test("a stage name must match the pattern", () => {
    expect(layoutError({ version: 1, stages: [disk({ name: "Prod" })] })).toContain("stages.0.name");
    expect(layoutError({ version: 1, stages: [disk({ name: "a".repeat(32) })] })).toContain("stages.0.name");
  });

  test("a duplicate stage names the stage", () => {
    expect(layoutError({ version: 1, stages: [disk(), disk()] })).toContain("stages.1.name: duplicate stage 'uat'");
  });

  test("a disk stage needs a machine, and the machine is a directory name", () => {
    expect(layoutError({ version: 1, stages: [{ name: "uat", mode: "disk" }] })).toContain("stages.0.machine: a disk stage needs a machine");
    expect(layoutError({ version: 1, stages: [disk({ machine: "../x" })] })).toContain("stages.0.machine");
  });

  test("machine on a sync stage fails with the key", () => {
    expect(layoutError({ version: 1, stages: [{ name: "prod", mode: "sync", machine: "main" }] })).toContain("stages.0.machine: only a disk stage has a machine");
  });

  test("defaultPersona is for disk stages only and is a persona name", () => {
    expect(layoutError({ version: 1, stages: [{ name: "prod", mode: "sync", defaultPersona: "ana" }] })).toContain("stages.0.defaultPersona: only a disk stage has a defaultPersona");
    expect(layoutError({ version: 1, stages: [disk({ defaultPersona: "Ana" })] })).toContain("stages.0.defaultPersona");
    expect(LayoutSchema.safeParse({ version: 1, stages: [disk({ defaultPersona: "ana" })] }).success).toBe(true);
  });

  test("boxes and minBoxTier are for sync stages, and minBoxTier needs boxes", () => {
    expect(layoutError({ version: 1, stages: [disk({ boxes: true })] })).toContain("stages.0.boxes: only a sync stage can enable boxes");
    expect(layoutError({ version: 1, stages: [disk({ minBoxTier: "bwrap" })] })).toContain("stages.0.minBoxTier");
    expect(layoutError({ version: 1, stages: [{ name: "prod", mode: "sync", minBoxTier: "bwrap" }] })).toContain("stages.0.minBoxTier: needs boxes: true");
    expect(layoutError({ version: 1, stages: [{ name: "prod", mode: "sync", boxes: false, minBoxTier: "bwrap" }] })).toContain("stages.0.minBoxTier: needs boxes: true");
    expect(layoutError({ version: 1, stages: [{ name: "prod", mode: "sync", boxes: true, minBoxTier: "kvm" }] })).toContain("stages.0.minBoxTier");
  });

  test("boxes defaults to false on a sync stage", () => {
    const r = LayoutSchema.parse({ version: 1, stages: [{ name: "prod", mode: "sync" }] });
    expect(r.stages[0]!.boxes).toBe(false);
  });

  test("promotesFrom must name another stage", () => {
    expect(layoutError({ version: 1, stages: [disk({ promotesFrom: "prod" })] })).toContain("stages.0.promotesFrom: no stage named 'prod'");
    expect(layoutError({ version: 1, stages: [disk({ promotesFrom: "uat" })] })).toContain("stages.0.promotesFrom: a stage cannot promote from itself");
  });

  test("a promotesFrom cycle names the key", () => {
    const doc = { version: 1, stages: [disk({ name: "a", promotesFrom: "b" }), disk({ name: "b", promotesFrom: "a" })] };
    expect(layoutError(doc)).toContain("promotesFrom: cycle through 'a', 'b'");
  });

  test("a chain that does not loop is accepted", () => {
    const doc = { version: 1, stages: [disk({ name: "a" }), disk({ name: "b", promotesFrom: "a" }), disk({ name: "c", promotesFrom: "b" })] };
    expect(LayoutSchema.safeParse(doc).success).toBe(true);
  });
});
