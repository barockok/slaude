import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BundleManifestSchema, bundleManifestPath, readBundleManifest, writeBundleManifest, type BundleManifest } from "../../src/gitops/bundle-manifest";
import { StageLockSchema, readStageLock, stageLockPath, writeStageLock, type StageLock } from "../../src/gitops/stage-lock";

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "slaude-manifests-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const H = (c: string) => `sha256:${c.repeat(64)}`;

const bundle: BundleManifest = {
  version: 1,
  stage: "uat",
  mode: "disk",
  hash: H("a"),
  source: H("b"),
  commit: "c".repeat(40),
  slaude: "0.46.0",
  machine: "main",
  defaultPersona: "default",
  lock: null,
  personas: ["ana", "default"],
  guardrails: ["no-outbound-email"],
  files: [{ path: "agent.yaml", sha256: "d".repeat(64), mode: "-" }],
};

const lock: StageLock = {
  version: 1,
  stage: "uat",
  mode: "disk",
  commit: "c".repeat(40),
  source: H("b"),
  bundle: H("a"),
  lock: null,
  runtime: { version: "0.46.0", image: null },
  boxes: { "ruby-dev": "registry.example/boxes/ruby-dev@sha256:" + "e".repeat(64) },
  promotedFrom: null,
};

describe(".bundle.json", () => {
  test("write then read round-trips, as canonical JSON", () => {
    const dir = tmp();
    writeBundleManifest(dir, bundle);
    expect(bundleManifestPath(dir)).toBe(join(dir, ".bundle.json"));
    const text = readFileSync(join(dir, ".bundle.json"), "utf8");
    expect(text.endsWith("}\n")).toBe(true);
    expect(text.indexOf('"commit"')).toBeLessThan(text.indexOf('"defaultPersona"'));
    expect(readBundleManifest(dir)).toEqual(bundle);
  });

  test("absent is null", () => {
    expect(readBundleManifest(tmp())).toBeNull();
  });

  test("a null commit and a sync stage with no machine are valid", () => {
    expect(BundleManifestSchema.safeParse({ ...bundle, commit: null, mode: "sync", machine: null, defaultPersona: null }).success).toBe(true);
  });

  test("an unknown key, a short hash and a bad mode are refused", () => {
    expect(BundleManifestSchema.safeParse({ ...bundle, extra: 1 }).success).toBe(false);
    expect(BundleManifestSchema.safeParse({ ...bundle, hash: "sha256:abc" }).success).toBe(false);
    expect(BundleManifestSchema.safeParse({ ...bundle, files: [{ path: "a", sha256: "d".repeat(64), mode: "r" }] }).success).toBe(false);
  });

  test("an unreadable or invalid file throws and names the file", () => {
    const dir = tmp();
    writeFileSync(join(dir, ".bundle.json"), "{nope");
    expect(() => readBundleManifest(dir)).toThrow(/\.bundle\.json is not valid JSON/);
    writeFileSync(join(dir, ".bundle.json"), JSON.stringify({ ...bundle, stage: 5 }));
    expect(() => readBundleManifest(dir)).toThrow(/\.bundle\.json: stage/);
  });

  test("writing an invalid manifest throws and writes nothing", () => {
    const dir = tmp();
    expect(() => writeBundleManifest(dir, { ...bundle, hash: "x" })).toThrow(/\.bundle\.json: hash/);
    expect(readBundleManifest(dir)).toBeNull();
  });
});

describe("stages/<stage>.lock", () => {
  test("write creates stages/ and read round-trips", () => {
    const repo = tmp();
    writeStageLock(repo, lock);
    expect(stageLockPath(repo, "uat")).toBe(join(repo, "stages", "uat.lock"));
    expect(readStageLock(repo, "uat")).toEqual(lock);
  });

  test("absent is null", () => {
    expect(readStageLock(tmp(), "uat")).toBeNull();
  });

  test("a promoted stage records where it came from", () => {
    const l = { ...lock, stage: "prod", promotedFrom: { stage: "uat", bundle: H("a") }, lock: H("f"), runtime: { version: "0.46.0", image: "registry.example/slaude@sha256:" + "1".repeat(64) } };
    expect(StageLockSchema.safeParse(l).success).toBe(true);
  });

  test("boxes defaults to empty, and an unknown key or a bad commit is refused", () => {
    const { boxes: _boxes, ...noBoxes } = lock;
    expect(StageLockSchema.parse(noBoxes).boxes).toEqual({});
    expect(StageLockSchema.safeParse({ ...lock, extra: 1 }).success).toBe(false);
    expect(StageLockSchema.safeParse({ ...lock, commit: "abc" }).success).toBe(false);
    expect(StageLockSchema.safeParse({ ...lock, runtime: { version: "1", image: null, extra: 1 } }).success).toBe(false);
  });

  test("a stage name that is not a stage name is refused before any path is built", () => {
    expect(() => stageLockPath("/repo", "../x")).toThrow("stage name '../x' is not valid");
  });

  test("an invalid file throws and names the file", () => {
    const repo = tmp();
    writeStageLock(repo, lock);
    writeFileSync(join(repo, "stages", "uat.lock"), "{nope");
    expect(() => readStageLock(repo, "uat")).toThrow(/stages\/uat\.lock is not valid JSON/);
    writeFileSync(join(repo, "stages", "uat.lock"), JSON.stringify({ ...lock, commit: "x" }));
    expect(() => readStageLock(repo, "uat")).toThrow(/stages\/uat\.lock: commit/);
  });

  test("writing an invalid lock throws", () => {
    expect(() => writeStageLock(tmp(), { ...lock, bundle: "x" })).toThrow(/stages\/uat\.lock: bundle/);
  });
});
