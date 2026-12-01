import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson } from "../../src/gitops/canonical";
import { type StageLock } from "../../src/gitops/stage-lock";
import {
  compareBuild,
  fetchLiveBuild,
  fieldText,
  type FetchFn,
  type LiveBuild,
  liveBuildFromHome,
  mismatchLines,
  pluginDrift,
  StatusUnreachable,
} from "../../src/gitops/status";
import { installedTreeHash, writeReceipt } from "../../src/install/receipt";

const H = (c: string) => `sha256:${c.repeat(64)}`;
const IMG = `registry.example/slaude@sha256:${"a".repeat(64)}`;
const lock = (over: Partial<StageLock> = {}): StageLock => ({
  version: 1,
  stage: "uat",
  mode: "disk",
  commit: "c".repeat(40),
  source: H("1"),
  bundle: H("2"),
  lock: H("3"),
  runtime: { version: "0.46.0", image: IMG },
  boxes: {},
  promotedFrom: null,
  ...over,
});
const live = (over: Partial<LiveBuild> = {}): LiveBuild => ({
  version: "0.46.0",
  image: IMG,
  stage: "uat",
  bundle: H("2"),
  source: H("1"),
  commit: "c".repeat(40),
  lock: H("3"),
  revision: null,
  ...over,
});
const failing = (f: ReturnType<typeof compareBuild>) => f.filter((x) => !x.ok).map((x) => x.name);

describe("compareBuild", () => {
  test("equal", () => expect(failing(compareBuild(lock(), live()))).toEqual([]));
  test.each([
    ["version", { version: "0.45.0" }],
    ["image", { image: `r@sha256:${"b".repeat(64)}` }],
    ["bundle", { bundle: H("9") }],
    ["lock", { lock: null }],
    ["source", { source: H("9") }],
    ["commit", { commit: "d".repeat(40) }],
  ] as const)("a differing %s is reported", (name, over) => {
    expect(failing(compareBuild(lock(), live(over)))).toEqual([name]);
  });
  test("an image absent on either side is not reported, and fails only with strict", () => {
    for (const [l, k] of [[live({ image: null }), lock()], [live(), lock({ runtime: { version: "0.46.0", image: null } })]] as const) {
      expect(failing(compareBuild(k, l))).toEqual([]);
      expect(failing(compareBuild(k, l, { strict: true }))).toEqual(["image"]);
    }
    expect(mismatchLines(compareBuild(lock(), live({ image: null }), { strict: true }))).toEqual(["image: live not reported, lock " + IMG]);
  });
  test("a process that reports no source or commit is not a mismatch", () => {
    expect(failing(compareBuild(lock(), live({ source: null, commit: null })))).toEqual([]);
  });
  test("a sync stage compares revision with commit and has no bundle", () => {
    const k = lock({ mode: "sync" });
    expect(compareBuild(k, live({ revision: "c".repeat(40), bundle: null })).map((f) => f.name)).toEqual(["version", "image", "revision", "lock"]);
    expect(failing(compareBuild(k, live({ revision: "c".repeat(40) })))).toEqual([]);
    expect(failing(compareBuild(k, live({ revision: "d".repeat(40) })))).toEqual(["revision"]);
  });
  test("mismatch lines name every field", () => {
    expect(mismatchLines(compareBuild(lock(), live({ version: "9", bundle: H("9") })))).toEqual([
      "version: live 9, lock 0.46.0",
      `bundle: live ${H("9")}, lock ${H("2")}`,
    ]);
    expect(fieldText(null)).toBe("not reported");
  });
});

describe("fetchLiveBuild", () => {
  const answer = (body: unknown, ok = true, status = 200): FetchFn => async () => ({ ok, status, json: async () => body });
  test("reads build and tolerates a trailing slash", async () => {
    let seen = "";
    const f: FetchFn = async (u) => ((seen = u), { ok: true, status: 200, json: async () => ({ status: "ok", build: { version: "1.2.3" } }) });
    const b = await fetchLiveBuild("http://x.test/", f);
    expect(seen).toBe("http://x.test/healthz");
    expect(b).toMatchObject({ version: "1.2.3", image: null, bundle: null });
  });
  test("unreachable, an HTTP error and a malformed answer are StatusUnreachable", async () => {
    await expect(fetchLiveBuild("http://x", async () => { throw new Error("ECONNREFUSED"); })).rejects.toThrow(/ECONNREFUSED/);
    await expect(fetchLiveBuild("http://x", answer({}, false, 503))).rejects.toThrow(/HTTP 503/);
    await expect(fetchLiveBuild("http://x", answer({ status: "ok" }))).rejects.toBeInstanceOf(StatusUnreachable);
    await expect(fetchLiveBuild("http://x", answer(null))).rejects.toThrow(/did not answer with a build report/);
    await expect(fetchLiveBuild("http://x", answer({ build: { version: 3 } }))).rejects.toThrow(/build report/);
    await expect(fetchLiveBuild("http://x", async () => ({ ok: true, status: 200, json: async () => { throw new Error("bad json"); } }))).rejects.toThrow(/bad json/);
  });
  test("the default fetch is the global one (unreachable port)", async () => {
    await expect(fetchLiveBuild("http://127.0.0.1:1", undefined, 2000)).rejects.toBeInstanceOf(StatusUnreachable);
  });
});

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});
const newHome = () => {
  const h = mkdtempSync(join(tmpdir(), "slaude-status-"));
  homes.push(h);
  return h;
};

describe("liveBuildFromHome", () => {
  test("a home with no bundle reports only what it can", () => {
    expect(liveBuildFromHome(newHome())).toMatchObject({ version: "unknown", bundle: null, lock: null, stage: null });
  });
  test("reads .bundle.json and hashes slaude.lock", () => {
    const h = newHome();
    writeFileSync(
      join(h, ".bundle.json"),
      canonicalJson({ version: 1, stage: "uat", mode: "disk", hash: H("2"), source: H("1"), commit: "c".repeat(40), slaude: "0.46.0", machine: null, defaultPersona: null, lock: null, personas: [], guardrails: [], files: [] }),
    );
    writeFileSync(join(h, "slaude.lock"), "{}");
    const b = liveBuildFromHome(h);
    expect(b).toMatchObject({ version: "0.46.0", stage: "uat", bundle: H("2"), source: H("1"), image: null });
    expect(b.lock).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});

describe("pluginDrift", () => {
  const SHA = "a".repeat(40);
  function install(h: string, dir: string, files: Record<string, string>) {
    const full = join(h, dir);
    mkdirSync(full, { recursive: true });
    for (const [n, c] of Object.entries(files)) writeFileSync(join(full, n), c);
    return { sha: SHA, treeHash: installedTreeHash(full), path: full };
  }
  function lockFile(h: string, plugins: string[], skills: string[], sha = SHA) {
    writeFileSync(
      join(h, "slaude.lock"),
      JSON.stringify({
        version: 2,
        manifest_sha256: "0".repeat(64),
        marketplaces: plugins.length ? { "market-a": { sha, plugins: Object.fromEntries(plugins.map((p) => [p, {}])) } } : {},
        skills: Object.fromEntries(skills.map((s) => [s, { git: "g", ref: "main", sha }])),
        knowledge: {},
      }),
    );
  }

  test("ok, missing, modified, unlocked, changed commit and a gone directory", () => {
    const h = newHome();
    const ok = install(h, "p/ok", { "a.txt": "1" });
    const mod = install(h, "p/mod", { "a.txt": "1" });
    const extra = install(h, "p/extra", { "a.txt": "1" });
    const skill = install(h, "s/one", { "SKILL.md": "x" });
    const gone = install(h, "p/gone", { "a.txt": "1" });
    const moved = install(h, "p/moved", { "a.txt": "1" });
    writeReceipt(h, {
      plugins: { "ok@market-a": ok, "mod@market-a": mod, "extra@market-a": extra, "gone@market-a": gone, "moved@market-a": { ...moved, sha: "b".repeat(40) } },
      skills: { one: skill, loose: skill },
    });
    writeFileSync(join(h, "p/mod/a.txt"), "edited");
    rmSync(join(h, "p/gone"), { recursive: true });
    lockFile(h, ["ok", "mod", "gone", "absent", "moved"], ["one", "unseen"]);
    const byId = Object.fromEntries(pluginDrift(h).map((r) => [r.id, r.status]));
    expect(byId).toEqual({
      "ok@market-a": "ok",
      "mod@market-a": "modified",
      "gone@market-a": "missing",
      absent: "missing",
      "moved@market-a": "modified",
      one: "ok",
      unseen: "missing",
      "extra@market-a": "unlocked",
      loose: "unlocked",
    });
  });

  test("no lock: everything installed is unlocked; no receipt and no lock: nothing", () => {
    const h = newHome();
    expect(pluginDrift(h)).toEqual([]);
    writeReceipt(h, { plugins: { "x@m": install(h, "x", { f: "1" }) }, skills: {} });
    expect(pluginDrift(h)).toEqual([{ id: "x@m", kind: "plugin", status: "unlocked" }]);
  });

  test("an unreadable lock throws; a version 1 lock is read", () => {
    const h = newHome();
    writeFileSync(join(h, "slaude.lock"), "{nope");
    expect(() => pluginDrift(h)).toThrow(/not a readable slaude.lock/);
    writeFileSync(join(h, "slaude.lock"), JSON.stringify({ version: 1, generated_at: "2026-01-01T00:00:00Z", marketplaces: {}, skills: { s: { git: "g", ref: "main", sha: SHA } }, knowledge: {} }));
    expect(pluginDrift(h)).toEqual([{ id: "s", kind: "skill", status: "missing" }]);
  });

  test("a directory whose files cannot be hashed is missing", () => {
    const h = newHome();
    const e = install(h, "p/f", { a: "1" });
    // a file where the directory was: the walk fails
    rmSync(join(h, "p/f"), { recursive: true });
    writeFileSync(join(h, "p/f"), "now a file");
    writeReceipt(h, { plugins: { "f@m": e }, skills: {} });
    lockFile(h, ["f"], []);
    expect(pluginDrift(h)).toEqual([{ id: "f@m", kind: "plugin", status: "missing" }]);
  });
});
