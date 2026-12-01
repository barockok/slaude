import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../src/cli/promote";
import { BundleCheckError } from "../../src/gitops/bundle";
import { cleanupFixtureCopies, copyFixture, runSlaude } from "../helpers/agents-repo";

const SHA = "e".repeat(40);
const IMG = `registry.example/slaude@sha256:${"f".repeat(64)}`;
afterEach(cleanupFixtureCopies);

describe("record then promote (spawned)", () => {
  test("bundle --record, promote, then --verify-lock", async () => {
    const repo = copyFixture("agents-repo");
    const rec = await runSlaude(["bundle", repo, "--stage", "uat", "--commit", SHA, "--record", "--runtime", IMG]);
    expect(rec.stderr).toBe("");
    expect(rec.code).toBe(0);
    expect(existsSync(join(repo, "stages", "uat.lock"))).toBe(true);
    expect((await runSlaude(["bundle", repo, "--stage", "uat", "--verify-lock"])).code).toBe(0);

    const dry = await runSlaude(["promote", "uat", "prod", repo, "--dry-run"]);
    expect(dry.code).toBe(0);
    expect(existsSync(join(repo, "stages", "prod.lock"))).toBe(false);
    const p = await runSlaude(["promote", "uat", "prod", repo]);
    expect(p.code).toBe(0);
    expect(p.stdout).toContain("git add stages/prod.lock");
    expect(JSON.parse(readFileSync(join(repo, "stages", "prod.lock"), "utf8"))).toMatchObject({ stage: "prod", commit: SHA, runtime: { image: IMG } });
    expect((await runSlaude(["bundle", repo, "--stage", "prod", "--verify-lock"])).code).toBe(0);

    writeFileSync(join(repo, "fragments", "conduct.md"), "changed\n");
    const refused = await runSlaude(["promote", "uat", "prod", repo]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("the tree differs from what uat ran");
    expect((await runSlaude(["bundle", repo, "--stage", "uat", "--verify-lock"])).code).toBe(1);
  });

  test("record on prod, wrong pair, no lock", async () => {
    const repo = copyFixture("agents-repo");
    expect((await runSlaude(["bundle", repo, "--stage", "prod", "--commit", SHA, "--record"])).code).toBe(2);
    expect((await runSlaude(["promote", "prod", "uat", repo])).code).toBe(2);
    expect((await runSlaude(["promote", "uat", "prod", repo])).code).toBe(1);
    expect((await runSlaude(["bundle", repo, "--stage", "uat", "--verify-lock"])).code).toBe(1);
  });
});

describe("main", () => {
  const run = async (argv: string[], deps = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(argv, { compileBoxes: async () => ({}), out: (s: string) => out.push(s), err: (s: string) => err.push(s), ...deps });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  test("usage problems exit 2", async () => {
    expect((await run(["--bogus"])).code).toBe(2);
    expect((await run(["uat"])).code).toBe(2);
    expect((await run(["a", "b", "c", "d"])).code).toBe(2);
    const r = await run(["uat", "prod", "/nonexistent-slaude-repo"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("promote: no slaude.yaml");
  });
  test("a bundle check error exits 1, other errors 2, and the dry-run text", async () => {
    expect((await run(["a", "b"], { promote: () => { throw new BundleCheckError(["x broke"]); } })).err).toContain("promote: x broke");
    const lock = { bundle: "sha256:b", source: "sha256:s" };
    const d = await run(["a", "b"], { promote: () => ({ lock, file: "f", written: false }) });
    expect(d.out).toContain("nothing written");
    const w = await run(["a", "b"], { promote: () => ({ lock, file: "f", written: true }) });
    expect(w.out).toContain("git add stages/b.lock");
    expect((await run(["a", "b"], { promote: () => { throw "boom"; } })).code).toBe(2);
  });
});

describe("in-process paths", () => {
  test("PromoteRefusal exits 1", async () => {
    const { PromoteRefusal } = await import("../../src/gitops/promote");
    const err: string[] = [];
    const code = await main(["a", "b"], { compileBoxes: async () => ({}), promote: () => { throw new PromoteRefusal("promote: refused"); }, err: (s: string) => err.push(s) });
    expect(code).toBe(1);
    expect(err).toEqual(["promote: refused"]);
  });
});

describe("--verify", () => {
  const run = async (argv: string[], deps = {}) => {
    const err: string[] = [];
    const code = await main(argv, { compileBoxes: async () => ({}), out: () => {}, err: (s: string) => err.push(s), ...deps });
    return { code, err: err.join("\n") };
  };
  const promote = { promote: (o: { live?: unknown }) => ({ lock: { bundle: "b", source: "s" }, file: "f", written: o.live !== undefined }) };
  const fetchOf = (body: unknown) => async () => ({ ok: true, status: 200, json: async () => body });

  test("the fetched build is handed to promote; unreachable is exit 3", async () => {
    let seen: unknown;
    const r = await run(["a", "b", "--verify", "http://x"], {
      fetch: fetchOf({ build: { version: "1" } }),
      promote: (o: { live?: unknown }) => ((seen = o.live), promote.promote(o)),
    });
    expect(r.code).toBe(0);
    expect(seen).toMatchObject({ version: "1" });
    const down = await run(["a", "b", "--verify", "http://x"], { fetch: async () => { throw new Error("refused"); }, ...promote });
    expect(down.code).toBe(3);
    expect(down.err).toContain("promote: cannot read http://x/healthz");
  });

  test("spawned: a live process that differs from uat.lock is refused (1), a matching one promotes", async () => {
    const repo = copyFixture("agents-repo");
    await runSlaude(["bundle", repo, "--stage", "uat", "--commit", SHA, "--record", "--runtime", IMG]);
    const l = JSON.parse(readFileSync(join(repo, "stages", "uat.lock"), "utf8"));
    const build = { version: l.runtime.version, image: IMG, stage: "uat", bundle: l.bundle, source: l.source, commit: l.commit, lock: l.lock, revision: null };
    let body: unknown = { build: { ...build, bundle: `sha256:${"9".repeat(64)}` } };
    const srv = Bun.serve({ port: 0, fetch: () => Response.json(body) });
    try {
      const url = `http://127.0.0.1:${srv.port}`;
      const bad = await runSlaude(["promote", "uat", "prod", repo, "--verify", url]);
      expect(bad.code).toBe(1);
      expect(bad.stderr).toContain("bundle: live sha256:999");
      expect(existsSync(join(repo, "stages", "prod.lock"))).toBe(false);
      body = { build };
      expect((await runSlaude(["promote", "uat", "prod", repo, "--verify", url])).code).toBe(0);
      expect(existsSync(join(repo, "stages", "prod.lock"))).toBe(true);
    } finally {
      srv.stop(true);
    }
  });
});
