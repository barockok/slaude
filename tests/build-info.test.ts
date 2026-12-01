import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readBuildInfo,
  initBuildInfo,
  getBuildInfo,
  bundlePrefix,
  __resetBuildInfoForTests,
} from "../src/build-info";
import { metrics } from "../src/metrics";
import { listFiles, sha256Hex, treeHash } from "../src/gitops/canonical";
import { writeBundleManifest } from "../src/gitops/bundle-manifest";
import pkg from "../package.json";

const sha = sha256Hex;
let home: string;
const logs: string[] = [];

/** Write a home holding `files` and a matching .bundle.json; returns the manifest. */
function bundleHome(files: Record<string, { body: string; exec?: boolean }>, over: Record<string, unknown> = {}) {
  const entries = Object.keys(files)
    .sort()
    .map((path) => {
      const f = files[path]!;
      const full = join(home, path);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, f.body);
      chmodSync(full, f.exec ? 0o755 : 0o644);
      return { path, sha256: sha(f.body), mode: (f.exec ? "x" : "-") as "x" | "-" };
    });
  const manifest = {
    version: 1,
    stage: "uat",
    mode: "disk",
    hash: treeHash(bundlePrefix("uat", "disk"), entries),
    source: "sha256:" + "a".repeat(64),
    commit: "c".repeat(40),
    slaude: "0.46.0",
    machine: "main",
    defaultPersona: "default",
    lock: null,
    personas: ["default"],
    guardrails: [],
    files: entries,
    ...over,
  };
  writeFileSync(join(home, ".bundle.json"), JSON.stringify(manifest));
  return manifest;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "build-info-"));
  __resetBuildInfoForTests();
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("readBuildInfo", () => {
  test("no .bundle.json: every field null, version set", () => {
    const b = readBuildInfo({ home, env: {} });
    expect(b).toEqual({
      version: pkg.version,
      image: null,
      stage: null,
      bundle: null,
      bundle_verified: null,
      source: null,
      commit: null,
      lock: null,
      revision: null,
    });
  });

  test("image comes from SLAUDE_RUNTIME_IMAGE, blank is null", () => {
    expect(readBuildInfo({ home, env: { SLAUDE_RUNTIME_IMAGE: " reg.example/slaude@sha256:abc " } }).image).toBe(
      "reg.example/slaude@sha256:abc",
    );
    expect(readBuildInfo({ home, env: { SLAUDE_RUNTIME_IMAGE: "  " } }).image).toBeNull();
  });

  test("valid bundle home: fields reported, verified true, extra files ignored", () => {
    const m = bundleHome({
      "agent.yaml": { body: "name: default\n" },
      "personas/ana/agent.yaml": { body: "name: ana\n" },
      "bin/run.sh": { body: "#!/bin/sh\n", exec: true },
    });
    writeFileSync(join(home, "db.sqlite"), "state, not part of the bundle");
    const b = readBuildInfo({ home, env: {} });
    expect(b.bundle).toBe(m.hash);
    expect(b.bundle_verified).toBe(true);
    expect(b.stage).toBe("uat");
    expect(b.source).toBe(m.source);
    expect(b.commit).toBe(m.commit);
    expect(b.lock).toBeNull();
  });

  test("a manifest written with the gitops helpers verifies", () => {
    mkdirSync(join(home, "personas/ana"), { recursive: true });
    writeFileSync(join(home, "agent.yaml"), "name: default\n");
    writeFileSync(join(home, "personas/ana/agent.yaml"), "name: ana\n");
    const files = listFiles(home);
    writeBundleManifest(home, {
      version: 1,
      stage: "prod",
      mode: "disk",
      hash: treeHash(bundlePrefix("prod", "disk"), files),
      source: "sha256:" + "b".repeat(64),
      commit: null,
      slaude: "0.46.0",
      machine: "main",
      defaultPersona: null,
      lock: null,
      personas: ["ana", "default"],
      guardrails: [],
      files,
    });
    const b = readBuildInfo({ home, env: {} });
    expect(b.bundle_verified).toBe(true);
    expect(b.stage).toBe("prod");
  });

  test("lock is the hash of slaude.lock bytes", () => {
    bundleHome({ "agent.yaml": { body: "name: default\n" } });
    writeFileSync(join(home, "slaude.lock"), "{}\n");
    expect(readBuildInfo({ home, env: {} }).lock).toBe("sha256:" + sha("{}\n"));
  });

  test("one byte changed: verified false in report mode", () => {
    bundleHome({ "agent.yaml": { body: "name: default\n" } });
    writeFileSync(join(home, "agent.yaml"), "name: defaulT\n");
    const b = readBuildInfo({ home, env: {} });
    expect(b.bundle_verified).toBe(false);
    expect(b.bundle).not.toBeNull();
  });

  test("missing listed file, changed exec bit, and a tampered hash are all unverified", () => {
    bundleHome({ "agent.yaml": { body: "a\n" }, "x.sh": { body: "b\n", exec: true } });
    chmodSync(join(home, "x.sh"), 0o644);
    expect(readBuildInfo({ home, env: {} }).bundle_verified).toBe(false);
    chmodSync(join(home, "x.sh"), 0o755);
    expect(readBuildInfo({ home, env: {} }).bundle_verified).toBe(true);
    rmSync(join(home, "agent.yaml"));
    expect(readBuildInfo({ home, env: {} }).bundle_verified).toBe(false);
    bundleHome({ "agent.yaml": { body: "a\n" } }, { hash: "sha256:" + "0".repeat(64) });
    expect(readBuildInfo({ home, env: {} }).bundle_verified).toBe(false);
  });

  test("enforce throws on a mismatch, passes when intact", () => {
    bundleHome({ "agent.yaml": { body: "name: default\n" } });
    expect(() => readBuildInfo({ home, env: { SLAUDE_BUNDLE_VERIFY: "enforce" } })).not.toThrow();
    writeFileSync(join(home, "agent.yaml"), "changed\n");
    expect(() => readBuildInfo({ home, env: { SLAUDE_BUNDLE_VERIFY: "enforce" } })).toThrow(/agent\.yaml|does not match/);
  });

  test("off skips the recompute", () => {
    bundleHome({ "agent.yaml": { body: "name: default\n" } });
    writeFileSync(join(home, "agent.yaml"), "changed\n");
    const b = readBuildInfo({ home, env: { SLAUDE_BUNDLE_VERIFY: "off" } });
    expect(b.bundle_verified).toBeNull();
    expect(b.bundle).not.toBeNull();
  });

  test("an unknown SLAUDE_BUNDLE_VERIFY value is refused", () => {
    expect(() => readBuildInfo({ home, env: { SLAUDE_BUNDLE_VERIFY: "strict" } })).toThrow(/SLAUDE_BUNDLE_VERIFY/);
  });

  test("an unreadable .bundle.json reports null bundle fields, not a crash (report) or a throw (enforce)", () => {
    writeFileSync(join(home, ".bundle.json"), "{not json");
    expect(readBuildInfo({ home, env: {} }).bundle).toBeNull();
    expect(() => readBuildInfo({ home, env: { SLAUDE_BUNDLE_VERIFY: "enforce" } })).toThrow(/\.bundle\.json/);
    writeFileSync(join(home, ".bundle.json"), JSON.stringify({ hash: 5 }));
    expect(readBuildInfo({ home, env: {} }).bundle).toBeNull();
  });
});

describe("initBuildInfo", () => {
  test("caches the report, sets slaude_build_info, and warns for a managed tenant", () => {
    const m = bundleHome({ "agent.yaml": { body: "name: default\n" } });
    const warn = (s: string) => logs.push(s);
    logs.length = 0;
    const b = initBuildInfo({ home, env: {}, managed: true, warn });
    expect(getBuildInfo()).toBe(b);
    const text = metrics.render();
    expect(text).toContain(
      `slaude_build_info{bundle="${m.hash.slice(7, 19)}",lock="none",version="${pkg.version}"} 1`,
    );
    expect(logs.length).toBe(1);
    expect(logs[0]).toContain(".bundle.json");
  });

  test("no bundle: bundle and lock labels are none, no warning", () => {
    logs.length = 0;
    initBuildInfo({ home, env: {}, managed: true, warn: (s) => logs.push(s) });
    expect(metrics.render()).toContain(`slaude_build_info{bundle="none",lock="none",version="${pkg.version}"} 1`);
    expect(logs).toEqual([]);
  });

  test("getBuildInfo before init reads lazily", () => {
    expect(getBuildInfo().version).toBe(pkg.version);
  });
});
