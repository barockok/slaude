import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { main } from "../../src/cli/init";
import { githubWorkflow, bitbucketPipelines, gitignoreText, layoutYaml } from "../../src/cli/init-templates";
import { readLayout } from "../../src/gitops/layout";
import { resolveStage } from "../../src/gitops/resolve";
import { parseAgentYaml } from "../../src/persona/agent-def";

let root: string;
let out: string[];
let err: string[];
const deps = () => ({ log: (m: string) => out.push(m), error: (m: string) => err.push(m), image: "ghcr.io/example-org/slaude:v1.2.3" });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "slaude-init-"));
  out = [];
  err = [];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("slaude init: the scaffold", () => {
  for (const mode of ["disk", "sync"] as const) {
    test(`${mode}: writes a tree that passes the layout schema and resolves`, async () => {
      const dir = join(root, "agents");
      expect(await main([dir, "--mode", mode], deps())).toBe(0);
      const layout = readLayout(dir);
      expect(layout.stages.map((s) => s.name)).toEqual(["uat", "prod"]);
      expect(layout.stages.every((s) => s.mode === mode)).toBe(true);
      expect(layout.stages[1]!.promotesFrom).toBe("uat");
      for (const stage of layout.stages) {
        const resolved = resolveStage(dir, layout, stage.name);
        expect(resolved.warnings).toEqual([]);
        expect(resolved.personas.map((p) => p.name)).toEqual(["default"]);
        expect(() => parseAgentYaml("default", resolved.personas[0]!.agentYaml)).not.toThrow();
      }
      expect(readFileSync(join(dir, ".gitignore"), "utf8")).toContain(".slaude/out/");
      expect(readFileSync(join(dir, "personas/default/agent.yaml"), "utf8")).toStartWith("# yaml-language-server: $schema=");
      expect(readFileSync(join(dir, "personas/default/agent.yaml"), "utf8")).toContain("soulInclude:");
      expect(readFileSync(join(dir, "personas/default/agent.yaml"), "utf8")).not.toMatch(/^\s*manager:/m);
      expect(readFileSync(join(dir, "fragments/conduct.md"), "utf8").length).toBeGreaterThan(10);
      expect(existsSync(join(dir, "stages/README.md"))).toBe(true);
      expect(existsSync(join(dir, "machines/main/slaude.json"))).toBe(mode === "disk");
      expect(existsSync(join(dir, "machines/main/mcp.json"))).toBe(mode === "disk");
      expect(existsSync(join(dir, ".github/workflows/agents.yml"))).toBe(true);
    });
  }

  test("disk stages carry the machine and the default persona", async () => {
    const dir = join(root, "d");
    await main([dir], deps());
    const stage = readLayout(dir).stages[0]!;
    expect(stage).toMatchObject({ mode: "disk", machine: "main", defaultPersona: "default" });
    expect(JSON.parse(readFileSync(join(dir, "machines/main/slaude.json"), "utf8"))).toEqual({ plugins: [], skills: [], knowledge: [] });
  });

  test("--stages chains promotesFrom in order", async () => {
    const dir = join(root, "s");
    expect(await main([dir, "--stages", "dev,uat,prod"], deps())).toBe(0);
    expect(readLayout(dir).stages.map((s) => [s.name, s.promotesFrom])).toEqual([["dev", undefined], ["uat", "dev"], ["prod", "uat"]]);
  });

  test("--stage is an alias of --stages", async () => {
    const dir = join(root, "s");
    expect(await main([dir, "--stage", "only"], deps())).toBe(0);
    expect(readLayout(dir).stages.map((s) => s.name)).toEqual(["only"]);
  });

  test("--ci bitbucket writes the pipelines file only; --ci none writes no CI file", async () => {
    const a = join(root, "a");
    expect(await main([a, "--ci", "bitbucket"], deps())).toBe(0);
    expect(existsSync(join(a, "bitbucket-pipelines.yml"))).toBe(true);
    expect(existsSync(join(a, ".github"))).toBe(false);
    const b = join(root, "b");
    expect(await main([b, "--ci", "none"], deps())).toBe(0);
    expect(existsSync(join(b, "bitbucket-pipelines.yml"))).toBe(false);
    expect(existsSync(join(b, ".github"))).toBe(false);
  });

  test("an existing empty or unrelated directory is accepted; the printed list names the files and next steps", async () => {
    const dir = join(root, "existing");
    mkdirSync(dir);
    writeFileSync(join(dir, "README.md"), "hello\n");
    expect(await main([dir], deps())).toBe(0);
    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("hello\n");
    expect(out.join("\n")).toContain("slaude.yaml");
    expect(out.join("\n")).toContain("slaude check");
  });

  test("an existing .gitignore gets the line appended once, nothing else is lost", async () => {
    const dir = join(root, "gi");
    mkdirSync(dir);
    writeFileSync(join(dir, ".gitignore"), "node_modules/");
    expect(await main([dir], deps())).toBe(0);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("node_modules/\n.slaude/out/\n");
    expect(gitignoreText("a\n.slaude/out/\n")).toBe("a\n.slaude/out/\n");
    expect(gitignoreText("")).toBe(".slaude/out/\n");
  });
});

describe("slaude init: refusals (exit 2, nothing written)", () => {
  test("a directory that already has a slaude.yaml", async () => {
    const dir = join(root, "agents");
    expect(await main([dir], deps())).toBe(0);
    const before = readFileSync(join(dir, "slaude.yaml"), "utf8");
    err.length = 0;
    expect(await main([dir], deps())).toBe(2);
    expect(err.join("\n")).toContain("slaude.yaml already exists");
    expect(readFileSync(join(dir, "slaude.yaml"), "utf8")).toBe(before);
  });

  test("another file the scaffold would overwrite", async () => {
    const dir = join(root, "agents");
    mkdirSync(join(dir, "fragments"), { recursive: true });
    writeFileSync(join(dir, "fragments/conduct.md"), "mine\n");
    expect(await main([dir], deps())).toBe(2);
    expect(err.join("\n")).toContain("fragments/conduct.md");
    expect(existsSync(join(dir, "slaude.yaml"))).toBe(false);
    expect(readFileSync(join(dir, "fragments/conduct.md"), "utf8")).toBe("mine\n");
  });

  test("the target is a file", async () => {
    const f = join(root, "file");
    writeFileSync(f, "x");
    expect(await main([f], deps())).toBe(2);
    expect(err.join("\n")).toContain("not a directory");
  });

  test.each([
    [[], "a directory is required"],
    [["a", "b"], "unexpected argument b"],
    [["a", "--mode", "x"], "--mode must be disk or sync"],
    [["a", "--mode"], "--mode must be disk or sync"],
    [["a", "--ci", "x"], "--ci must be github, bitbucket or none"],
    [["a", "--stages"], "--stages needs"],
    [["a", "--stages", "UAT"], "stage name"],
    [["a", "--stages", "uat,uat"], "duplicate stage"],
    [["a", "--stages", ""], "--stages needs"],
    [["a", "--nope"], "unknown option --nope"],
  ])("%j", async (argv, msg) => {
    const args = argv.map((a) => (a === "a" ? join(root, "a") : a));
    expect(await main(args, deps())).toBe(2);
    expect(err.join("\n")).toContain(msg);
    expect(existsSync(join(root, "a"))).toBe(false);
  });
});

describe("CI templates", () => {
  const image = "ghcr.io/example-org/slaude:v1.2.3";

  test("GitHub workflow, disk: valid YAML, the three calls, every bundle-affecting path", () => {
    const text = githubWorkflow("disk", ["uat", "prod"], image);
    const doc = parse(text) as any;
    expect(doc.on.pull_request.paths).toEqual(doc.on.push.paths);
    for (const p of ["slaude.yaml", "personas/**", "fragments/**", "machines/**", "stages/**", "guardrails/**", "environments/**", "boxes/**", ".github/workflows/agents.yml"]) {
      expect(doc.on.push.paths).toContain(p);
    }
    expect(text).toContain(image);
    expect(text).toContain("slaude check .");
    expect(text).toContain("slaude bundle . --stage uat --out .slaude/out/uat --verify-lock");
    expect(text).toContain("slaude bundle . --stage prod --out .slaude/out/prod --verify-lock");
    expect(Object.keys(doc.jobs)).toEqual(["check", "deliver-uat", "deliver-prod", "promote-prod"]);
    expect(text).toContain("slaude promote uat prod . --verify");
    expect(text).toContain('slaude status . --stage prod --url "${{ vars.STAGE_URL_PROD }}"');
    expect(doc.on.workflow_dispatch.inputs.promote).toBeDefined();
    expect(doc.jobs["deliver-uat"].if).toContain("refs/heads/main");
    expect(text).toContain("upload-artifact");
    expect(text).not.toContain("/deploy/v1");
  });

  test("GitHub workflow, sync: delivers payload.json to the gateway of each stage", () => {
    const text = githubWorkflow("sync", ["uat", "prod"], image);
    const doc = parse(text) as any;
    expect(text).toContain('--commit "${{ github.sha }}"');
    expect(text).toContain("/deploy/v1/tenants/default/personas");
    expect(text).toContain("--data @.slaude/out/uat/payload.json");
    expect(text).toContain("secrets.DEPLOY_TOKEN_PROD");
    expect(text).toContain("vars.GATEWAY_URL_UAT");
    expect(doc.jobs["deliver-prod"].environment).toBe("prod");
    expect(text).toContain('--committed-at "$(git log -1 --format=%cI)"');
    expect(text).toContain("writes payload.json into --out");
  });

  test("Bitbucket pipelines, disk and sync: valid YAML, the three calls, path conditions", () => {
    for (const mode of ["disk", "sync"] as const) {
      const text = bitbucketPipelines(mode, ["uat", "prod"], image);
      const doc = parse(text) as any;
      expect(doc.image).toBe(image);
      expect(text).toContain("slaude check .");
      expect(text).toContain("slaude bundle . --stage prod --out .slaude/out/prod --verify-lock");
      const pr = doc.pipelines["pull-requests"]["**"][0].step;
      expect(pr.condition.changesets.includePaths).toEqual(expect.arrayContaining(["personas/**", "fragments/**", "machines/**", "stages/**", "guardrails/**", "bitbucket-pipelines.yml"]));
      const main = doc.pipelines.branches.main;
      expect(main.map((s: any) => s.step.deployment ?? "check")).toEqual(["check", "uat", "prod"]);
      expect(text.includes("/deploy/v1/tenants/default/personas")).toBe(mode === "sync");
      expect(text.includes("artifacts:")).toBe(mode === "disk");
      expect(doc.pipelines.custom["promote-prod"][0].step.script[0]).toContain("slaude promote uat prod .");
      expect(text).toContain('slaude status . --stage uat --url "$STAGE_URL"');
    }
  });

  test("layoutYaml shapes", () => {
    expect(parse(layoutYaml("sync", ["prod"]))).toEqual({ version: 1, stages: [{ name: "prod", mode: "sync" }] });
  });
});

describe("slaude init through the launcher", () => {
  test("scaffolds, then refuses a second run with exit 2", async () => {
    const { runSlaude } = await import("../helpers/agents-repo");
    const dir = join(root, "viabin");
    const a = await runSlaude(["init", dir, "--mode", "sync", "--ci", "bitbucket"]);
    expect(a.code).toBe(0);
    expect(readLayout(dir).stages[0]!.mode).toBe("sync");
    const b = await runSlaude(["init", dir]);
    expect(b.code).toBe(2);
    expect(b.stderr).toContain("already exists");
  });
});

describe("the scaffold against the real commands", () => {
  const MANAGED = (text: string): string =>
    text
      .replace("# access:\n#   manager:", "access:\n  manager:")
      .replace("#   approvers:\n#     - {", "  approvers:\n    - {")
      .replace("#   channels:\n#     trusted:", "  channels:\n    trusted:")
      .replace('# mandate:\n#   global:', "mandate:\n  global:");
  const SHA = "0123456789abcdef0123456789abcdef01234567";

  test("the shipped machine lock is what `slaude lock` writes", async () => {
    const { runSlaude } = await import("../helpers/agents-repo");
    const dir = join(root, "lk");
    expect((await runSlaude(["init", dir])).code).toBe(0);
    expect((await runSlaude(["lock", dir, "--check"])).code).toBe(0);
  });

  test("a fresh scaffold fails check only until a manager and mandate are set", async () => {
    const { runSlaude } = await import("../helpers/agents-repo");
    const dir = join(root, "fresh");
    await runSlaude(["init", dir]);
    const r = await runSlaude(["check", dir]);
    expect(r.code).toBe(1);
    expect(r.stdout + r.stderr).toContain("manager");
    expect(r.stdout + r.stderr).not.toContain("slaude.lock");
  });

  test("disk: after the documented first steps check, bundle, record, verify-lock, promote and status all pass", async () => {
    const { runSlaude } = await import("../helpers/agents-repo");
    const dir = join(root, "flow");
    await runSlaude(["init", dir]);
    const persona = join(dir, "personas/default/agent.yaml");
    writeFileSync(persona, MANAGED(readFileSync(persona, "utf8")));
    expect((await runSlaude(["check", dir])).code).toBe(0);
    const outDir = join(dir, ".slaude/out/uat");
    expect((await runSlaude(["bundle", dir, "--stage", "uat", "--out", outDir])).code).toBe(0);
    expect(existsSync(join(outDir, ".bundle.json"))).toBe(true);
    expect((await runSlaude(["bundle", dir, "--stage", "uat", "--out", outDir, "--verify-lock"])).code).toBe(1);
    expect((await runSlaude(["bundle", dir, "--stage", "uat", "--record", "--commit", SHA])).code).toBe(0);
    expect((await runSlaude(["bundle", dir, "--stage", "uat", "--out", outDir, "--verify-lock"])).code).toBe(0);
    expect((await runSlaude(["promote", "uat", "prod", dir])).code).toBe(0);
    expect((await runSlaude(["bundle", dir, "--stage", "prod", "--out", join(dir, ".slaude/out/prod"), "--verify-lock"])).code).toBe(0);
    expect((await runSlaude(["status", dir, "--stage", "uat", "--home", outDir])).code).toBe(0);
  });

  test("sync: check passes once a manager and mandate are set", async () => {
    const { runSlaude } = await import("../helpers/agents-repo");
    const dir = join(root, "syncflow");
    await runSlaude(["init", dir, "--mode", "sync"]);
    const persona = join(dir, "personas/default/agent.yaml");
    writeFileSync(persona, MANAGED(readFileSync(persona, "utf8")));
    expect((await runSlaude(["check", dir])).code).toBe(0);
  });
});
