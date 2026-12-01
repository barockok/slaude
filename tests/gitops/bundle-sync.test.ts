import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BundleCheckError, BundleUsageError, buildBundle, buildSyncBundle, bundleStage } from "../../src/gitops/bundle";
import { readBundleManifest } from "../../src/gitops/bundle-manifest";
import { renderDir } from "../../src/cli/personas";
import { compileBoxes, type ImageResolver } from "../../src/cli/box";
import { cleanupFixtureCopies, copyFixture } from "../helpers/agents-repo";

const outs: string[] = [];
const fresh = (): string => {
  const d = mkdtempSync(join(tmpdir(), "slaude-bundle-sync-"));
  outs.push(d);
  return join(d, "out");
};
afterEach(() => {
  cleanupFixtureCopies();
  for (const d of outs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const COMMIT = "c".repeat(40);
const AT = "2026-12-01T10:00:00.000Z";
const syncRepo = (): string => copyFixture("agents-repo-sync");

describe("buildSyncBundle", () => {
  test("payload.json equals renderDir of the written tree, with revision = commit", async () => {
    const repo = syncRepo();
    const out = fresh();
    const r = await buildSyncBundle({ repo, stage: "prod", out, commit: COMMIT, committedAt: AT });
    expect(r.payloadFile).toBe(join(out, "payload.json"));
    const written = JSON.parse(readFileSync(r.payloadFile, "utf8"));
    const boxes = (await compileBoxes(join(out, "boxes"), { mode: "static" })).boxes;
    expect(written).toEqual(JSON.parse(JSON.stringify(renderDir(out, { revision: COMMIT, committedAt: AT }, undefined, undefined, boxes))));
    expect(written.revision).toBe(COMMIT);
    expect(written.committedAt).toBe(AT);
    expect(written.boxes.map((b: { name: string }) => b.name)).toEqual(["ruby-dev"]);
    expect(existsSync(join(out, "personas/default/agent.yaml"))).toBe(true);
    expect(existsSync(join(out, "boxes/ruby-dev/stages"))).toBe(false);
    const mf = readBundleManifest(out)!;
    expect(mf).toMatchObject({ mode: "sync", stage: "prod", commit: COMMIT, machine: null, lock: null, personas: ["default"] });
    expect(mf.files.map((f) => f.path)).not.toContain("payload.json");
  });

  test("the tree hash is stable, and does not depend on the commit time", async () => {
    const repo = syncRepo();
    const a = await buildSyncBundle({ repo, stage: "prod", out: fresh(), commit: COMMIT, committedAt: AT });
    const b = await buildSyncBundle({ repo, stage: "prod", out: fresh(), commit: COMMIT, committedAt: "2026-12-02T10:00:00.000Z" });
    expect(b.manifest.hash).toBe(a.manifest.hash);
    // Building again over its own output is allowed.
    expect((await buildSyncBundle({ repo, stage: "prod", out: a.out, commit: COMMIT })).manifest.hash).toBe(a.manifest.hash);
  });

  test("--check and --no-push reach compileBoxes: a build box gets a stand-in digest and a dry-run warning, a pushed build needs a resolver", async () => {
    const repo = syncRepo();
    writeFileSync(join(repo, "boxes/ruby-dev/box.yaml"), readFileSync(join(repo, "boxes/ruby-dev/box.yaml"), "utf8").replace(/image:\n  ref: .*\n/, "image:\n  build:\n    dockerfile: Dockerfile\n    context: .\n"));
    writeFileSync(join(repo, "boxes/ruby-dev/Dockerfile"), "FROM scratch\n");
    const staticRun = await buildSyncBundle({ repo, stage: "prod", out: fresh(), commit: COMMIT, check: true, registry: "registry.example/team" });
    expect(staticRun.warnings.join("\n")).toContain("dry run only");
    expect(JSON.parse(readFileSync(staticRun.payloadFile, "utf8")).boxes[0].image).toContain("registry.example/team/ruby-dev@sha256:");
    const calls: string[] = [];
    const resolver: ImageResolver = {
      lookup: async () => null,
      build: async (b) => {
        calls.push(`build push=${b.push}`);
        return b.push ? `sha256:${"d".repeat(64)}` : null;
      },
    };
    const dry = await buildSyncBundle({ repo, stage: "prod", out: fresh(), commit: COMMIT, noPush: true, registry: "registry.example/team", resolver });
    expect(dry.warnings.join("\n")).toContain("dry run only");
    const real = await buildSyncBundle({ repo, stage: "prod", out: fresh(), commit: COMMIT, registry: "registry.example/team", resolver });
    expect(real.warnings.join("\n")).not.toContain("dry run only");
    expect(JSON.parse(readFileSync(real.payloadFile, "utf8")).boxes[0].image).toBe(`registry.example/team/ruby-dev@sha256:${"d".repeat(64)}`);
    expect(calls).toEqual(["build push=false", "build push=true"]);
  });

  test("the payload carries the box as the stage patch makes it; a patch naming no stage is a check error", async () => {
    const repo = syncRepo();
    const r = await buildSyncBundle({ repo, stage: "prod", out: fresh(), commit: COMMIT, check: true });
    const box = JSON.parse(readFileSync(r.payloadFile, "utf8")).boxes[0];
    expect(JSON.stringify(box)).toContain("registry.npmjs.org");
    expect(JSON.stringify(box)).not.toContain("github.com");
    writeFileSync(join(repo, "boxes/ruby-dev/stages/nowhere.yaml"), "egress:\n  allow:\n    - registry.npmjs.org\n");
    const e = await buildSyncBundle({ repo, stage: "prod", out: fresh(), commit: COMMIT, check: true }).catch((x) => x);
    expect(e).toBeInstanceOf(BundleCheckError);
    expect(e.message).toContain("names no stage");
  });

  test("a stage that does not enable boxes carries none and compiles none", async () => {
    const repo = syncRepo();
    writeFileSync(join(repo, "slaude.yaml"), "version: 1\nstages:\n  - { name: prod, mode: sync }\n");
    writeFileSync(join(repo, "personas/default/agent.yaml"), readFileSync(join(repo, "personas/default/agent.yaml"), "utf8").replace("box: ruby-dev\n", "").replace(/environment:\n  allow: .*\n/, ""));
    rmSync(join(repo, "environments"), { recursive: true });
    const r = await buildSyncBundle({ repo, stage: "prod", out: fresh(), commit: COMMIT });
    expect(existsSync(join(r.out, "boxes"))).toBe(false);
    expect(JSON.parse(readFileSync(r.payloadFile, "utf8")).boxes).toBeUndefined();
  });

  test("usage and check errors", async () => {
    const repo = syncRepo();
    const code = (opts: Parameters<typeof buildSyncBundle>[0]) => buildSyncBundle(opts).catch((x) => x);
    expect(await code({ repo, stage: "nope", out: fresh(), commit: COMMIT })).toBeInstanceOf(BundleUsageError);
    expect((await code({ repo, stage: "prod", out: fresh() })).message).toContain("--commit");
    expect((await code({ repo, stage: "prod", out: fresh(), commit: COMMIT, check: true, noPush: true })).message).toContain("cannot be combined");
    expect((await code({ repo, stage: "prod", out: fresh(), commit: COMMIT, committedAt: "yesterday" })).message).toContain("ISO 8601");
    const disk = copyFixture("agents-repo");
    expect((await code({ repo: disk, stage: "uat", out: fresh(), commit: COMMIT })).message).toContain("is a disk stage");
    // A disk bundle refuses the sync-only flags; a sync stage handed to buildBundle is redirected.
    expect(() => buildBundle({ repo: disk, stage: "uat", out: fresh(), check: true })).toThrow("sync stage only");
    expect(() => buildBundle({ repo, stage: "prod", out: fresh() })).toThrow("buildSyncBundle");
    // No personas/default: renderDir's own refusal is a check error, and the output is removed.
    rmSync(join(repo, "personas/default"), { recursive: true });
    const out = fresh();
    const e = await code({ repo, stage: "prod", out, commit: COMMIT });
    expect(e).toBeInstanceOf(BundleCheckError);
    expect(existsSync(out)).toBe(false);
  });

  test("a resolve error and a secret-shaped value are check errors; a guardrail that does not parse is too", async () => {
    const repo = syncRepo();
    const broken = copyFixture("agents-repo-sync");
    writeFileSync(join(broken, "personas/default/agent.yaml"), "name: default\nsoulInclude: [missing]\nsoul: x\n");
    expect((await buildSyncBundle({ repo: broken, stage: "prod", out: fresh(), commit: COMMIT }).catch((x) => x))).toBeInstanceOf(BundleCheckError);
    writeFileSync(join(repo, "personas/default/agent.yaml"), readFileSync(join(repo, "personas/default/agent.yaml"), "utf8") + `model: ${"xo" + "xb"}-1234567890-abcdefghijklmnop\n`);
    expect((await buildSyncBundle({ repo, stage: "prod", out: fresh(), commit: COMMIT }).catch((x) => x)).message).toContain("looks like a secret");
    const g = syncRepo();
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(g, "guardrails/bad"), { recursive: true });
    writeFileSync(join(g, "guardrails/bad/GUARDRAIL.md"), "---\nname: bad\ndescription: x\nscope: shared\n---\n\n```rules\n- id: a\n  on: tool\n  match: { tool: \"(\" }\n  action: bogus\n```\n");
    expect((await buildSyncBundle({ repo: g, stage: "prod", out: fresh(), commit: COMMIT }).catch((x) => x)).message).toContain("guardrail 'bad'");
  });

  test("guardrails are written, and bundleStage dispatches on the stage's mode", async () => {
    const repo = syncRepo();
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(repo, "guardrails/tone"), { recursive: true });
    writeFileSync(join(repo, "guardrails/tone/GUARDRAIL.md"), "---\nname: tone\n---\nBe kind.\n");
    const r = await bundleStage({ repo, stage: "prod", out: fresh(), commit: COMMIT });
    expect("payloadFile" in r).toBe(true);
    expect(JSON.parse(readFileSync(join(r.out, "payload.json"), "utf8")).guardrails).toEqual([{ slug: "tone", md: "---\nname: tone\n---\nBe kind.\n" }]);
    expect(r.manifest.guardrails).toEqual(["tone"]);
    const disk = await bundleStage({ repo: copyFixture("agents-repo"), stage: "uat", out: fresh() });
    expect("payloadFile" in disk).toBe(false);
    expect(await bundleStage({ repo, stage: "nope", out: fresh(), commit: COMMIT }).catch((x) => x)).toBeInstanceOf(BundleUsageError);
  });
});
