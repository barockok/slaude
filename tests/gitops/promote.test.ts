import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BundleUsageError, buildBundle } from "../../src/gitops/bundle";
import { PromoteRefusal, promoteStage, recordStageLock, verifyStageLock, checkRecordable } from "../../src/gitops/promote";
import { readStageLock } from "../../src/gitops/stage-lock";
import { cleanupFixtureCopies, copyFixture } from "../helpers/agents-repo";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const SHA = "c".repeat(40);
const IMG = `registry.example/slaude@sha256:${"d".repeat(64)}`;
const outs: string[] = [];
afterEach(() => {
  cleanupFixtureCopies();
  for (const d of outs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function record(repo: string, runtime?: string): void {
  const out = mkdtempSync(join(tmpdir(), "slaude-promote-out-"));
  outs.push(out);
  const r = buildBundle({ repo, stage: "uat", out, commit: SHA });
  recordStageLock({ repo, stage: "uat", commit: SHA, ...(runtime ? { runtime } : {}), manifest: r.manifest });
}

describe("record", () => {
  test("writes stages/uat.lock from the bundle, byte-stable", () => {
    const repo = copyFixture("agents-repo");
    record(repo, IMG);
    const a = readFileSync(join(repo, "stages", "uat.lock"), "utf8");
    const lock = readStageLock(repo, "uat")!;
    expect(lock).toMatchObject({ stage: "uat", mode: "disk", commit: SHA, runtime: { image: IMG }, boxes: {}, promotedFrom: null });
    expect(lock.source).toMatch(/^sha256:/);
    record(repo, IMG);
    expect(readFileSync(join(repo, "stages", "uat.lock"), "utf8")).toBe(a);
  });

  test("a stage with promotesFrom, a bad runtime, an unknown stage and a missing commit exit 2", () => {
    const repo = copyFixture("agents-repo");
    expect(() => checkRecordable(repo, "prod")).toThrow(/promotes from 'uat'/);
    expect(() => checkRecordable(repo, "uat", "latest")).toThrow(BundleUsageError);
    expect(() => checkRecordable(repo, "nope")).toThrow(/not in slaude.yaml/);
    const manifest = { hash: "", source: "", lock: null, mode: "disk" as const };
    expect(() => recordStageLock({ repo, stage: "uat", commit: null, manifest })).toThrow(/--commit/);
  });

  test("verifyStageLock: missing, differing, equal", () => {
    const repo = copyFixture("agents-repo");
    expect(verifyStageLock(repo, "uat", "sha256:x")[0]).toContain("does not exist");
    record(repo);
    const lock = readStageLock(repo, "uat")!;
    expect(verifyStageLock(repo, "uat", lock.bundle)).toEqual([]);
    expect(verifyStageLock(repo, "uat", `sha256:${"0".repeat(64)}`)[0]).toContain("differs");
  });
});

describe("promote", () => {
  test("uat to prod: prod has stage patches (other bundle hash, same source), bytes are stable", () => {
    const repo = copyFixture("agents-repo");
    record(repo, IMG);
    const r = promoteStage({ repo, from: "uat", to: "prod" });
    const uat = readStageLock(repo, "uat")!;
    const prod = readStageLock(repo, "prod")!;
    expect(r.written).toBe(true);
    expect(prod.source).toBe(uat.source);
    expect(prod.bundle).not.toBe(uat.bundle);
    expect(prod).toMatchObject({ stage: "prod", commit: SHA, runtime: uat.runtime, promotedFrom: { stage: "uat", bundle: uat.bundle } });
    const bytes = readFileSync(join(repo, "stages", "prod.lock"), "utf8");
    promoteStage({ repo, from: "uat", to: "prod" });
    expect(readFileSync(join(repo, "stages", "prod.lock"), "utf8")).toBe(bytes);
  });

  test("--dry-run writes nothing", () => {
    const repo = copyFixture("agents-repo");
    record(repo);
    const r = promoteStage({ repo, from: "uat", to: "prod", dryRun: true });
    expect(r.written).toBe(false);
    expect(existsSync(join(repo, "stages", "prod.lock"))).toBe(false);
  });

  test("a changed tree is refused with the plan's text", () => {
    const repo = copyFixture("agents-repo");
    record(repo);
    writeFileSync(join(repo, "fragments", "conduct.md"), readFileSync(join(repo, "fragments", "conduct.md"), "utf8") + "\nmore\n");
    expect(() => promoteStage({ repo, from: "uat", to: "prod" })).toThrow(/^promote: the tree differs from what uat ran \(source sha256:[0-9a-f]{64}, uat\.lock has sha256:[0-9a-f]{64}\); check out commit c{40} or deliver this tree to uat first$/);
    expect(existsSync(join(repo, "stages", "prod.lock"))).toBe(false);
  });

  test("no lock for the earlier stage is a refusal", () => {
    const repo = copyFixture("agents-repo");
    expect(() => promoteStage({ repo, from: "uat", to: "prod" })).toThrow(PromoteRefusal);
  });

  test("wrong pair and unknown stages are usage errors", () => {
    const repo = copyFixture("agents-repo");
    record(repo);
    expect(() => promoteStage({ repo, from: "prod", to: "uat" })).toThrow("promote: stage 'uat' does not promote from 'prod' (slaude.yaml says nothing)");
    expect(() => promoteStage({ repo, from: "uat", to: "nope" })).toThrow(BundleUsageError);
    expect(() => promoteStage({ repo, from: "nope", to: "prod" })).toThrow(BundleUsageError);
  });

  test("a malformed lock throws, naming the file", () => {
    const repo = copyFixture("agents-repo");
    record(repo);
    writeFileSync(join(repo, "stages", "uat.lock"), "{nope");
    expect(() => promoteStage({ repo, from: "uat", to: "prod" })).toThrow("stages/uat.lock is not valid JSON");
  });
});

describe("promote --verify (live from stage)", () => {
  const liveOf = (l: { runtime: { version: string; image: string | null }; bundle: string; source: string; commit: string; lock: string | null }, over: Record<string, string | null> = {}) => ({
    version: l.runtime.version, image: l.runtime.image, stage: "uat", bundle: l.bundle, source: l.source, commit: l.commit, lock: l.lock, revision: null, ...over,
  });

  test("a matching live process lets the promote write", () => {
    const repo = copyFixture("agents-repo");
    record(repo, IMG);
    const l = readStageLock(repo, "uat")!;
    expect(promoteStage({ repo, from: "uat", to: "prod", live: liveOf(l) }).written).toBe(true);
  });

  test("a differing live process is refused, every field listed, nothing written", () => {
    const repo = copyFixture("agents-repo");
    record(repo, IMG);
    const l = readStageLock(repo, "uat")!;
    const live = liveOf(l, { version: "0.0.1", bundle: `sha256:${"9".repeat(64)}`, lock: null });
    let msg = "";
    try {
      promoteStage({ repo, from: "uat", to: "prod", live });
    } catch (e) {
      expect(e).toBeInstanceOf(PromoteRefusal);
      msg = (e as Error).message;
    }
    expect(msg).toContain("version: live 0.0.1, lock ");
    expect(msg).toContain(`bundle: live sha256:${"9".repeat(64)}, lock ${l.bundle}`);
    expect(msg).toContain("lock: live not reported");
    expect(existsSync(join(repo, "stages", "prod.lock"))).toBe(false);
  });
});
