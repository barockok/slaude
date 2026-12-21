import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeRepo } from "../install/helpers";

let work: string;
let home: string;
let kbUrl: string;

function run(args: string[]) {
  return spawnSync("bun", ["src/cli/install.ts", ...args], {
    cwd: join(import.meta.dir, "..", ".."),
    env: { ...process.env, SLAUDE_HOME: home },
    encoding: "utf8",
  });
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "install-skipkb-"));
  home = join(work, "home");
  mkdirSync(home, { recursive: true });
  kbUrl = makeRepo(work, "kb", { "wiki/README.md": "# KB\n" }).url;
  writeFileSync(join(home, "slaude.json"), JSON.stringify({ version: 1, plugins: [], skills: [], knowledge: [{ label: "docs", git: kbUrl, track: "main", path: "wiki" }] }));
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

describe("install --skip-knowledge", () => {
  test("clones no KB", () => {
    const r = run(["--skip-knowledge"]);
    expect(r.status).toBe(0);
    expect(existsSync(join(home, "knowledge", "docs"))).toBe(false);
  });

  test("without the flag the KB is installed as before", () => {
    expect(run([]).status).toBe(0);
    expect(existsSync(join(home, "knowledge", "docs", "README.md"))).toBe(true);
  });
});
