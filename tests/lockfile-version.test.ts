import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { isV2Lock } from "../src/config/lockfile-version";

describe("isV2Lock", () => {
  const dir = mkdtempSync(join(tmpdir(), "slaude-lockver-"));
  const write = (body: string) => {
    const p = join(dir, "slaude.lock");
    writeFileSync(p, body);
    return p;
  };

  test("true for a version 2 lock", () => {
    expect(isV2Lock(write(JSON.stringify({ version: 2, manifest_sha256: "a".repeat(64) })))).toBe(true);
  });
  test("false for version 1, garbage and a missing file", () => {
    expect(isV2Lock(write(JSON.stringify({ version: 1, generated_at: "x" })))).toBe(false);
    expect(isV2Lock(write("{not-json"))).toBe(false);
    rmSync(dir, { recursive: true, force: true });
    expect(isV2Lock(join(dir, "slaude.lock"))).toBe(false);
  });
});
