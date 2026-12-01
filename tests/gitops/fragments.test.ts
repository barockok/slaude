import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { includeFragments, readFragments, unusedFragmentWarnings } from "../../src/gitops/fragments";
import { readLayout } from "../../src/gitops/layout";
import { resolveStage } from "../../src/gitops/resolve";
import { parseAgentYaml } from "../../src/persona/agent-def";
import { cleanupFixtureCopies, copyFixture } from "../helpers/agents-repo";

afterEach(cleanupFixtureCopies);

/** The fixture without ana's stages folder (stage patches are a later step). */
function repo(): string {
  const dir = copyFixture("agents-repo");
  rmSync(join(dir, "personas", "ana", "stages"), { recursive: true });
  return dir;
}
const frag = (dir: string, name: string, text: string) => {
  mkdirSync(join(dir, "fragments"), { recursive: true });
  writeFileSync(join(dir, "fragments", `${name}.md`), text);
};
const setAna = (dir: string, include: string) => {
  const f = join(dir, "personas", "ana", "agent.yaml");
  writeFileSync(f, readFileSync(f, "utf8").replace("soulInclude: [conduct]", include));
};
const resolveAna = (dir: string) => resolveStage(dir, readLayout(dir), "uat").personas.find((p) => p.name === "ana")!;

describe("the fixture's ana persona", () => {
  test("resolves to a flat agent.yaml the runtime parser accepts", () => {
    const dir = repo();
    const ana = resolveAna(dir);
    expect(ana.included).toEqual(["conduct"]);
    const doc = parse(ana.agentYaml) as Record<string, unknown>;
    expect("soulInclude" in doc).toBe(false);
    const conduct = readFileSync(join(dir, "fragments", "conduct.md"), "utf8").trimEnd();
    expect(doc.soul).toBe(`# Persona\n\n## Identity\n- Name: Ana\n- Voice: friendly and brief\n\n${conduct}\n`);
    expect(() => parseAgentYaml("ana", ana.agentYaml)).not.toThrow();
  });
});

describe("includeFragments", () => {
  const f = new Map([["a", "A text\n\n"], ["b", "B text"]]);
  test("authored soul, then each fragment in listed order, separated by a blank line, one final newline", () => {
    expect(includeFragments("p", "soul  \n\n", ["b", "a"], f)).toBe("soul\n\nB text\n\nA text\n");
  });
  test("an empty list only normalises the ending", () => {
    expect(includeFragments("p", "soul\n\n", [], f)).toBe("soul\n");
  });
  test("a duplicate include is refused", () => {
    expect(() => includeFragments("p", "s", ["a", "a"], f)).toThrow("persona 'p': soulInclude lists 'a' twice");
  });
  test("an unknown fragment is refused", () => {
    expect(() => includeFragments("p", "s", ["zzz"], f)).toThrow("persona 'p': soulInclude names fragment 'zzz', but this repository has no fragments/zzz.md");
  });
  test("a path-traversal or malformed name is refused before any file is read", () => {
    for (const bad of ["../secrets", "a/b", "A", "", "a.md", 7, null]) {
      expect(() => includeFragments("p", "s", [bad], f)).toThrow("persona 'p': soulInclude entries are fragment names matching");
    }
  });
  test("a non-list and a non-string soul are refused", () => {
    expect(() => includeFragments("p", "s", "a", f)).toThrow("persona 'p': soulInclude must be a list of fragment names");
    expect(() => includeFragments("p", undefined, ["a"], f)).toThrow("persona 'p': soul must be a string to use soulInclude");
  });
});

describe("readFragments", () => {
  test("no fragments folder is an empty map", () => {
    const dir = repo();
    rmSync(join(dir, "fragments"), { recursive: true });
    expect(readFragments(dir).size).toBe(0);
  });
  test("an empty fragment is refused, whitespace only too", () => {
    const dir = repo();
    frag(dir, "blank", " \n\n");
    expect(() => readFragments(dir)).toThrow("fragment 'blank': is empty");
  });
  test("a fragment ending inside an open code fence is refused", () => {
    const dir = repo();
    frag(dir, "fenced", "text\n```\ncode\n");
    expect(() => readFragments(dir)).toThrow("fragment 'fenced': ends inside an open code fence");
  });
  test("a fragment over 65,536 bytes is refused", () => {
    const dir = repo();
    frag(dir, "big", "x".repeat(65537));
    expect(() => readFragments(dir)).toThrow("fragment 'big': is larger than 65536 bytes");
  });
  test("other files, bad names and folders are ignored; no nesting", () => {
    const dir = repo();
    frag(dir, "ok", "fine");
    writeFileSync(join(dir, "fragments", "notes.txt"), "");
    writeFileSync(join(dir, "fragments", "Bad_Name.md"), "");
    mkdirSync(join(dir, "fragments", "dir.md"));
    expect([...readFragments(dir).keys()]).toEqual(["conduct", "ok"]);
  });
});

describe("resolveStage with fragments", () => {
  test("an include order different from file order is kept", () => {
    const dir = repo();
    frag(dir, "alpha", "ALPHA");
    setAna(dir, "soulInclude: [alpha, conduct]");
    const soul = (parse(resolveAna(dir).agentYaml) as { soul: string }).soul;
    expect(soul.indexOf("ALPHA")).toBeLessThan(soul.indexOf("## Conduct"));
    expect(resolveAna(dir).included).toEqual(["alpha", "conduct"]);
  });
  test("a fragment no persona includes is a warning", () => {
    const dir = repo();
    frag(dir, "spare", "x");
    expect(resolveStage(dir, readLayout(dir), "uat").warnings).toEqual(["fragment 'spare' is not included by any persona"]);
    expect(unusedFragmentWarnings(new Map([["a", "x"]]), new Set(["a"]))).toEqual([]);
  });
  test("the fixture resolves with no warnings", () => {
    const dir = repo();
    expect(resolveStage(dir, readLayout(dir), "uat").warnings).toEqual([]);
  });
  test("a missing fragment names the persona", () => {
    const dir = repo();
    setAna(dir, "soulInclude: [nope]");
    expect(() => resolveAna(dir)).toThrow("persona 'ana': soulInclude names fragment 'nope', but this repository has no fragments/nope.md");
  });
  test("a path-traversal name is refused", () => {
    const dir = repo();
    setAna(dir, 'soulInclude: ["../../etc/passwd"]');
    expect(() => resolveAna(dir)).toThrow("soulInclude entries are fragment names");
  });
  test("a duplicate include is refused", () => {
    const dir = repo();
    setAna(dir, "soulInclude: [conduct, conduct]");
    expect(() => resolveAna(dir)).toThrow("persona 'ana': soulInclude lists 'conduct' twice");
  });
});
