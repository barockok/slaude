import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as lockMain } from "../../src/cli/lock";
import { main as installMain } from "../../src/cli/install";
import { runInstall } from "../../src/install/apply";
import { installedTreeHash, readReceipt } from "../../src/install/receipt";
import { commit, git, makeRepo } from "./helpers";

let work: string;
let home: string;
let agents: string;
let market: { dir: string; url: string };
let skills: { dir: string; url: string };
let kb: { dir: string; url: string };
let out: string[];
let err: string[];
const io = () => ({ log: (m: string) => out.push(m), warn: (m: string) => err.push(m), error: (m: string) => err.push(m) });
const install = (extra: { frozen?: boolean; update?: boolean; check?: boolean } = {}) =>
  runInstall({ home, pluginConfig: join(home, ".claude"), ...extra, ...io() });
const machineLock = () => join(agents, "machines", "main", "slaude.lock");

function manifest() {
  return {
    plugins: [{ marketplace: market.url, plugin: "toolkit", ref: "main" }],
    skills: [{ git: skills.url, ref: "main", slug: "tidy", path: "tidy" }],
    knowledge: [{ label: "wiki", git: kb.url, track: "main" }],
  };
}
function lockedHome() {
  mkdirSync(join(agents, "machines", "main"), { recursive: true });
  writeFileSync(join(agents, "machines", "main", "slaude.json"), JSON.stringify(manifest()));
  writeFileSync(join(home, "slaude.json"), JSON.stringify(manifest()));
}

beforeEach(async () => {
  work = mkdtempSync(join(tmpdir(), "frozen-"));
  home = join(work, "home");
  agents = join(work, "agents");
  out = [];
  err = [];
  mkdirSync(home, { recursive: true });
  market = makeRepo(work, "market", {
    ".claude-plugin/marketplace.json": JSON.stringify({ name: "market", plugins: [{ name: "toolkit", source: "./toolkit", version: "1.0.0" }] }),
    "toolkit/.mcp.json": "{}",
    "toolkit/v.txt": "one",
  });
  skills = makeRepo(work, "skills", { "tidy/SKILL.md": "---\nname: tidy\n---\none" });
  kb = makeRepo(work, "kb", { "wiki/README.md": "one" });
  lockedHome();
  expect(await lockMain([agents], io())).toBe(0);
  writeFileSync(join(home, "slaude.lock"), readFileSync(machineLock(), "utf8"));
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

const pluginFile = () => join(home, ".claude", "plugins", "cache", "market", "toolkit", "1.0.0", "v.txt");

describe("install --frozen with a version 2 lock", () => {
  test("installs the locked commit after the ref moved, and never rewrites the lock", async () => {
    const locked = readFileSync(machineLock(), "utf8");
    commit(market.dir, { "toolkit/v.txt": "two" });
    commit(skills.dir, { "tidy/SKILL.md": "---\nname: tidy\n---\ntwo" });
    commit(kb.dir, { "wiki/README.md": "two" });
    expect(await install({ frozen: true })).toBe(0);
    expect(readFileSync(pluginFile(), "utf8")).toBe("one");
    expect(readFileSync(join(home, "skills", "tidy", "SKILL.md"), "utf8")).toContain("one");
    // knowledge follows track, so it is not frozen
    expect(readFileSync(join(home, "knowledge", "wiki", "README.md"), "utf8")).toBe("two");
    expect(readFileSync(join(home, "slaude.lock"), "utf8")).toBe(locked);
  });

  test("a rewritten history exits 3 with the resolved and pinned SHAs", async () => {
    const pinned = JSON.parse(readFileSync(join(home, "slaude.lock"), "utf8")).marketplaces[`${market.url}@main`].sha as string;
    git(market.dir, "commit", "--amend", "-q", "-m", "rewritten", "--date=2001-01-01T00:00:00");
    git(market.dir, "reflog", "expire", "--expire=now", "--all");
    git(market.dir, "gc", "-q", "--prune=now");
    expect(await install({ frozen: true })).toBe(3);
    const now = git(market.dir, "rev-parse", "HEAD").slice(0, 7);
    expect(err.join("\n")).toContain(`--frozen: plugin toolkit resolved to ${now}, slaude.lock pins ${pinned.slice(0, 7)}`);
  });

  test("a rewritten skill history exits 3", async () => {
    git(skills.dir, "commit", "--amend", "-q", "-m", "rewritten", "--date=2001-01-01T00:00:00");
    git(skills.dir, "reflog", "expire", "--expire=now", "--all");
    git(skills.dir, "gc", "-q", "--prune=now");
    expect(await install({ frozen: true })).toBe(3);
    expect(err.join("\n")).toMatch(/--frozen: skill tidy resolved to [0-9a-f]{7}, slaude.lock pins [0-9a-f]{7}/);
  });

  test("a manifest changed after locking, or an entry missing, exits 3", async () => {
    writeFileSync(join(home, "slaude.json"), JSON.stringify({ ...manifest(), knowledge: [] }));
    expect(await install({ frozen: true })).toBe(3);
    expect(err.join("\n")).toContain("manifest_sha256");
    const m = { ...manifest(), skills: [...manifest().skills, { git: skills.url, ref: "main", slug: "other", path: "tidy" }] };
    writeFileSync(join(home, "slaude.json"), JSON.stringify(m));
    expect(await install({ frozen: true })).toBe(3);
    expect(err.join("\n")).toContain("not in slaude.lock");
  });

  test("a plain install with a version 2 lock follows refs and leaves the lock", async () => {
    const locked = readFileSync(machineLock(), "utf8");
    commit(market.dir, { "toolkit/v.txt": "two" });
    expect(await install()).toBe(0);
    expect(readFileSync(pluginFile(), "utf8")).toBe("two");
    expect(readFileSync(join(home, "slaude.lock"), "utf8")).toBe(locked);
    expect(out.join("\n")).toContain("version 2");
    expect(await install({ update: true })).toBe(0);
    expect(readFileSync(join(home, "slaude.lock"), "utf8")).toBe(locked);
  });

  test("--check reads the lock and its manifest hash", async () => {
    expect(await install({ check: true })).toBe(0);
    writeFileSync(join(home, "slaude.json"), JSON.stringify({ ...manifest(), knowledge: [] }));
    expect(await install({ check: true })).toBe(1);
  });

  test("the receipt records the SHA and the tree hash of each plugin and skill", async () => {
    expect(await install({ frozen: true })).toBe(0);
    const r = readReceipt(home);
    const lock = JSON.parse(readFileSync(join(home, "slaude.lock"), "utf8"));
    expect(r.plugins["toolkit@market"]!.sha).toBe(lock.marketplaces[`${market.url}@main`].sha);
    expect(r.plugins["toolkit@market"]!.treeHash).toBe(installedTreeHash(r.plugins["toolkit@market"]!.path));
    expect(r.skills.tidy!.sha).toBe(lock.skills.tidy.sha);
    const before = r.skills.tidy!.treeHash;
    writeFileSync(join(home, "skills", "tidy", "SKILL.md"), "edited");
    expect(installedTreeHash(join(home, "skills", "tidy"))).not.toBe(before);
  });
});

describe("version 1 lock", () => {
  test("--frozen warns, follows the ref and rewrites the lock as before", async () => {
    rmSync(join(home, "slaude.lock"));
    expect(await install()).toBe(0);
    expect(JSON.parse(readFileSync(join(home, "slaude.lock"), "utf8")).version).toBe(1);
    commit(market.dir, { "toolkit/v.txt": "two" });
    out = [];
    err = [];
    expect(await install({ frozen: true })).toBe(0);
    expect(err.join("\n")).toContain("slaude.lock is version 1, so --frozen does not pin; run slaude lock");
    expect(readFileSync(pluginFile(), "utf8")).toBe("two");
  });

  test("--frozen still exits 3 when an entry is missing from a version 1 lock", async () => {
    writeFileSync(join(home, "slaude.lock"), JSON.stringify({ version: 1, generated_at: "2026-05-21T00:00:00Z" }));
    expect(await install({ frozen: true })).toBe(3);
  });

  test("a reinstall skips an unchanged skill and an unreadable lock warns", async () => {
    rmSync(join(home, "slaude.lock"));
    await install();
    out = [];
    expect(await install()).toBe(0);
    expect(out.join("\n")).toContain("skipped");
    writeFileSync(join(home, "slaude.lock"), "{bad");
    expect(await install()).toBe(0);
    expect(err.join("\n")).toContain("unreadable lockfile");
  });
});

describe("install edge cases", () => {
  test("no manifest, invalid manifest, missing plugin, no marketplace.json", async () => {
    rmSync(join(home, "slaude.json"));
    expect(await install()).toBe(0);
    writeFileSync(join(home, "slaude.json"), "{bad");
    expect(await install()).toBe(2);
    writeFileSync(join(home, "slaude.json"), JSON.stringify({ plugins: [{ marketplace: market.url, plugin: "ghost", ref: "main" }] }));
    expect(await install()).toBe(4);
    const bare = makeRepo(work, "bare", { "x.txt": "1" });
    writeFileSync(join(home, "slaude.json"), JSON.stringify({ plugins: [{ marketplace: bare.url, plugin: "p", ref: "main" }] }));
    expect(await install()).toBe(4);
    const bad = makeRepo(work, "badmp", { "marketplace.json": "{nope" });
    writeFileSync(join(home, "slaude.json"), JSON.stringify({ plugins: [{ marketplace: bad.url, plugin: "p", ref: "main" }] }));
    expect(await install()).toBe(4);
    writeFileSync(join(home, "slaude.json"), JSON.stringify({ plugins: [{ marketplace: `${market.url}-missing`, plugin: "p", ref: "main" }] }));
    expect(await install()).toBe(3);
  });

  test("skills: local, builtin name, missing path, no SKILL.md; knowledge missing path and no index", async () => {
    writeFileSync(
      join(home, "slaude.json"),
      JSON.stringify({
        skills: [
          { slug: "local" },
          { git: skills.url, ref: "main", slug: "tidy", path: "missing" },
          { git: skills.url, ref: "main", slug: "bare", path: "tidy/.." },
        ],
        knowledge: [{ label: "local" }, { label: "wiki", git: kb.url, ref: "main", path: "nope" }, { label: "empty", git: kb.url, ref: "main", path: "wiki/.." }],
      }),
    );
    expect(await install()).toBe(0);
    expect(err.join("\n")).toContain('skill "tidy" path "missing" not found');
    expect(err.join("\n")).toContain('knowledge "wiki" path "nope" not found');
    expect(err.join("\n")).toContain("no README.md or index.md");
    expect(err.join("\n")).toContain("no SKILL.md");
  });

  test("a skill or knowledge clone that fails exits 3", async () => {
    writeFileSync(join(home, "slaude.json"), JSON.stringify({ skills: [{ git: `${skills.url}-gone`, ref: "main", slug: "x" }] }));
    expect(await install()).toBe(3);
    writeFileSync(join(home, "slaude.json"), JSON.stringify({ knowledge: [{ label: "k", git: `${kb.url}-gone`, ref: "main" }] }));
    expect(await install()).toBe(3);
    expect(err.join("\n")).toContain("git clone failed for knowledge k");
  });

  test("the CLI wrapper: --plugin-root needs a directory, SLAUDE_PLUGIN_ROOT and the default", async () => {
    const e: string[] = [];
    expect(await installMain(["--plugin-root"], { home, error: (m) => e.push(m) })).toBe(2);
    expect(await installMain(["--plugin-root", "--frozen"], { home, error: (m) => e.push(m) })).toBe(2);
    rmSync(join(home, "slaude.lock"));
    const root = join(work, "root");
    expect(await installMain([], { home, env: { SLAUDE_PLUGIN_ROOT: root } })).toBe(0);
    expect(existsSync(join(root, "plugins", "installed_plugins.json"))).toBe(true);
    expect(await installMain(["--plugin-root", join(work, "r2")], { home })).toBe(0);
    expect(await installMain([], { home, env: {} })).toBe(0);
    expect(existsSync(join(home, ".claude", "plugins", "installed_plugins.json"))).toBe(true);
  });
});
