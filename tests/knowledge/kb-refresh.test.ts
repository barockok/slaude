import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { whileClosing } from "../../src/knowledge/brain-work";
import { declaredKbs, kbRefreshRunning, readKbState, refreshKbs, safeGitError, type KbRefreshResult } from "../../src/knowledge/kb-refresh";

const git = (cwd: string, ...a: string[]) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

let root: string;
let home: string;
let origin: string;
let work: string;
let imports: string[];
let logs: string[];

function commit(file: string, text: string): void {
  writeFileSync(join(work, "wiki", file), text);
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", `change ${file}`);
  git(work, "push", "-q", "origin", "main");
}

const opts = (extra: Record<string, unknown> = {}) => ({
  home,
  log: (l: string) => logs.push(l),
  importKb: async (kb: { label: string }) => void imports.push(kb.label),
  listOnDisk: () => [],
  ...extra,
});

async function ran(extra: Record<string, unknown> = {}): Promise<KbRefreshResult[]> {
  const r = await refreshKbs(opts(extra));
  if (r.status !== "ran") throw new Error("not ran");
  return r.results;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "kb-refresh-"));
  home = join(root, "home");
  origin = join(root, "origin.git");
  work = join(root, "work");
  mkdirSync(home, { recursive: true });
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "clone", "-q", origin, work);
  git(work, "checkout", "-q", "-b", "main");
  mkdirSync(join(work, "wiki"), { recursive: true });
  writeFileSync(join(work, "wiki", "README.md"), "# Wiki\n");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "init");
  git(work, "push", "-q", "-u", "origin", "main");
  writeFileSync(join(home, "slaude.json"), JSON.stringify({ knowledge: [{ label: "docs", git: origin, track: "main", path: "wiki" }] }));
  imports = [];
  logs = [];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("refreshKbs", () => {
  test("a missing KB is cloned and imported", async () => {
    const [r] = await ran();
    expect(r!.outcome).toBe("cloned");
    expect(r!.from).toBeNull();
    expect(existsSync(join(home, "knowledge", "docs", "README.md"))).toBe(true);
    expect(imports).toEqual(["docs"]);
    expect(logs[0]).toMatch(/^\[kb\] kb=docs from=none to=[0-9a-f]{7} outcome=cloned$/);
  });

  test("unchanged remote is not imported again; a new commit is", async () => {
    await ran();
    imports.length = 0;
    expect((await ran())[0]!.outcome).toBe("unchanged");
    expect(imports).toEqual([]);
    commit("a.md", "# A\n");
    const [r] = await ran();
    expect(r!.outcome).toBe("imported");
    expect(r!.from).not.toBe(r!.to);
    expect(readFileSync(join(home, "knowledge", "docs", "a.md"), "utf8")).toBe("# A\n");
    expect(imports).toEqual(["docs"]);
    expect(readKbState(home).docs!.commit).toBe(r!.to);
  });

  test("force imports an unchanged KB", async () => {
    await ran();
    imports.length = 0;
    expect((await ran({ force: true }))[0]!.outcome).toBe("imported");
    expect(imports).toEqual(["docs"]);
  });

  test("a failing remote leaves the old copy and records the error", async () => {
    await ran();
    imports.length = 0;
    rmSync(origin, { recursive: true, force: true });
    const [r] = await ran();
    expect(r!.outcome).toBe("failed");
    expect(r!.error).toBeTruthy();
    expect(existsSync(join(home, "knowledge", "docs", "README.md"))).toBe(true);
    expect(imports).toEqual([]);
    expect(readKbState(home).docs!.outcome).toBe("failed");
    expect(logs.at(-1)).toContain("outcome=failed error=");
  });

  test("a failed import keeps the old commit recorded so the next run retries", async () => {
    await ran();
    const before = readKbState(home).docs!.commit;
    commit("b.md", "# B\n");
    const [r] = await ran({ importKb: async () => { throw new Error("brain down"); } });
    expect(r!.outcome).toBe("failed");
    expect(readKbState(home).docs!.commit).toBe(before);
    expect((await ran())[0]!.outcome).toBe("imported");
  });

  test("onlyMissing leaves a KB on disk alone", async () => {
    await ran();
    imports.length = 0;
    commit("c.md", "# C\n");
    expect(await ran({ onlyMissing: true })).toEqual([]);
    expect(existsSync(join(home, "knowledge", "docs", "c.md"))).toBe(false);
  });

  test("labels limit the run", async () => {
    expect(await ran({ labels: ["other"] })).toEqual([]);
  });

  test("a second caller while one runs gets already-running", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const first = refreshKbs(opts({ importKb: async () => void (await gate) }));
    expect(kbRefreshRunning()).toBe(true);
    expect(await refreshKbs(opts())).toEqual({ status: "already-running" });
    release();
    await first;
    expect(kbRefreshRunning()).toBe(false);
  });

  test("a KB the manifest does not declare is imported without a fetch", async () => {
    const dir = join(root, "local");
    mkdirSync(dir);
    const [, r] = await ran({ listOnDisk: () => [{ label: "local", path: dir }] });
    expect(r!.label).toBe("local");
    expect(r!.outcome).toBe("imported");
  });
});

describe("safeGitError", () => {
  test("hides credentials in URLs", () => {
    const out = safeGitError(new Error("fatal: unable to access 'https://user:s3cret@example.com/org/repo.git/'"));
    expect(out).not.toContain("s3cret");
    expect(out).not.toContain("\n");
  });
});

describe("refreshKbs edge cases", () => {
  const writeLock = (sha: string) =>
    writeFileSync(
      join(home, "slaude.lock"),
      JSON.stringify({ version: 1, generated_at: "2026-01-01T00:00:00Z", marketplaces: {}, skills: {}, knowledge: { docs: { git: origin, ref: "main", sha, path: "wiki" } } }),
    );

  test("an unreadable or invalid manifest declares nothing", async () => {
    writeFileSync(join(home, "slaude.json"), "{ not json");
    expect(await ran()).toEqual([]);
    expect(declaredKbs(home)).toEqual([]);
  });

  test("a knowledge entry with no git source is skipped", async () => {
    writeFileSync(join(home, "slaude.json"), JSON.stringify({ knowledge: [{ label: "local-only" }] }));
    expect(declaredKbs(home)).toEqual([]);
    expect(await ran()).toEqual([]);
  });

  test("before the first refresh the lock's commit is the starting point, and an on-disk KB is imported once", async () => {
    await ran();
    const sha = readKbState(home).docs!.commit!;
    rmSync(join(home, "kb-refresh.json"));
    imports.length = 0;
    writeLock(sha);
    const [r] = await ran();
    expect(r!.from).toBe(sha);
    expect(r!.to).toBe(sha);
    expect(r!.outcome).toBe("imported");
    expect(imports).toEqual(["docs"]);
    expect((await ran())[0]!.outcome).toBe("unchanged");
  });

  test("an unreadable lock gives no starting commit, so the KB is fetched again", async () => {
    await ran();
    rmSync(join(home, "kb-refresh.json"));
    writeFileSync(join(home, "slaude.lock"), "garbage");
    const [r] = await ran();
    expect(r!.from).toBeNull();
    expect(r!.outcome).toBe("imported");
    expect(r!.to).toMatch(/^[0-9a-f]{40}$/);
  });

  test("a failing ls-remote fails that KB and keeps its copy", async () => {
    await ran();
    const [r] = await ran({ resolveRemote: () => { throw new Error("fatal: could not read from https://u:tok123@example.com/org/repo.git"); } });
    expect(r!.outcome).toBe("failed");
    expect(r!.error).not.toContain("tok123");
    expect(existsSync(join(home, "knowledge", "docs", "README.md"))).toBe(true);
  });

  test("a failing clone of a missing KB leaves nothing on disk", async () => {
    const [r] = await ran({ clone: () => { throw new Error("clone refused"); } });
    expect(r!.outcome).toBe("failed");
    expect(r!.error).toContain("clone refused");
    expect(existsSync(join(home, "knowledge", "docs"))).toBe(false);
    expect(readKbState(home).docs!.commit).toBeNull();
  });

  test("a path missing from the repository fails and keeps the old copy", async () => {
    await ran();
    commit("d.md", "# D\n");
    writeFileSync(join(home, "slaude.json"), JSON.stringify({ knowledge: [{ label: "docs", git: origin, track: "main", path: "nope" }] }));
    const [r] = await ran();
    expect(r!.outcome).toBe("failed");
    expect(r!.error).toContain('path "nope" not found');
    expect(existsSync(join(home, "knowledge", "docs", "README.md"))).toBe(true);
    expect(existsSync(join(home, "knowledge", "docs", "d.md"))).toBe(false);
  });

  test("a swap that fails after the old copy moved puts the old copy back", async () => {
    await ran();
    commit("e.md", "# E\n");
    const real = fs.renameSync;
    const spy = spyOn(fs, "renameSync").mockImplementation(((from: string, to: string) => {
      if (String(from).includes("slaude-kb-new-")) throw new Error("rename failed");
      return real(from, to);
    }) as typeof fs.renameSync);
    try {
      const [r] = await ran();
      expect(r!.outcome).toBe("failed");
      expect(r!.error).toContain("rename failed");
    } finally {
      spy.mockRestore();
    }
    expect(readFileSync(join(home, "knowledge", "docs", "README.md"), "utf8")).toBe("# Wiki\n");
    expect(existsSync(join(home, "knowledge", "docs", "e.md"))).toBe(false);
  });

  test("a state file that cannot be read or written does not fail the refresh", async () => {
    mkdirSync(join(home, "kb-refresh.json"));
    expect(readKbState(home)).toEqual({});
    const [r] = await ran();
    expect(r!.outcome).toBe("cloned");
    expect(logs.at(-1)).toContain("outcome=cloned");
  });

  test("a close in progress stops the run before the next KB", async () => {
    const r = await whileClosing(() => refreshKbs(opts({ listOnDisk: () => [{ label: "local", path: root }] })));
    expect(r).toEqual({ status: "ran", results: [] });
    expect(imports).toEqual([]);
    expect(existsSync(join(home, "knowledge", "docs"))).toBe(false);
  });

  test("a close in progress stops before undeclared KBs too", async () => {
    await ran();
    imports.length = 0;
    // Close starts once the declared KB is done: the first import flips it.
    let closing!: () => void;
    const hold = new Promise<void>((r) => (closing = r));
    const run = whileClosing(async () => {
      await hold;
      return refreshKbs(opts({ labels: ["local"], listOnDisk: () => [{ label: "local", path: root }] }));
    });
    closing();
    expect(await run).toEqual({ status: "ran", results: [] });
  });

  test("an undeclared KB whose import fails is reported and recorded", async () => {
    const results = await ran({
      listOnDisk: () => [{ label: "local", path: root }],
      importKb: async (kb: { label: string }) => { if (kb.label === "local") throw new Error("boom"); },
    });
    const local = results.find((r) => r.label === "local")!;
    expect(local.outcome).toBe("failed");
    expect(local.error).toBe("boom");
    expect(readKbState(home).local!.error).toBe("boom");
    expect(logs.some((l) => l.startsWith("[kb] kb=local from=none to=none outcome=failed error="))).toBe(true);
  });

  test("an undeclared KB survives an unwritable state file", async () => {
    mkdirSync(join(home, "kb-refresh.json"));
    const results = await ran({ labels: ["local"], listOnDisk: () => [{ label: "local", path: root }] });
    expect(results).toEqual([{ label: "local", from: null, to: null, outcome: "imported" }]);
  });
});
