import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson, listFiles, sha256Hex, treeHash } from "../../src/gitops/canonical";

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "slaude-canon-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("canonicalJson", () => {
  test("keys are sorted at every level, two spaces, a trailing newline", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } })).toBe(
      '{\n  "a": {\n    "c": null,\n    "d": [\n      3,\n      {\n        "y": 2,\n        "z": 1\n      }\n    ]\n  },\n  "b": 1\n}\n',
    );
  });

  test("key order of the input does not change the output", () => {
    expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }));
  });

  test("scalars and an undefined member", () => {
    expect(canonicalJson("x")).toBe('"x"\n');
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{\n  "b": 1\n}\n');
  });
});

describe("sha256Hex", () => {
  test("hashes a string and bytes alike", () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex(new TextEncoder().encode("abc"))).toBe(sha256Hex("abc"));
  });
});

function tree(): string {
  const root = tmp();
  mkdirSync(join(root, "b", "deep"), { recursive: true });
  mkdirSync(join(root, ".hidden"));
  writeFileSync(join(root, "b", "deep", "x.txt"), "x");
  writeFileSync(join(root, "a.txt"), "a");
  writeFileSync(join(root, "B.txt"), "B");
  writeFileSync(join(root, ".dot"), "secret");
  writeFileSync(join(root, ".hidden", "y"), "y");
  return root;
}

describe("listFiles", () => {
  test("regular files, POSIX paths, byte order, dot names skipped", () => {
    const entries = listFiles(tree());
    expect(entries.map((e) => e.path)).toEqual(["B.txt", "a.txt", "b/deep/x.txt"]);
    expect(entries[0]).toEqual({ path: "B.txt", sha256: sha256Hex("B"), mode: "-" });
  });

  test("an exec bit is reported", () => {
    const root = tree();
    chmodSync(join(root, "a.txt"), 0o755);
    expect(listFiles(root).find((e) => e.path === "a.txt")!.mode).toBe("x");
  });

  test("a symlink throws with its path", () => {
    const root = tree();
    symlinkSync(join(root, "a.txt"), join(root, "link"));
    expect(() => listFiles(root)).toThrow("link: symlinks are not allowed in an agents repository");
  });

  test("a symlink in a subdirectory is named by its relative path", () => {
    const root = tree();
    symlinkSync("../a.txt", join(root, "b", "link"));
    expect(() => listFiles(root)).toThrow("b/link: symlinks are not allowed in an agents repository");
  });

  test("a missing root is an empty list", () => {
    expect(listFiles(join(tmp(), "none"))).toEqual([]);
  });
});

describe("treeHash", () => {
  test("is sha256: plus 64 hex and depends on the prefix", () => {
    const e = listFiles(tree());
    expect(treeHash("p", e)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(treeHash("p", e)).not.toBe(treeHash("q", e));
  });

  test("matches the documented line format", () => {
    const e = [{ path: "a", sha256: "1".repeat(64), mode: "-" as const }];
    expect(treeHash("pre", e)).toBe(`sha256:${sha256Hex(`pre\n${"1".repeat(64)} - a\n`)}`);
  });

  test("the order of the entries does not matter", () => {
    const e = listFiles(tree());
    expect(treeHash("p", [...e].reverse())).toBe(treeHash("p", e));
  });

  test("mtime does not change the hash", () => {
    const root = tree();
    const before = treeHash("p", listFiles(root));
    utimesSync(join(root, "a.txt"), new Date(2001, 1, 1), new Date(2002, 2, 2));
    expect(treeHash("p", listFiles(root))).toBe(before);
  });

  test("an exec bit changes the hash", () => {
    const root = tree();
    const before = treeHash("p", listFiles(root));
    chmodSync(join(root, "a.txt"), 0o755);
    expect(treeHash("p", listFiles(root))).not.toBe(before);
  });

  test("a changed byte changes the hash", () => {
    const root = tree();
    const before = treeHash("p", listFiles(root));
    writeFileSync(join(root, "a.txt"), "A");
    expect(treeHash("p", listFiles(root))).not.toBe(before);
  });
});
