import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { cleanupFixtureCopies, copyFixture, runSlaude } from "../helpers/agents-repo";

afterEach(cleanupFixtureCopies);

describe("tests/helpers/agents-repo", () => {
  test("copyFixture gives a private copy and cleanup removes it", () => {
    const a = copyFixture("agents-repo");
    const b = copyFixture("agents-repo");
    expect(a).not.toBe(b);
    expect(existsSync(join(a, "slaude.yaml"))).toBe(true);
    cleanupFixtureCopies();
    expect(existsSync(a)).toBe(false);
  });

  test("runSlaude spawns the launcher and reports code, stdout and stderr", async () => {
    const r = await runSlaude(["--help"], { env: { SLAUDE_HOME: "/nonexistent" } });
    expect(r.code).toBe(0);
    expect(r.stdout + r.stderr).toContain("slaude");
  });
});
