import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitClone, headSha, isSha, resolveRef, shortSha } from "../../src/install/git";
import { commit, makeRepo, git } from "./helpers";

let work: string;
beforeEach(() => { work = mkdtempSync(join(tmpdir(), "install-git-")); });
afterEach(() => rmSync(work, { recursive: true, force: true }));

describe("install git", () => {
  test("isSha and shortSha", () => {
    expect(isSha("a".repeat(40))).toBe(true);
    expect(isSha("main")).toBe(false);
    expect(shortSha("a".repeat(40))).toBe("aaaaaaa");
  });

  test("clones a branch, a tag and a sha; resolveRef agrees", () => {
    const { url, dir } = makeRepo(work, "r", { "a.txt": "1" });
    const first = headSha(dir);
    git(dir, "tag", "v1");
    commit(dir, { "a.txt": "2" });
    const second = headSha(dir);
    expect(resolveRef(url, "main")).toBe(second);
    expect(resolveRef(url, "v1")).toBe(first);
    expect(resolveRef(url, second)).toBe(second);
    expect(gitClone(url, "main", join(work, "c1"))).toBe(second);
    expect(gitClone(url, "v1", join(work, "c2"))).toBe(first);
    expect(gitClone(url, first, join(work, "c3"))).toBe(first);
  });

  test("resolveRef peels an annotated tag and reports a missing ref", () => {
    const { url, dir } = makeRepo(work, "r", { "a.txt": "1" });
    git(dir, "tag", "-a", "v2", "-m", "x");
    expect(resolveRef(url, "v2")).toBe(headSha(dir));
    expect(() => resolveRef(url, "nope")).toThrow("not found");
  });

  test("a url or ref git could read as an option is refused", () => {
    expect(() => gitClone("--upload-pack=touch x", "main", join(work, "c"))).toThrow("not a plain value");
    expect(() => gitClone("file:///x", "--branch", join(work, "c"))).toThrow("not a plain value");
    expect(() => resolveRef("-x", "main")).toThrow("not a plain value");
    expect(() => resolveRef("file:///x", "a\nb")).toThrow("not a plain value");
  });

  test("shell text in a ref never runs", () => {
    const { url } = makeRepo(work, "r", { "a.txt": "1" });
    const marker = join(work, "pwned");
    expect(() => gitClone(url, `main; touch ${marker}`, join(work, "c"))).toThrow();
    expect(() => gitClone(url, `$(touch ${marker})`, join(work, "c2"))).toThrow();
    expect(existsSync(marker)).toBe(false);
  });
});
