/** Box digests through `bundle --record`, `promote`, `promote --verify` and `status`, in process (no database, no network). */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as bundleMain } from "../../src/cli/bundle";
import { main as promoteMain } from "../../src/cli/promote";
import { main as statusMain } from "../../src/cli/status";
import type { ImageResolver } from "../../src/cli/box";
import { buildBundle, bundleStage } from "../../src/gitops/bundle";
import { StandInDigestError } from "../../src/gitops/box-digests";
import { canonicalJson } from "../../src/gitops/canonical";
import { PromoteRefusal, promoteStage, recordStageLock } from "../../src/gitops/promote";
import { readStageLock } from "../../src/gitops/stage-lock";
import type { FetchFn } from "../../src/gitops/status";
import { cleanupFixtureCopies, copyFixture } from "../helpers/agents-repo";

const SHA = "c".repeat(40);
const D = (c: string) => `sha256:${c.repeat(64)}`;
const A = `registry.example/boxes/a@${D("1")}`;
const B = `registry.example/boxes/b@${D("2")}`;
const dirs: string[] = [];
afterEach(() => {
  cleanupFixtureCopies();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "slaude-boxflow-"));
  dirs.push(d);
  return d;
};
const capture = () => {
  const o: string[] = [];
  const e: string[] = [];
  return { o, e, deps: { out: (s: string) => o.push(s), err: (s: string) => e.push(s) } };
};
const file = (text: string): string => {
  const f = join(tmp(), "digests.txt");
  writeFileSync(f, text);
  return f;
};
const none = async () => ({});

/** uat recorded with the given boxes. */
function recorded(boxes: Record<string, string>, repo = copyFixture("agents-repo")): string {
  const r = buildBundle({ repo, stage: "uat", out: join(tmp(), "o"), commit: SHA });
  recordStageLock({ repo, stage: "uat", commit: SHA, boxes, manifest: r.manifest });
  return repo;
}

describe("bundle --record", () => {
  const REF = "registry.example/boxes/ruby-dev@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const record = (repo: string, extra: string[] = [], deps: Parameters<typeof bundleMain>[1] = {}) => {
    const c = capture();
    return bundleMain([repo, "--stage", "prod", "--out", join(tmp(), "o"), "--commit", SHA, "--record", ...extra], { ...c.deps, ...deps }).then((code) => ({ code, err: c.e.join("\n") }));
  };
  /** The box becomes an image.build box, so its digest comes from the registry. */
  const buildBox = (repo: string): void => {
    writeFileSync(join(repo, "boxes/ruby-dev/box.yaml"), readFileSync(join(repo, "boxes/ruby-dev/box.yaml"), "utf8").replace(/image:\n  ref: .*\n/, "image:\n  build:\n    dockerfile: Dockerfile\n    context: .\n"));
    writeFileSync(join(repo, "boxes/ruby-dev/Dockerfile"), "FROM scratch\n");
  };
  const resolver = (held: string | null): ImageResolver => ({ lookup: async () => held, build: async () => null });
  const withResolver = (held: string | null): Parameters<typeof bundleMain>[1] => ({ build: (o) => bundleStage({ ...o, resolver: resolver(held), registry: "registry.example/team" }) });

  test("a disk stage without boxes writes boxes: {}", async () => {
    const repo = copyFixture("agents-repo");
    const c = capture();
    expect(await bundleMain([repo, "--stage", "uat", "--out", join(tmp(), "o"), "--commit", SHA, "--record"], c.deps)).toBe(0);
    expect(readStageLock(repo, "uat")!.boxes).toEqual({});
    expect(readFileSync(join(repo, "stages", "uat.lock"), "utf8")).toContain('"boxes": {}');
  });

  test("a sync stage with boxes writes the compiled digests, byte-stable", async () => {
    const repo = copyFixture("agents-repo-sync");
    expect((await record(repo)).code).toBe(0);
    expect(readStageLock(repo, "prod")).toMatchObject({ mode: "sync", boxes: { "ruby-dev": REF } });
    const first = readFileSync(join(repo, "stages", "prod.lock"), "utf8");
    expect((await record(repo)).code).toBe(0);
    expect(readFileSync(join(repo, "stages", "prod.lock"), "utf8")).toBe(first);
  });

  test("a built box the registry holds is recorded with its digest", async () => {
    const repo = copyFixture("agents-repo-sync");
    buildBox(repo);
    expect((await record(repo, [], withResolver(D("a")))).code).toBe(0);
    expect(readStageLock(repo, "prod")!.boxes).toEqual({ "ruby-dev": `registry.example/team/ruby-dev@${D("a")}` });
  });

  test("a stand-in digest is refused with exit 1 and no lock is written (--check, --no-push, and a missing image)", async () => {
    const repo = copyFixture("agents-repo-sync");
    buildBox(repo);
    const checked = await record(repo, ["--check"], { build: (o) => bundleStage({ ...o, registry: "registry.example/team" }) });
    expect(checked.code).toBe(1);
    expect(checked.err).toContain("bundle: box 'ruby-dev': the image digest is a stand-in for an image that was never pushed");
    expect((await record(repo, ["--no-push"], withResolver(null))).code).toBe(1);
    expect(readStageLock(repo, "prod")).toBeNull();
  });
});

describe("promote", () => {
  test("no boxes on either side promotes and carries boxes: {}", () => {
    const repo = recorded({});
    expect(promoteStage({ repo, from: "uat", to: "prod" }).lock.boxes).toEqual({});
  });

  test("equal boxes promote and the map is copied", () => {
    const repo = recorded({ a: A, b: B });
    const r = promoteStage({ repo, from: "uat", to: "prod", boxes: { b: B, a: A } });
    expect(r.lock.boxes).toEqual({ a: A, b: B });
    expect(readStageLock(repo, "prod")!.boxes).toEqual({ a: A, b: B });
  });

  test("a differing digest is refused and nothing is written", () => {
    const repo = recorded({ a: A });
    const other = `registry.example/boxes/a@${D("9")}`;
    expect(() => promoteStage({ repo, from: "uat", to: "prod", boxes: { a: other } })).toThrow(PromoteRefusal);
    expect(() => promoteStage({ repo, from: "uat", to: "prod", boxes: { a: other } })).toThrow(`box 'a': stage 'prod' compiles to ${other}, stages/uat.lock has ${A}`);
    expect(readStageLock(repo, "prod")).toBeNull();
  });

  test("a box in one and missing in the other is refused both ways", () => {
    const repo = recorded({ a: A });
    expect(() => promoteStage({ repo, from: "uat", to: "prod" })).toThrow("box 'a' is in stages/uat.lock but stage 'prod' compiles no such box");
    const repo2 = recorded({});
    expect(() => promoteStage({ repo: repo2, from: "uat", to: "prod", boxes: { a: A } })).toThrow("box 'a' compiles for stage 'prod' but stages/uat.lock has no digest for it");
  });

  test("--verify with --box-digests: a held lock digest passes, a missing one is refused", () => {
    const repo = recorded({ a: A });
    const lock = readStageLock(repo, "uat")!;
    const live = { version: lock.runtime.version, image: null, stage: "uat", bundle: lock.bundle, source: lock.source, commit: lock.commit, lock: lock.lock, revision: null };
    const ok = promoteStage({ repo, from: "uat", to: "prod", boxes: { a: A }, live, heldBoxDigests: [A, B], dryRun: true });
    expect(ok.written).toBe(false);
    expect(() => promoteStage({ repo, from: "uat", to: "prod", boxes: { a: A }, live, heldBoxDigests: [B], dryRun: true })).toThrow(`promote: the live uat gateway does not hold box 'a' ${A} (stages/uat.lock)`);
    expect(() => promoteStage({ repo, from: "uat", to: "prod", boxes: { a: A }, live, heldBoxDigests: [], dryRun: true })).toThrow(PromoteRefusal);
  });
});

describe("promote CLI", () => {
  const healthz = (repo: string): FetchFn => {
    const l = readStageLock(repo, "uat")!;
    const build = { version: l.runtime.version, image: null, stage: "uat", bundle: l.bundle, source: l.source, commit: l.commit, lock: l.lock, revision: null };
    return async () => ({ ok: true, status: 200, json: async () => ({ build }) });
  };

  test("exit 0 on equal boxes, 1 on a differing digest, with the message", async () => {
    const repo = recorded({ a: A });
    const c = capture();
    expect(await promoteMain(["uat", "prod", repo, "--dry-run"], { ...c.deps, compileBoxes: async () => ({ a: A }) })).toBe(0);
    const c2 = capture();
    expect(await promoteMain(["uat", "prod", repo], { ...c2.deps, compileBoxes: async () => ({ a: `registry.example/boxes/a@${D("8")}` }) })).toBe(1);
    expect(c2.e.join("\n")).toContain("promote: box 'a': stage 'prod' compiles to");
    expect(readStageLock(repo, "prod")).toBeNull();
  });

  test("a stand-in digest compiled for the target is exit 1", async () => {
    const repo = recorded({ a: A });
    const c = capture();
    const code = await promoteMain(["uat", "prod", repo], {
      ...c.deps,
      compileBoxes: async () => {
        throw new StandInDigestError("box 'a': the image digest is a stand-in");
      },
    });
    expect(code).toBe(1);
  });

  test("the default compile step runs for a stage without boxes (nothing to build)", async () => {
    const repo = recorded({});
    const c = capture();
    expect(await promoteMain(["uat", "prod", repo, "--dry-run"], c.deps)).toBe(0);
  });

  test("--verify --box-digests: held 0, missing 1, malformed 2, empty file 1, unreadable 2, stdin works", async () => {
    const repo = recorded({ a: A });
    const base = ["uat", "prod", repo, "--dry-run", "--verify", "http://gw.example"];
    const run = async (extra: string[], deps = {}) => {
      const c = capture();
      const code = await promoteMain([...base, ...extra], { ...c.deps, fetch: healthz(repo), compileBoxes: async () => ({ a: A }), ...deps });
      return { code, err: c.e.join("\n") };
    };
    expect((await run(["--box-digests", file(`${A}\n${B}\n`)])).code).toBe(0);
    const miss = await run(["--box-digests", file(`${B}\n`)]);
    expect(miss.code).toBe(1);
    expect(miss.err).toContain(`does not hold box 'a' ${A}`);
    expect((await run(["--box-digests", file("")])).code).toBe(1);
    const bad = await run(["--box-digests", file("garbage\n")]);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("line 1");
    expect((await run(["--box-digests", join(tmp(), "missing.txt")])).code).toBe(2);
    expect((await run(["--box-digests", "-"], { readStdin: async () => `${A}\n` })).code).toBe(0);
    expect((await run([])).code).toBe(0);
  });

  test("--box-digests without --verify is a usage error", async () => {
    const repo = recorded({});
    const c = capture();
    expect(await promoteMain(["uat", "prod", repo, "--box-digests", file("")], c.deps)).toBe(2);
    expect(c.e.join("\n")).toContain("--box-digests needs --verify");
  });
});

describe("status --box-digests", () => {
  function setup(boxes: Record<string, string>) {
    const repo = recorded(boxes);
    const l = readStageLock(repo, "uat")!;
    const build = { version: l.runtime.version, image: null, stage: "uat", bundle: l.bundle, source: l.source, commit: l.commit, lock: l.lock, revision: null };
    const fetch: FetchFn = async () => ({ ok: true, status: 200, json: async () => ({ build }) });
    const run = async (extra: string[], deps = {}) => {
      const c = capture();
      const code = await statusMain([repo, "--url", "http://gw.example", "--stage", "uat", ...extra], { ...c.deps, fetch, ...deps });
      return { code, out: c.o.join("\n"), err: c.e.join("\n") };
    };
    return { repo, run };
  }

  test("no file means no box comparison", async () => {
    const { run } = setup({ a: A });
    const r = await run([]);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("box");
  });

  test("equal sets: exit 0", async () => {
    const { run } = setup({ a: A });
    const r = await run(["--box-digests", file(`${A}\n`)]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("ok       box digests");
  });

  test("no boxes locked and an empty file: exit 0", async () => {
    const { run } = setup({});
    expect((await run(["--box-digests", file("")])).code).toBe(0);
  });

  test("a locked digest the gateway lacks is exit 1 and is named", async () => {
    const { run } = setup({ a: A, b: B });
    const r = await run(["--box-digests", file(`${A}\n`)]);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`boxes: b: lock ${B}`);
    expect(r.out).toContain("MISMATCH box b");
  });

  test("an empty file with locked boxes is exit 1", async () => {
    const { run } = setup({ a: A });
    expect((await run(["--box-digests", file("")])).code).toBe(1);
  });

  test("an extra digest on the gateway is reported, exit 0, and exit 1 with --strict", async () => {
    const { run } = setup({ a: A });
    const text = `${A}\n${B}\n`;
    const r = await run(["--box-digests", file(text)]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`note     box digest ${B} is held by the gateway and is not in the lock`);
    const s = await run(["--box-digests", file(text), "--strict"]);
    expect(s.code).toBe(1);
    expect(s.err).toContain(`boxes: ${B}: held by the gateway, not in the lock`);
  });

  test("--json carries the comparison", async () => {
    const { run } = setup({ a: A });
    const r = await run(["--box-digests", file(`${B}\n`), "--json"]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out).boxes).toEqual({ missing: [{ box: "a", image: A }], extra: [B], ok: false });
  });

  test("a malformed line, an unreadable file: exit 2; stdin works", async () => {
    const { run } = setup({ a: A });
    const bad = await run(["--box-digests", file(`${A}\nnope\n`)]);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("line 2");
    expect((await run(["--box-digests", join(tmp(), "none.txt")])).code).toBe(2);
    expect((await run(["--box-digests", "-"], { readStdin: async () => `${A}\n` })).code).toBe(0);
  });
});

test("a stage lock with boxes stays canonical JSON", () => {
  const repo = recorded({ b: B, a: A });
  const text = readFileSync(join(repo, "stages", "uat.lock"), "utf8");
  expect(text).toBe(canonicalJson(JSON.parse(text)));
  expect(Object.keys(JSON.parse(text).boxes)).toEqual(["a", "b"]);
});
