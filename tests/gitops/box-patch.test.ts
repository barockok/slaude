import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseBoxYaml } from "../../src/box/definition";
import { applyBoxPatch, materializeBoxes, resolveBoxes } from "../../src/gitops/box-patch";
import { cleanupFixtureCopies, copyFixture } from "../helpers/agents-repo";

afterEach(cleanupFixtureCopies);

const BASE = `version: 1
name: dev
image:
  ref: registry.example/boxes/dev@sha256:${"a".repeat(64)}
tier: gvisor
egress:
  allow: [a.example.com, b.example.com]
env:
  KEEP: one
  DROP: two
resources:
  cpu: 2
  memoryMb: 2048
refresh:
  force: false
`;

const patch = (p: string) => parseBoxYaml("dev", applyBoxPatch("dev", "prod", BASE, p));

describe("applyBoxPatch", () => {
  test("egress is replaced whole, never concatenated", () => {
    const b = patch("egress:\n  allow: [c.example.com]\n");
    expect(b.policy.egress.allow).toEqual(["c.example.com"]);
  });

  test("env merges by name, null removes", () => {
    const b = patch("env:\n  ADD: three\n  DROP: null\n  KEEP: uno\n");
    expect(b.policy.env).toEqual({ ADD: "three", KEEP: "uno" });
  });

  test("resources and refresh are replaced whole", () => {
    const b = patch("resources:\n  cpu: 4\nrefresh:\n  force: true\n  note: new image\n");
    expect(b.policy.resources.cpu).toBe(4);
    expect(b.policy.resources.memoryMb).toBe(3072);
    expect(b.policy.refresh).toEqual({ force: true, note: "new image" });
  });

  test("null removes a replaced key, back to its default", () => {
    expect(patch("resources: null\n").policy.resources.memoryMb).toBe(3072);
  });

  test("an empty patch changes nothing", () => {
    expect(patch("").policy.egress.allow).toEqual(["a.example.com", "b.example.com"]);
    expect(patch("# nothing\n").policy.env).toEqual({ DROP: "two", KEEP: "one" });
  });

  test.each(["image", "tier", "mcp", "durable", "name", "bogus"])("key %s is refused", (k) => {
    expect(() => applyBoxPatch("dev", "prod", BASE, `${k}: x\n`)).toThrow(
      `box 'dev': stages/prod.yaml key '${k}' is not a stage key; a box stage patch may set only egress, env, resources, refresh`,
    );
  });

  test("shape errors name the box and the file", () => {
    expect(() => applyBoxPatch("dev", "prod", BASE, "- a\n")).toThrow("box 'dev': stages/prod.yaml must be a mapping");
    expect(() => applyBoxPatch("dev", "prod", BASE, "env: [a]\n")).toThrow("box 'dev': stages/prod.yaml env must be a mapping");
    expect(() => applyBoxPatch("dev", "prod", BASE, "env: { A: [x] }\n")).toThrow("box 'dev': stages/prod.yaml env.A must be a string or null");
    expect(() => applyBoxPatch("dev", "prod", BASE, "a: [\n")).toThrow("box 'dev': stages/prod.yaml is not valid YAML");
    expect(() => applyBoxPatch("dev", "prod", "- a\n", "env: {}\n")).toThrow("box 'dev': box.yaml must be a mapping");
  });

  test("the merged result is validated by the box schema", () => {
    expect(() => applyBoxPatch("dev", "prod", BASE, "egress:\n  allow: [not a host]\n")).toThrow("box 'dev' (stage prod):");
    expect(() => applyBoxPatch("dev", "prod", BASE, "env:\n  TOKEN: ghp_abcdefghijklmnopqrstuvwxyz0123456789\n")).toThrow("box 'dev' (stage prod):");
  });
});

describe("resolveBoxes", () => {
  test("the sync fixture's prod patch is applied", () => {
    const dir = copyFixture("agents-repo-sync");
    const [b] = resolveBoxes(dir, ["prod"], "prod");
    expect(b!.name).toBe("ruby-dev");
    expect(b!.patched).toBe(true);
    expect(parseBoxYaml("ruby-dev", b!.yaml).policy.egress.allow).toEqual(["registry.npmjs.org"]);
  });

  test("a stage without a patch keeps the authored text", () => {
    const dir = copyFixture("agents-repo-sync");
    const [b] = resolveBoxes(dir, ["prod", "uat"], "uat");
    expect(b!.patched).toBe(false);
    expect(b!.yaml).toBe(readFileSync(join(dir, "boxes/ruby-dev/box.yaml"), "utf8"));
  });

  test("a patch file that names no stage is refused", () => {
    const dir = copyFixture("agents-repo-sync");
    writeFileSync(join(dir, "boxes/ruby-dev/stages/qa.yaml"), "env: {}\n");
    expect(() => resolveBoxes(dir, ["prod"], "prod")).toThrow("box 'ruby-dev': stages/qa.yaml names no stage of slaude.yaml (stages: prod)");
    writeFileSync(join(dir, "boxes/ruby-dev/stages/notes.txt"), "x");
    expect(() => resolveBoxes(dir, ["prod"], "prod")).toThrow("stages/notes.txt names no stage");
  });

  test("no boxes folder, a stray file and a dot entry", () => {
    const dir = mkdtempSync(join(tmpdir(), "slaude-bp-"));
    try {
      expect(resolveBoxes(dir, ["prod"], "prod")).toEqual([]);
      mkdirSync(join(dir, "boxes/.hidden"), { recursive: true });
      writeFileSync(join(dir, "boxes/README.md"), "x");
      expect(resolveBoxes(dir, ["prod"], "prod")).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a box folder without box.yaml is skipped (box check reports it)", () => {
    const dir = copyFixture("agents-repo-sync");
    mkdirSync(join(dir, "boxes/empty"));
    expect(resolveBoxes(dir, ["prod"], "prod").map((b) => b.name)).toEqual(["ruby-dev"]);
  });
});

describe("materializeBoxes", () => {
  test("copies each box with the patched box.yaml and no stages folder", () => {
    const dir = copyFixture("agents-repo-sync");
    writeFileSync(join(dir, "boxes/ruby-dev/Dockerfile"), "FROM scratch\n");
    const out = mkdtempSync(join(tmpdir(), "slaude-bp-out-"));
    try {
      materializeBoxes(dir, resolveBoxes(dir, ["prod"], "prod"), join(out, "boxes"));
      expect(existsSync(join(out, "boxes/ruby-dev/stages"))).toBe(false);
      expect(readFileSync(join(out, "boxes/ruby-dev/Dockerfile"), "utf8")).toBe("FROM scratch\n");
      expect(parseBoxYaml("ruby-dev", readFileSync(join(out, "boxes/ruby-dev/box.yaml"), "utf8")).policy.egress.allow).toEqual(["registry.npmjs.org"]);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
