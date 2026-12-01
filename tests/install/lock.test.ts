import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../../src/cli/lock";
import { buildLock, UnknownEntryError } from "../../src/install/resolve";
import { commit, makeRepo } from "./helpers";

let work: string;
let repo: string;
let market: { dir: string; url: string };
let skills: { dir: string; url: string };
let kb: { dir: string; url: string };
let out: string[];
let err: string[];
const deps = () => ({ log: (m: string) => out.push(m), error: (m: string) => err.push(m) });

function writeManifest(label = "main", extra: Record<string, unknown> = {}) {
  mkdirSync(join(repo, "machines", label), { recursive: true });
  writeFileSync(
    join(repo, "machines", label, "slaude.json"),
    JSON.stringify({
      plugins: [{ marketplace: market.url, plugin: "toolkit", ref: "main" }],
      skills: [{ git: skills.url, ref: "main", slug: "tidy", path: "tidy" }],
      knowledge: [{ label: "wiki", git: kb.url, track: "main" }],
      ...extra,
    }),
  );
}
const lockPath = (label = "main") => join(repo, "machines", label, "slaude.lock");
const readLock = (label = "main") => JSON.parse(readFileSync(lockPath(label), "utf8"));

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "lock-"));
  repo = join(work, "agents");
  out = [];
  err = [];
  market = makeRepo(work, "market", { ".claude-plugin/marketplace.json": JSON.stringify({ name: "market", plugins: [{ name: "toolkit", source: "./toolkit", version: "1.0.0" }] }), "toolkit/a.txt": "1" });
  skills = makeRepo(work, "skills", { "tidy/SKILL.md": "---\nname: tidy\n---\n" });
  kb = makeRepo(work, "kb", { "wiki/README.md": "x" });
  writeManifest();
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

describe("slaude lock", () => {
  test("writes a deterministic version 2 lock without installing", async () => {
    expect(await main([repo], deps())).toBe(0);
    const first = readFileSync(lockPath(), "utf8");
    const lock = JSON.parse(first);
    expect(lock.version).toBe(2);
    expect(lock.generated_at).toBeUndefined();
    expect(lock.manifest_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(lock.marketplaces[`${market.url}@main`].sha).toMatch(/^[0-9a-f]{40}$/);
    expect(lock.skills.tidy.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(lock.knowledge.wiki.track).toBe("main");
    expect(lock.knowledge.wiki.ref).toBeUndefined();
    expect(await main([repo], deps())).toBe(0);
    expect(readFileSync(lockPath(), "utf8")).toBe(first);
  });

  test("a moved ref is kept until --update; --update <id> touches one entry", async () => {
    await main([repo], deps());
    const before = readLock();
    commit(market.dir, { "toolkit/a.txt": "2" });
    commit(skills.dir, { "tidy/SKILL.md": "---\nname: tidy\n---\nv2" });
    await main([repo], deps());
    expect(readLock()).toEqual(before);
    expect(await main([repo, "--update", "tidy"], deps())).toBe(0);
    const one = readLock();
    expect(one.skills.tidy.sha).not.toBe(before.skills.tidy.sha);
    expect(one.marketplaces[`${market.url}@main`].sha).toBe(before.marketplaces[`${market.url}@main`].sha);
    expect(await main([repo, "--update"], deps())).toBe(0);
    expect(readLock().marketplaces[`${market.url}@main`].sha).not.toBe(before.marketplaces[`${market.url}@main`].sha);
    expect(await main([repo, "--update", "toolkit"], deps())).toBe(0);
  });

  test("--update with an unknown id is a usage error", async () => {
    expect(await main([repo, "--update", "nope"], deps())).toBe(2);
    expect(err.join("\n")).toContain("nope");
    expect(() => buildLock({ manifest: { plugins: [], skills: [], knowledge: [] }, prior: null, update: "x", resolve: () => "" })).toThrow(UnknownEntryError);
  });

  test("--check: 1 with no lock, 0 when satisfied, 1 when the manifest changed", async () => {
    expect(await main([repo, "--check"], deps())).toBe(1);
    expect(existsSync(lockPath())).toBe(false);
    await main([repo], deps());
    expect(await main([repo, "--check"], deps())).toBe(0);
    writeManifest("main", { skills: [] });
    expect(await main([repo, "--check"], deps())).toBe(1);
    expect(err.join("\n")).toContain("manifest_sha256");
  });

  test("--check refuses a version 1 lock, an unreadable lock and a missing entry", async () => {
    writeFileSync(lockPath(), JSON.stringify({ version: 1, generated_at: "2026-05-21T00:00:00Z" }));
    expect(await main([repo, "--check"], deps())).toBe(1);
    expect(err.join("\n")).toContain("version 1");
    writeFileSync(lockPath(), "{not json");
    expect(await main([repo, "--check"], deps())).toBe(1);
    await main([repo], deps());
    const l = readLock();
    delete l.skills.tidy;
    writeFileSync(lockPath(), JSON.stringify(l));
    expect(await main([repo, "--check"], deps())).toBe(1);
    expect(err.join("\n")).toContain("skill tidy");
  });

  test("an unreadable lock is replaced when locking", async () => {
    writeFileSync(lockPath(), "{not json");
    expect(await main([repo], deps())).toBe(0);
    expect(readLock().version).toBe(2);
  });

  test("usage and input errors exit 2; a git failure exits 3", async () => {
    expect(await main([], deps())).toBe(2);
    expect(await main([repo, "--bogus"], deps())).toBe(2);
    expect(await main([repo, "extra", "more"], deps())).toBe(2);
    expect(await main([repo, "--machine"], deps())).toBe(2);
    expect(await main([repo, "--machine", "ghost"], deps())).toBe(2);
    expect(await main([join(work, "empty")], deps())).toBe(2);
    writeManifest("second");
    expect(await main([repo], deps())).toBe(2);
    expect(await main([repo, "--machine", "second"], deps())).toBe(0);
    writeFileSync(join(repo, "machines", "second", "slaude.json"), '{"plugins":[{"nope":1}]}');
    expect(await main([repo, "--machine", "second"], deps())).toBe(2);
    expect(await main([repo, "--machine", "main"], { ...deps(), resolveRef: () => { throw new Error("offline"); } })).toBe(3);
  });

  test("source entries and plain refs are locked; a repeated ref resolves once", () => {
    let calls = 0;
    const lock = buildLock({
      manifest: {
        plugins: [{ marketplace: "github:o/m", plugin: "a", ref: "v1" }, { marketplace: "github:o/m", plugin: "b", ref: "v1" }],
        skills: [{ source: "o/s/one@v2" }, { slug: "local" }],
        knowledge: [{ label: "k", git: "github:o/k", ref: "v3", path: "docs" }, { label: "local-kb" }],
      },
      prior: null,
      update: false,
      resolve: () => { calls++; return "a".repeat(40); },
    });
    expect(Object.keys(lock.marketplaces["github:o/m@v1"]!.plugins)).toEqual(["a", "b"]);
    expect(lock.skills.one).toEqual({ git: "github:o/s", ref: "v2", sha: "a".repeat(40), path: "one" });
    expect(lock.knowledge.k).toEqual({ git: "github:o/k", ref: "v3", sha: "a".repeat(40), path: "docs" });
    expect(calls).toBe(3);
  });
});

describe("lock shape shared with the agents-repo fixture", () => {
  test("lockfileV2Schema parses the fixture lock and slaude lock writes the same shape", async () => {
    const { lockfileV2Schema } = await import("../../src/config/manifest-schema");
    const fixture = join(import.meta.dir, "..", "fixtures", "agents-repo");
    const parsed = lockfileV2Schema.parse(JSON.parse(readFileSync(join(fixture, "machines", "main", "slaude.lock"), "utf8")));
    expect(parsed.version).toBe(2);
    // The fixture's manifest is empty: locking it writes the fixture's keys, with a real hash.
    mkdirSync(join(repo, "machines", "fx"), { recursive: true });
    writeFileSync(join(repo, "machines", "fx", "slaude.json"), readFileSync(join(fixture, "machines", "main", "slaude.json")));
    expect(await main([repo, "--machine", "fx"], deps())).toBe(0);
    const written = readLock("fx");
    expect(Object.keys(written).sort()).toEqual(Object.keys(parsed).sort());
    expect(written.marketplaces).toEqual(parsed.marketplaces);
    expect(written.manifest_sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});
