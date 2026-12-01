import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../../src/cli/status";
import { canonicalJson } from "../../src/gitops/canonical";
import type { FetchFn } from "../../src/gitops/status";
import { cleanupFixtureCopies, copyFixture, runSlaude } from "../helpers/agents-repo";

const SHA = "e".repeat(40);
afterEach(cleanupFixtureCopies);

function lockOf(repo: string, stage = "uat") {
  return JSON.parse(readFileSync(join(repo, "stages", `${stage}.lock`), "utf8"));
}
const buildFor = (l: ReturnType<typeof lockOf>, over: Record<string, unknown> = {}) => ({
  version: l.runtime.version,
  image: l.runtime.image,
  stage: l.stage,
  bundle: l.bundle,
  source: l.source,
  commit: l.commit,
  lock: l.lock,
  revision: null,
  ...over,
});

describe("spawned against a Bun.serve stub of /healthz", () => {
  test("exit 0 equal, 1 mismatch (every field named), 3 unreachable, 2 no lock", async () => {
    const repo = copyFixture("agents-repo");
    expect((await runSlaude(["bundle", repo, "--stage", "uat", "--commit", SHA, "--record"])).code).toBe(0);
    const l = lockOf(repo);
    let body: unknown = { status: "ok", uptime: 1, sessions: 0, build: buildFor(l) };
    const srv = Bun.serve({ port: 0, fetch: () => Response.json(body) });
    try {
      const url = `http://127.0.0.1:${srv.port}`;
      const ok = await runSlaude(["status", repo, "--url", url, "--stage", "uat"]);
      expect(ok.stderr).toBe("");
      expect(ok.code).toBe(0);
      expect(ok.stdout).toContain("matches");
      expect((await runSlaude(["status", repo, "--url", url])).code).toBe(0);
      expect((await runSlaude(["status", repo, "--url", url, "--strict"])).code).toBe(1);

      body = { build: buildFor(l, { version: "0.0.1", bundle: `sha256:${"9".repeat(64)}` }) };
      const bad = await runSlaude(["status", repo, "--url", url, "--stage", "uat"]);
      expect(bad.code).toBe(1);
      expect(bad.stderr).toContain("version: live 0.0.1, lock");
      expect(bad.stderr).toContain("bundle: live sha256:999");

      expect((await runSlaude(["status", repo, "--url", url, "--stage", "prod"])).code).toBe(2);
    } finally {
      srv.stop(true);
    }
    const down = await runSlaude(["status", repo, "--url", "http://127.0.0.1:1", "--stage", "uat"]);
    expect(down.code).toBe(3);
    expect(down.stderr).toContain("cannot read http://127.0.0.1:1/healthz");
  });
});

describe("main", () => {
  const run = async (argv: string[], deps: { fetch?: FetchFn } = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(argv, { out: (s: string) => out.push(s), err: (s: string) => err.push(s), ...deps });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  const serve = (body: unknown): FetchFn => async () => ({ ok: true, status: 200, json: async () => body });
  const record = async () => {
    const repo = copyFixture("agents-repo");
    await runSlaude(["bundle", repo, "--stage", "uat", "--commit", SHA, "--record"]);
    return { repo, l: lockOf(repo) };
  };

  test("usage problems exit 2", async () => {
    expect((await run(["--bogus"])).code).toBe(2);
    expect((await run([])).code).toBe(2);
    expect((await run([".", "extra", "--url", "http://x"])).code).toBe(2);
  });

  test("a malformed response is exit 3, a stage that is not known is exit 2", async () => {
    const { repo } = await record();
    expect((await run([repo, "--url", "http://x", "--stage", "uat"], { fetch: serve({ status: "ok" }) })).code).toBe(3);
    const noStage = await run([repo, "--url", "http://x"], { fetch: serve({ build: { version: "1" } }) });
    expect(noStage.code).toBe(2);
    expect(noStage.err).toContain("--stage");
  });

  test("no stage lock is exit 2", async () => {
    const r = await run([copyFixture("agents-repo"), "--url", "http://x", "--stage", "uat"], { fetch: serve({ build: { version: "1" } }) });
    expect(r.code).toBe(2);
    expect(r.err).toContain("stages/uat.lock does not exist");
  });

  test("an unreadable stage lock is exit 2", async () => {
    const { repo, l } = await record();
    writeFileSync(join(repo, "stages", "uat.lock"), "{nope");
    const r = await run([repo, "--url", "http://x", "--stage", "uat"], { fetch: serve({ build: buildFor(l) }) });
    expect(r.code).toBe(2);
    expect(r.err).toContain("not valid JSON");
  });

  test("--json shape, with --strict and an image on both sides", async () => {
    const { repo, l } = await record();
    const r = await run([repo, "--url", "http://x", "--json", "--strict"], { fetch: serve({ build: buildFor(l) }) });
    expect(r.code).toBe(1);
    const j = JSON.parse(r.out);
    expect(j.ok).toBe(false);
    expect(j.fields.find((f: { name: string }) => f.name === "image")).toMatchObject({ ok: false });
    expect(j.plugins).toBeUndefined();
  });

  test("--home: offline status with a plugins section", async () => {
    const { repo, l } = await record();
    const home = mkdtempSync(join(tmpdir(), "slaude-status-home-"));
    try {
      writeFileSync(
        join(home, ".bundle.json"),
        canonicalJson({ version: 1, stage: "uat", mode: "disk", hash: l.bundle, source: l.source, commit: l.commit, slaude: l.runtime.version, machine: null, defaultPersona: null, lock: l.lock, personas: [], guardrails: [], files: [] }),
      );
      writeFileSync(join(home, "slaude.lock"), readFileSync(join(repo, "machines", "main", "slaude.lock")));
      const ok = await run([repo, "--home", home]);
      expect(ok.code).toBe(0);
      const j = JSON.parse((await run([repo, "--home", home, "--json"])).out);
      expect(j).toMatchObject({ stage: "uat", ok: true, plugins: [] });

      // a receipt entry with no lock entry is drift
      writeFileSync(join(home, ".slaude-installed.json"), JSON.stringify({ version: 1, plugins: { "x@m": { sha: "a".repeat(40), treeHash: "t", path: join(home, "x") } }, skills: {} }));
      const drift = await run([repo, "--home", home]);
      expect(drift.code).toBe(1);
      expect(drift.out).toContain("UNLOCKED");
      expect(drift.out).toContain("plugin x@m");

      writeFileSync(join(home, "slaude.lock"), "{nope");
      const bad = await run([repo, "--home", home]);
      expect(bad.code).toBe(2);
      expect(bad.err).toContain("slaude.lock");

      writeFileSync(join(home, ".bundle.json"), "{nope");
      expect((await run([repo, "--home", home])).code).toBe(2);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
