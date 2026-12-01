import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkRepo, formatReport, type CheckReport } from "../../src/gitops/check";
import { cleanupFixtureCopies, copyFixture } from "../helpers/agents-repo";

afterEach(cleanupFixtureCopies);

const stage = (r: CheckReport, name: string) => r.stages.find((s) => s.name === name)!;
const codes = (r: CheckReport, name: string) => stage(r, name).errors.map((e) => e.code);
const edit = (dir: string, file: string, fn: (t: string) => string) => writeFileSync(join(dir, file), fn(readFileSync(join(dir, file), "utf8")));

describe("checkRepo: the fixtures", () => {
  test("the disk fixture passes every stage", () => {
    const r = checkRepo(copyFixture("agents-repo"));
    expect(r.ok).toBe(true);
    expect(r.stages.map((s) => s.name)).toEqual(["uat", "prod"]);
    for (const s of r.stages) expect(s.errors).toEqual([]);
  });

  test("the sync fixture's boxes and secrets pass", () => {
    const dir = copyFixture("agents-repo-sync");
    const r = checkRepo(dir);
    expect(r.stages[0]!.name).toBe("prod");
    // A sync stage may use environments and boxes; only a disk stage refuses environments.
    expect(r.stages[0]!.errors.filter((e) => e.code !== "environment")).toEqual([]);
  });

  test("--stage narrows the report and an unknown stage throws", () => {
    const dir = copyFixture("agents-repo");
    expect(checkRepo(dir, { stage: "prod" }).stages.map((s) => s.name)).toEqual(["prod"]);
    expect(() => checkRepo(dir, { stage: "nope" })).toThrow("stage 'nope' is not in slaude.yaml");
  });
});

describe("checkRepo: layout", () => {
  test("a missing slaude.yaml throws, an invalid one is a repository error", () => {
    const dir = copyFixture("agents-repo");
    edit(dir, "slaude.yaml", (t) => t + "  - { name: uat, mode: disk, machine: main }\n");
    const r = checkRepo(dir);
    expect(r.ok).toBe(false);
    expect(r.errors[0]).toMatchObject({ code: "layout", path: "slaude.yaml" });
    expect(r.errors[0]!.message).toContain("duplicate stage 'uat'");
    rmSync(join(dir, "slaude.yaml"));
    expect(() => checkRepo(dir)).toThrow("no slaude.yaml");
  });

  test("a symlink in the tree is an error", () => {
    const dir = copyFixture("agents-repo");
    symlinkSync("/etc/hosts", join(dir, "fragments", "link.md"));
    const r = checkRepo(dir);
    expect(codes(r, "uat")).toContain("files");
  });

  test("a defaultPersona that is not a persona is an error", () => {
    const dir = copyFixture("agents-repo");
    edit(dir, "slaude.yaml", (t) => t.replace("machine: main }", "machine: main, defaultPersona: ghost }"));
    const e = stage(checkRepo(dir), "uat").errors.find((x) => x.code === "default-persona")!;
    expect(e.path).toBe("slaude.yaml");
    expect(e.message).toContain("ghost");
  });
});

describe("checkRepo: resolution and agent schema", () => {
  test("a fragment that does not exist names the persona file", () => {
    const dir = copyFixture("agents-repo");
    edit(dir, "personas/ana/agent.yaml", (t) => t.replace("[conduct]", "[missing]"));
    const e = stage(checkRepo(dir), "uat").errors.find((x) => x.code === "resolve")!;
    expect(e.path).toBe("personas/ana/agent.yaml");
    expect(e.message).toContain("missing");
  });

  test("a resolve error that names no persona is attached to personas", () => {
    const dir = copyFixture("agents-repo");
    mkdirSync(join(dir, "personas", "Bad Name"));
    const e = stage(checkRepo(dir), "uat").errors.find((x) => x.code === "resolve")!;
    expect(e.path).toBe("personas/Bad Name/agent.yaml");
    rmSync(join(dir, "personas", "Bad Name"), { recursive: true });
    rmSync(join(dir, "personas", "default", "agent.yaml"));
    writeFileSync(join(dir, "personas", "default", "agent.yaml"), "name: [\n");
    expect(stage(checkRepo(dir), "uat").errors.find((x) => x.code === "resolve")!.path).toBe("personas/default/agent.yaml");
  });

  test("an unused fragment is a warning", () => {
    const dir = copyFixture("agents-repo");
    edit(dir, "personas/ana/agent.yaml", (t) => t.replace("soulInclude: [conduct]\n", ""));
    expect(stage(checkRepo(dir), "uat").warnings.some((w) => w.code === "resolve" && w.message.includes("conduct"))).toBe(true);
  });

  test("an unknown agent.yaml key fails the schema compile", () => {
    const dir = copyFixture("agents-repo");
    edit(dir, "personas/default/agent.yaml", (t) => t + "bogus: 1\n");
    const e = stage(checkRepo(dir), "uat").errors.find((x) => x.code === "agent")!;
    expect(e.path).toBe("personas/default/agent.yaml");
    expect(e.message).toContain("bogus");
  });

  test("a stage patch error only fails its own stage", () => {
    const dir = copyFixture("agents-repo");
    writeFileSync(join(dir, "personas/ana/stages/prod.yaml"), "bogus: 1\n");
    const r = checkRepo(dir);
    expect(codes(r, "uat")).toEqual([]);
    expect(codes(r, "prod").length).toBeGreaterThan(0);
  });

  test("a missing manager fails validateSoul; warnings are carried", () => {
    const dir = copyFixture("agents-repo");
    edit(dir, "personas/default/agent.yaml", (t) => t.replace(/access:\n  manager:.*\n/, ""));
    const s = stage(checkRepo(dir), "uat");
    expect(s.errors.find((x) => x.code === "soul")).toMatchObject({ path: "personas/default/agent.yaml" });
    expect(s.errors.find((x) => x.code === "soul")!.message).toContain("manager");
    const ok = stage(checkRepo(copyFixture("agents-repo")), "uat");
    expect(ok.warnings.some((w) => w.code === "soul")).toBe(true);
  });

  test("agent.yaml warnings (a bare Slack id) are carried", () => {
    const dir = copyFixture("agents-repo");
    edit(dir, "personas/default/agent.yaml", (t) => t.replace("slack:user:U0EXAMPLE", "U0EXAMPLE"));
    expect(stage(checkRepo(dir), "uat").warnings.some((w) => w.code === "agent" && w.message.includes("bare Slack id"))).toBe(true);
  });
});

describe("checkRepo: disk stage rules", () => {
  test("a persona environment key", () => {
    const dir = copyFixture("agents-repo");
    edit(dir, "personas/ana/agent.yaml", (t) => t + "environment:\n  allow: [env:team-sandbox]\n");
    const e = stage(checkRepo(dir), "uat").errors.find((x) => x.code === "environment")!;
    expect(e.message).toBe("stage 'uat' is a disk stage: shared environments are a gateway feature (persona 'ana' sets environment)");
    expect(e.path).toBe("personas/ana/agent.yaml");
  });

  test("an environments folder", () => {
    const dir = copyFixture("agents-repo");
    mkdirSync(join(dir, "environments"));
    writeFileSync(join(dir, "environments", "x.yaml"), "name: x\n");
    const e = stage(checkRepo(dir), "uat").errors.find((x) => x.code === "environment")!;
    expect(e.path).toBe("environments");
    expect(e.message).toBe("stage 'uat' is a disk stage: shared environments are a gateway feature (environments/ exists)");
  });

  test("a persona box key without boxes", () => {
    const dir = copyFixture("agents-repo");
    edit(dir, "personas/ana/agent.yaml", (t) => t + "box: ruby-dev\n");
    const e = stage(checkRepo(dir), "prod").errors.find((x) => x.code === "box")!;
    expect(e.message).toBe("stage 'prod' does not enable boxes, but persona 'ana' names box 'ruby-dev'");
    expect(e.path).toBe("personas/ana/agent.yaml");
  });
});

describe("checkRepo: boxes", () => {
  test("a broken box.yaml fails a boxes stage", () => {
    const dir = copyFixture("agents-repo-sync");
    writeFileSync(join(dir, "boxes/ruby-dev/box.yaml"), "name: ruby-dev\nbogus: 1\n");
    const e = checkRepo(dir).stages[0]!.errors.find((x) => x.code === "box")!;
    expect(e.path).toBe("boxes");
  });

  test("a missing boxes folder on a boxes stage", () => {
    const dir = copyFixture("agents-repo-sync");
    rmSync(join(dir, "boxes"), { recursive: true });
    expect(checkRepo(dir).stages[0]!.errors.find((x) => x.code === "box")!.message).toContain("no boxes/");
  });
});

describe("checkRepo: guardrails", () => {
  test("a rule that does not parse is an error naming the file", () => {
    const dir = copyFixture("agents-repo");
    edit(dir, "guardrails/no-outbound-email/GUARDRAIL.md", (t) => t.replace("action: deny", "action: bogus"));
    const e = stage(checkRepo(dir), "uat").errors.find((x) => x.code === "guardrail")!;
    expect(e.path).toBe("guardrails/no-outbound-email/GUARDRAIL.md");
  });

  test("a non-blocking problem is a warning, a bad folder name an error", () => {
    const dir = copyFixture("agents-repo");
    edit(dir, "guardrails/no-outbound-email/GUARDRAIL.md", (t) => t.replace("name: no-outbound-email", "name: other"));
    const s = stage(checkRepo(dir), "uat");
    expect([...s.errors, ...s.warnings].some((x) => x.code === "guardrail")).toBe(true);
    mkdirSync(join(dir, "guardrails", "Bad_Name"));
    writeFileSync(join(dir, "guardrails", "Bad_Name", "GUARDRAIL.md"), "x");
    const e = stage(checkRepo(dir), "uat").errors.find((x) => x.code === "guardrail" && x.path === "guardrails")!;
    expect(e).toBeDefined();
  });
});

describe("checkRepo: machine, lock, mcp", () => {
  test("slaude.json that fails the schema", () => {
    const dir = copyFixture("agents-repo");
    writeFileSync(join(dir, "machines/main/slaude.json"), '{ "plugins": 3 }');
    const e = stage(checkRepo(dir), "uat").errors.find((x) => x.code === "machine")!;
    expect(e.path).toBe("machines/main/slaude.json");
  });

  test("slaude.json that is not JSON, and a missing machine folder", () => {
    const dir = copyFixture("agents-repo");
    writeFileSync(join(dir, "machines/main/slaude.json"), "{");
    expect(stage(checkRepo(dir), "uat").errors.find((x) => x.code === "machine")!.message).toContain("not valid JSON");
    rmSync(join(dir, "machines/main"), { recursive: true });
    expect(stage(checkRepo(dir), "uat").errors.find((x) => x.code === "machine")!.path).toBe("machines/main");
  });

  test("manifest_sha256 that differs", () => {
    const dir = copyFixture("agents-repo");
    edit(dir, "machines/main/slaude.lock", (t) => t.replace(/"manifest_sha256": "[0-9a-f]+"/, `"manifest_sha256": "${"0".repeat(64)}"`));
    const e = stage(checkRepo(dir), "uat").errors.find((x) => x.code === "lock")!;
    expect(e.path).toBe("machines/main/slaude.lock");
    expect(e.message).toContain("manifest_sha256");
  });

  test("an entry the lock does not cover", () => {
    const dir = copyFixture("agents-repo");
    writeFileSync(
      join(dir, "machines/main/slaude.json"),
      JSON.stringify({ plugins: [], skills: [{ id: "x", git: "https://example.com/x.git", ref: "main" }], knowledge: [] }),
    );
    const e = stage(checkRepo(dir), "uat").errors.filter((x) => x.code === "lock");
    expect(e.length).toBeGreaterThan(0);
  });

  test("a machine folder without slaude.json", () => {
    const dir = copyFixture("agents-repo");
    rmSync(join(dir, "machines/main/slaude.json"));
    expect(stage(checkRepo(dir), "uat").errors.find((x) => x.code === "machine")!.path).toBe("machines/main/slaude.json");
  });

  test("a missing, unreadable or version 1 lock", () => {
    const dir = copyFixture("agents-repo");
    const lock = join(dir, "machines/main/slaude.lock");
    writeFileSync(lock, "{");
    expect(stage(checkRepo(dir), "uat").errors.find((x) => x.code === "lock")!.message).toContain("unreadable");
    writeFileSync(lock, JSON.stringify({ version: 1, generated_at: "2026-01-01T00:00:00Z", marketplaces: {}, skills: {}, knowledge: {} }));
    const s = stage(checkRepo(dir), "uat");
    expect(s.errors.filter((x) => x.code === "lock")).toEqual([]);
    expect(s.warnings.find((x) => x.code === "lock")!.message).toContain("version 1");
    rmSync(lock);
    expect(stage(checkRepo(dir), "uat").errors.find((x) => x.code === "lock")!.message).toContain("no slaude.lock");
  });

  test("mcp.json with a literal credential", () => {
    const dir = copyFixture("agents-repo");
    writeFileSync(join(dir, "machines/main/mcp.json"), JSON.stringify({ mcpServers: { t: { type: "http", url: "https://x.example.com/mcp?token=abc" } } }));
    const e = stage(checkRepo(dir), "uat").errors.find((x) => x.code === "mcp")!;
    expect(e.path).toBe("machines/main/mcp.json");
    expect(e.message).toContain("server 't'");
    expect(e.message).not.toContain("abc");
    writeFileSync(join(dir, "machines/main/mcp.json"), JSON.stringify({ privateServices: 1, mcpServers: { r: { url: "not a url@x" } } }));
    const msgs = stage(checkRepo(dir), "uat").errors.filter((x) => x.code === "mcp").map((x) => x.message);
    expect(msgs).toEqual(["privateServices is not a list of server names", "server 'r' url carries credentials (userinfo, query string or fragment) — move the secret into a header first"]);
    writeFileSync(join(dir, "machines/main/mcp.json"), "{");
    expect(stage(checkRepo(dir), "uat").errors.find((x) => x.code === "mcp")!.message).toContain("not valid JSON");
  });
});

describe("checkRepo: secret shapes", () => {
  test("a token in a fragment is an error that names file and line and never the value", () => {
    const dir = copyFixture("agents-repo");
    const secret = ["xo", "xb-123456789012-abcdefabcdef"].join("");
    edit(dir, "fragments/conduct.md", (t) => t + `\nUse ${secret} to post.\n`);
    const e = stage(checkRepo(dir), "uat").errors.find((x) => x.code === "secret")!;
    expect(e.path).toBe("fragments/conduct.md");
    expect(e.message).toContain("line 6");
    expect(JSON.stringify(e)).not.toContain(secret);
  });

  test("a commit sha or digest is not a secret, and the lock is not scanned", () => {
    const dir = copyFixture("agents-repo");
    edit(dir, "fragments/conduct.md", (t) => t + `\nPinned at ${"a1".repeat(20)} and sha256:${"b2".repeat(32)}.\n`);
    expect(stage(checkRepo(dir), "uat").errors).toEqual([]);
  });

  test("other stages' patches are not scanned for this stage", () => {
    const dir = copyFixture("agents-repo");
    edit(dir, "personas/ana/stages/prod.yaml", (t) => t + "# " + ["xo", "xb-123456789012-abcdefabcdef"].join("") + "\n");
    const r = checkRepo(dir);
    expect(codes(r, "uat")).not.toContain("secret");
    expect(codes(r, "prod")).toContain("secret");
  });
});

describe("formatReport", () => {
  test("says ok, counts, and lists each problem with code and path", () => {
    const good = formatReport(checkRepo(copyFixture("agents-repo")));
    expect(good).toContain("stage uat: ok");
    const dir = copyFixture("agents-repo");
    edit(dir, "personas/default/agent.yaml", (t) => t + "bogus: 1\n");
    const bad = formatReport(checkRepo(dir));
    expect(bad).toMatch(/stage uat: 1 error/);
    expect(bad).toContain("  error agent personas/default/agent.yaml: ");
    expect(bad).toContain("  warning ");
  });

  test("repository errors are listed first", () => {
    const dir = copyFixture("agents-repo");
    edit(dir, "slaude.yaml", (t) => t + "  - { name: uat, mode: disk, machine: main }\n");
    expect(formatReport(checkRepo(dir))).toContain("error layout slaude.yaml: ");
  });
});

describe("checkRepo: boxes under the gate", () => {
  const sync = () => copyFixture("agents-repo-sync");
  const boxErrors = (dir: string) => checkRepo(dir).stages[0]!.errors.filter((e) => e.code === "box");
  const setStage = (dir: string, line: string) => writeFileSync(join(dir, "slaude.yaml"), `version: 1\nstages:\n  - ${line}\n`);

  test("the fixture box passes, patch included", () => {
    expect(boxErrors(sync())).toEqual([]);
  });

  test("a persona naming a box that does not exist", () => {
    const dir = sync();
    edit(dir, "personas/default/agent.yaml", (t) => t.replace("box: ruby-dev", "box: nope"));
    const [e] = boxErrors(dir);
    expect(e!.path).toBe("personas/default/agent.yaml");
    expect(e!.message).toBe("persona 'default': box names 'nope', but this repository has no boxes/nope/box.yaml");
  });

  test("the built-in box name is a warning, not an error", () => {
    const dir = sync();
    edit(dir, "personas/default/agent.yaml", (t) => t.replace("box: ruby-dev", "box: default"));
    const s = checkRepo(dir).stages[0]!;
    expect(s.errors.filter((e) => e.code === "box")).toEqual([]);
    expect(s.warnings.find((w) => w.code === "box")!.message).toContain("built into the gateway's image");
  });

  test("a box weaker than the stage allows", () => {
    const dir = sync();
    edit(dir, "boxes/ruby-dev/box.yaml", (t) => t.replace("tier: gvisor", "tier: bwrap"));
    const [e] = boxErrors(dir);
    expect(e!.path).toBe("boxes/ruby-dev/box.yaml");
    expect(e!.message).toBe("box 'ruby-dev': tier bwrap is weaker than stage 'prod' allows (minBoxTier gvisor)");
  });

  test("a stage with no minBoxTier accepts any tier", () => {
    const dir = sync();
    setStage(dir, "{ name: prod, mode: sync, boxes: true }");
    edit(dir, "boxes/ruby-dev/box.yaml", (t) => t.replace("tier: gvisor", "tier: none"));
    expect(boxErrors(dir)).toEqual([]);
  });

  test("a secret-shaped value in box.yaml", () => {
    const dir = sync();
    edit(dir, "boxes/ruby-dev/box.yaml", (t) => t + "env:\n  TOKEN: ghp_abcdefghijklmnopqrstuvwxyz0123456789\n");
    const s = checkRepo(dir).stages[0]!;
    expect(s.errors.some((e) => e.code === "box" && e.path === "boxes")).toBe(true);
    expect(s.errors.some((e) => e.code === "secret" && e.path === "boxes/ruby-dev/box.yaml")).toBe(true);
  });

  test("a bad stage patch names the file", () => {
    const dir = sync();
    writeFileSync(join(dir, "boxes/ruby-dev/stages/prod.yaml"), "tier: none\n");
    const [e] = boxErrors(dir);
    expect(e!.path).toBe("boxes/ruby-dev/stages/prod.yaml");
    expect(e!.message).toBe("box 'ruby-dev': stages/prod.yaml key 'tier' is not a stage key; a box stage patch may set only egress, env, resources, refresh");
  });

  test("a patch that breaks the box schema after the merge", () => {
    const dir = sync();
    writeFileSync(join(dir, "boxes/ruby-dev/stages/prod.yaml"), "egress:\n  allow: [not a host]\n");
    expect(boxErrors(dir)[0]!.message).toContain("box 'ruby-dev' (stage prod):");
  });

  test("a patch file that names no stage", () => {
    const dir = sync();
    writeFileSync(join(dir, "boxes/ruby-dev/stages/qa.yaml"), "env: {}\n");
    const [e] = boxErrors(dir);
    expect(e!.path).toBe("boxes/ruby-dev");
    expect(e!.message).toContain("names no stage");
  });

  test("a disabled stage refuses a persona naming a box", () => {
    const dir = sync();
    setStage(dir, "{ name: prod, mode: sync }");
    const [e] = boxErrors(dir);
    expect(e!.message).toBe("stage 'prod' does not enable boxes, but persona 'default' names box 'ruby-dev'");
    expect(e!.path).toBe("personas/default/agent.yaml");
  });

  test("a box that does not parse is reported once, by box check", () => {
    const dir = sync();
    rmSync(join(dir, "boxes/ruby-dev/stages"), { recursive: true });
    writeFileSync(join(dir, "boxes/ruby-dev/box.yaml"), "name: ruby-dev\nbogus: 1\n");
    expect(boxErrors(dir).map((e) => e.path)).toEqual(["boxes"]);
  });
});
