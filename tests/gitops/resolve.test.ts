import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readLayout } from "../../src/gitops/layout";
import { resolveStage } from "../../src/gitops/resolve";
import { cleanupFixtureCopies, copyFixture } from "../helpers/agents-repo";

afterEach(cleanupFixtureCopies);

/** The fixture with the two things P7 and P8 resolve taken out, so P0's copy step applies. */
function plainRepo(): string {
  const dir = copyFixture("agents-repo");
  rmSync(join(dir, "personas", "ana", "stages"), { recursive: true });
  const f = join(dir, "personas", "ana", "agent.yaml");
  writeFileSync(f, readFileSync(f, "utf8").replace("soulInclude: [conduct]\n", ""));
  return dir;
}

describe("resolveStage", () => {
  test("copies each persona's agent.yaml unchanged, sorted by name", () => {
    const dir = plainRepo();
    const r = resolveStage(dir, readLayout(dir), "uat");
    expect(r.personas.map((p) => p.name)).toEqual(["ana", "default"]);
    expect(r.personas[0]!.agentYaml).toBe(readFileSync(join(dir, "personas", "ana", "agent.yaml"), "utf8"));
    expect(r.personas[0]!.included).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  test("an unknown stage names the stages", () => {
    const dir = plainRepo();
    expect(() => resolveStage(dir, readLayout(dir), "qa")).toThrow("stage 'qa' is not in slaude.yaml (stages: uat, prod)");
  });

  test("soulInclude is not supported yet", () => {
    const dir = copyFixture("agents-repo");
    rmSync(join(dir, "personas", "ana", "stages"), { recursive: true });
    expect(() => resolveStage(dir, readLayout(dir), "uat")).toThrow("persona 'ana': soulInclude is not supported yet");
  });

  test("a stages folder is not supported yet", () => {
    const dir = plainRepo();
    mkdirSync(join(dir, "personas", "ana", "stages"));
    expect(() => resolveStage(dir, readLayout(dir), "uat")).toThrow("persona 'ana': stages/ is not supported yet");
  });

  test("a persona folder with no agent.yaml is refused", () => {
    const dir = plainRepo();
    mkdirSync(join(dir, "personas", "bob"));
    expect(() => resolveStage(dir, readLayout(dir), "uat")).toThrow("persona 'bob': no agent.yaml in personas/bob");
  });

  test("an agent.yaml that is not YAML is refused", () => {
    const dir = plainRepo();
    writeFileSync(join(dir, "personas", "ana", "agent.yaml"), "a: [unclosed\n");
    expect(() => resolveStage(dir, readLayout(dir), "uat")).toThrow(/persona 'ana': agent\.yaml is not valid YAML/);
  });

  test("an agent.yaml that is not a mapping is accepted here (parseAgentYaml refuses it later)", () => {
    const dir = plainRepo();
    writeFileSync(join(dir, "personas", "ana", "agent.yaml"), "- a\n");
    expect(resolveStage(dir, readLayout(dir), "uat").personas[0]!.agentYaml).toBe("- a\n");
  });

  test("a persona folder name that is not a persona name is refused", () => {
    const dir = plainRepo();
    mkdirSync(join(dir, "personas", "Bad_Name"));
    expect(() => resolveStage(dir, readLayout(dir), "uat")).toThrow("persona 'Bad_Name': a persona folder is named ^[a-z0-9][a-z0-9-]{0,62}$");
  });

  test("a repository with no personas folder has no personas; plain files and dot folders are ignored", () => {
    const dir = plainRepo();
    writeFileSync(join(dir, "personas", "README.md"), "x");
    mkdirSync(join(dir, "personas", ".cache"));
    expect(resolveStage(dir, readLayout(dir), "uat").personas).toHaveLength(2);
    rmSync(join(dir, "personas"), { recursive: true });
    expect(resolveStage(dir, readLayout(dir), "uat").personas).toEqual([]);
  });
});
