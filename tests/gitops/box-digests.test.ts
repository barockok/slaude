import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImageResolver } from "../../src/cli/box";
import {
  assertRealDigests,
  BoxDigestsFormatError,
  boxPromoteProblems,
  compareBoxDigests,
  compileStageBoxes,
  loadBoxDigests,
  parseBoxDigestsFile,
  StandInDigestError,
} from "../../src/gitops/box-digests";
import { readLayout } from "../../src/gitops/layout";
import { cleanupFixtureCopies, copyFixture } from "../helpers/agents-repo";

const D = (c: string) => `sha256:${c.repeat(64)}`;
const REPO = "registry.example/boxes";
const img = (name: string, c: string) => `${REPO}/${name}@${D(c)}`;
const REF = `registry.example/boxes/ruby-dev@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef`;
const dirs: string[] = [];
afterEach(() => {
  cleanupFixtureCopies();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "slaude-boxdig-"));
  dirs.push(d);
  return d;
};

function withBuildBox(): string {
  const repo = copyFixture("agents-repo-sync");
  mkdirSync(join(repo, "boxes", "py-dev"), { recursive: true });
  writeFileSync(join(repo, "boxes", "py-dev", "box.yaml"), "version: 1\nname: py-dev\nimage:\n  build: {}\ntier: gvisor\n");
  writeFileSync(join(repo, "boxes", "py-dev", "Dockerfile"), "FROM debian:bookworm-slim\n");
  return repo;
}
const resolver = (held: string | null): ImageResolver => ({ lookup: async () => held, build: async () => null });

describe("compileStageBoxes", () => {
  test("a stage with boxes: true gets one entry per box, image.ref as written", async () => {
    const repo = copyFixture("agents-repo-sync");
    expect(await compileStageBoxes(repo, readLayout(repo), "prod")).toEqual({ "ruby-dev": REF });
  });

  test("a stage without boxes, an unknown stage and a boxes stage with no box folder compile to nothing", async () => {
    const disk = copyFixture("agents-repo");
    expect(await compileStageBoxes(disk, readLayout(disk), "uat")).toEqual({});
    expect(await compileStageBoxes(disk, readLayout(disk), "nope")).toEqual({});
    const repo = copyFixture("agents-repo-sync");
    rmSync(join(repo, "boxes"), { recursive: true });
    expect(await compileStageBoxes(repo, readLayout(repo), "prod")).toEqual({});
  });

  test("a built image the registry holds resolves to its digest", async () => {
    const repo = withBuildBox();
    const got = await compileStageBoxes(repo, readLayout(repo), "prod", { resolver: resolver(D("a")), registry: REPO });
    expect(got["py-dev"]).toBe(img("py-dev", "a"));
  });

  test("a built image the registry lacks is a stand-in in check mode and is refused", async () => {
    const repo = withBuildBox();
    const p = compileStageBoxes(repo, readLayout(repo), "prod", { resolver: resolver(null), registry: REPO });
    await expect(p).rejects.toThrow(StandInDigestError);
    await expect(compileStageBoxes(repo, readLayout(repo), "prod", { resolver: resolver(null), registry: REPO })).rejects.toThrow(/box 'py-dev': the image digest is a stand-in for an image that was never pushed/);
  });
});

describe("assertRealDigests", () => {
  test("passes real digests through; the stand-in registry and digest prefix are both refused", () => {
    expect(assertRealDigests({ a: img("a", "1") })).toEqual({ a: img("a", "1") });
    expect(() => assertRealDigests({ a: `registry.invalid/x/a@${D("1")}` })).toThrow(StandInDigestError);
    expect(() => assertRealDigests({ a: `${REPO}/a@sha256:${"0".repeat(24)}${"1".repeat(40)}` })).toThrow(StandInDigestError);
  });
});

describe("boxPromoteProblems", () => {
  const l = { a: img("a", "1"), b: img("b", "2") };
  test("equal (also two empty maps) gives no problem", () => {
    expect(boxPromoteProblems("uat", "prod", l, { ...l })).toEqual([]);
    expect(boxPromoteProblems("uat", "prod", {}, {})).toEqual([]);
  });
  test("a differing digest, a box only in the lock and a box only compiled are each named", () => {
    const got = boxPromoteProblems("uat", "prod", l, { a: img("a", "9"), c: img("c", "3") });
    expect(got).toEqual([
      `box 'a': stage 'prod' compiles to ${img("a", "9")}, stages/uat.lock has ${img("a", "1")}`,
      "box 'b' is in stages/uat.lock but stage 'prod' compiles no such box",
      "box 'c' compiles for stage 'prod' but stages/uat.lock has no digest for it",
    ]);
  });
});

describe("parseBoxDigestsFile", () => {
  test("one reference per line, blank lines and duplicates ignored, sorted", () => {
    expect(parseBoxDigestsFile(`${img("b", "2")}\n\n${img("a", "1")}\r\n${img("a", "1")}\n`, "f")).toEqual([img("a", "1"), img("b", "2")]);
  });
  test("an empty file holds nothing", () => {
    expect(parseBoxDigestsFile("", "f")).toEqual([]);
    expect(parseBoxDigestsFile("\n  \n", "f")).toEqual([]);
  });
  test("a malformed line names the line and never prints it", () => {
    let msg = "";
    try {
      parseBoxDigestsFile(`${img("a", "1")}\nnot-a-digest-SECRETISH\n`, "digests.txt");
    } catch (e) {
      expect(e).toBeInstanceOf(BoxDigestsFormatError);
      msg = (e as Error).message;
    }
    expect(msg).toBe("digests.txt: line 2 is not <repository>@sha256:<64 hex digits>");
    expect(() => parseBoxDigestsFile(`${REPO}/a:latest\n`, "f")).toThrow(/line 1/);
    expect(() => parseBoxDigestsFile(`${img("a", "1")}  extra\n`, "f")).toThrow(/line 1/);
  });
  test("a stand-in digest line is refused", () => {
    expect(() => parseBoxDigestsFile(`registry.invalid/x/a@${D("1")}\n`, "f")).toThrow(/line 1 is a stand-in/);
  });
});

describe("loadBoxDigests", () => {
  test("reads a file, standard input and reports an unreadable path", async () => {
    const f = join(tmp(), "d.txt");
    writeFileSync(f, `${img("a", "1")}\n`);
    expect(await loadBoxDigests(f)).toEqual([img("a", "1")]);
    expect(await loadBoxDigests("-", async () => `${img("b", "2")}\n`)).toEqual([img("b", "2")]);
    await expect(loadBoxDigests(join(tmp(), "none.txt"))).rejects.toThrow(/cannot read .*none.txt/);
    await expect(loadBoxDigests("-", async () => Promise.reject(new Error("closed")))).rejects.toThrow(/cannot read standard input: closed/);
    await expect(loadBoxDigests("-", async () => "junk\n")).rejects.toThrow(/standard input: line 1/);
  });
});

describe("compareBoxDigests", () => {
  const locked = { a: img("a", "1"), b: img("b", "2") };
  test("equal sets are ok", () => {
    expect(compareBoxDigests(locked, [img("a", "1"), img("b", "2")])).toEqual({ missing: [], extra: [], ok: true });
  });
  test("no boxes in the lock and nothing held is ok", () => {
    expect(compareBoxDigests({}, [])).toEqual({ missing: [], extra: [], ok: true });
  });
  test("a locked digest the gateway lacks is drift", () => {
    const r = compareBoxDigests(locked, [img("a", "1")]);
    expect(r.missing).toEqual([{ box: "b", image: img("b", "2") }]);
    expect(r.ok).toBe(false);
  });
  test("an empty file with locked boxes misses every one", () => {
    expect(compareBoxDigests(locked, []).missing.map((m) => m.box)).toEqual(["a", "b"]);
  });
  test("a held digest the lock lacks is reported, and fails only under strict", () => {
    const held = [img("a", "1"), img("b", "2"), img("a", "7")];
    expect(compareBoxDigests(locked, held)).toEqual({ missing: [], extra: [img("a", "7")], ok: true });
    expect(compareBoxDigests(locked, held, true).ok).toBe(false);
  });
});
