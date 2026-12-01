import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../../src/cli/bundle";
import { cleanupFixtureCopies, copyFixture, runSlaude } from "../helpers/agents-repo";

const dirs: string[] = [];
afterEach(() => {
  cleanupFixtureCopies();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "slaude-bundle-cli-"));
  dirs.push(d);
  return d;
};

describe("slaude bundle (spawned)", () => {
  test("bundles the fixture, then validate accepts the output as SLAUDE_HOME", async () => {
    const repo = copyFixture("agents-repo");
    const out = join(tmp(), "uat");
    const r = await runSlaude(["bundle", repo, "--stage", "uat", "--out", out, "--commit", "b".repeat(40), "--json"]);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    const json = JSON.parse(r.stdout);
    expect(json).toMatchObject({ ok: true, stage: "uat", out });
    expect(JSON.parse(readFileSync(join(out, ".bundle.json"), "utf8")).hash).toBe(json.hash);
    const v = await runSlaude(["validate"], { env: { SLAUDE_HOME: out } });
    expect(v.code).toBe(0);
    expect(v.stdout + v.stderr).toContain("ok");
  });

  test("no slaude.yaml, no stage and an unknown stage exit 2", async () => {
    expect((await runSlaude(["bundle", tmp(), "--stage", "uat"])).code).toBe(2);
    expect((await runSlaude(["bundle", copyFixture("agents-repo")])).code).toBe(2);
    expect((await runSlaude(["bundle", copyFixture("agents-repo-sync"), "--stage", "nope"])).code).toBe(2);
  });
});

describe("main", () => {
  const run = async (argv: string[], deps = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(argv, { out: (s: string) => out.push(s), err: (s: string) => err.push(s), ...deps });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };

  test("usage problems exit 2", async () => {
    expect((await run(["--bogus"])).code).toBe(2);
    expect((await run([])).code).toBe(2);
    expect((await run(["a", "b", "--stage", "x"])).code).toBe(2);
    const r = await run(["a", "--stage", "x", "--commit", "abc"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("--commit");
    const m = await run([tmp(), "--stage", "x"]);
    expect(m.code).toBe(2);
    expect(m.err).toContain("no slaude.yaml");
  });

  test("text output, default out directory and warnings", async () => {
    const repo = copyFixture("agents-repo");
    const r = await run([repo, "--stage", "uat"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("bundle uat: sha256:");
    expect(existsSync(join(repo, ".slaude/out/uat/.bundle.json"))).toBe(true);
    const w = await run([repo, "--stage", "uat"], { build: () => ({ out: "o", warnings: ["w1"], manifest: { hash: "h", files: [] } }) });
    expect(w.err).toContain("warning: w1");
  });

  test("a check failure exits 1 and names the problem; --json carries it", async () => {
    const repo = copyFixture("agents-repo");
    rmSync(join(repo, "fragments/conduct.md"));
    const r = await run([repo, "--stage", "uat", "--out", join(tmp(), "o")]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("conduct");
    const j = await run([repo, "--stage", "uat", "--out", join(tmp(), "o"), "--json"]);
    expect(j.code).toBe(1);
    expect(JSON.parse(j.out).ok).toBe(false);
  });
});

describe("bundle --record flags", () => {
  test("bad flag combinations exit 2", async () => {
    const run = async (argv: string[]) => main(argv, { out: () => {}, err: () => {} });
    expect(await run(["r", "--stage", "uat", "--record"])).toBe(2);
    expect(await run(["r", "--stage", "uat", "--runtime", "x"])).toBe(2);
    expect(await run(["r", "--stage", "uat", "--commit", "a".repeat(40), "--record", "--verify-lock"])).toBe(2);
  });
});

describe("bundle --record and --verify-lock in process", () => {
  test("record writes the lock; verify-lock passes then fails", async () => {
    const repo = copyFixture("agents-repo");
    const out = join(tmp(), "uat");
    const sink = { out: () => {}, err: () => {} };
    const sha = "a".repeat(40);
    expect(await main([repo, "--stage", "uat", "--out", out, "--commit", sha, "--record"], sink)).toBe(0);
    expect(await main([repo, "--stage", "uat", "--out", out, "--verify-lock"], sink)).toBe(0);
    writeFileSync(join(repo, "fragments", "conduct.md"), "changed\n");
    expect(await main([repo, "--stage", "uat", "--out", out, "--verify-lock"], sink)).toBe(1);
  });
});
