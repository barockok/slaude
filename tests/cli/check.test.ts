import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../src/cli/check";
import { cleanupFixtureCopies, copyFixture, runSlaude } from "../helpers/agents-repo";

afterEach(cleanupFixtureCopies);

function run(argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  return main(argv, { log: (m) => out.push(m), error: (m) => err.push(m) }).then((code) => ({ code, out: out.join("\n"), err: err.join("\n") }));
}

describe("slaude check main", () => {
  test("0 on the fixture", async () => {
    const r = await run([copyFixture("agents-repo")]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("stage uat: ok");
  });

  test("1 when a rule fails", async () => {
    const dir = copyFixture("agents-repo");
    writeFileSync(join(dir, "personas/default/agent.yaml"), readFileSync(join(dir, "personas/default/agent.yaml"), "utf8") + "bogus: 1\n");
    const r = await run([dir, "--stage", "uat"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("bogus");
  });

  test("2 for usage errors and a missing slaude.yaml", async () => {
    expect((await run([])).code).toBe(2);
    expect((await run(["a", "b"])).code).toBe(2);
    expect((await run(["a", "--bogus"])).err).toContain("unknown option");
    expect((await run(["a", "--stage"])).err).toContain("--stage needs a name");
    const dir = copyFixture("agents-repo");
    expect((await run([dir, "--stage", "nope"])).code).toBe(2);
    rmSync(join(dir, "slaude.yaml"));
    const r = await run([dir]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("no slaude.yaml");
  });

  test("--json prints the report", async () => {
    const dir = copyFixture("agents-repo");
    const r = await run([dir, "--json"]);
    const j = JSON.parse(r.out);
    expect(j.ok).toBe(true);
    expect(j.stages.map((s: any) => s.name)).toEqual(["uat", "prod"]);
    expect(j.stages[0]).toHaveProperty("errors");
    expect(j.stages[0]).toHaveProperty("warnings");
  });

  test("default deps print to the console", async () => {
    const orig = console.log;
    const lines: string[] = [];
    console.log = (m: string) => lines.push(m);
    try {
      expect(await main([copyFixture("agents-repo")])).toBe(0);
      expect(await main([])).toBe(2);
    } finally {
      console.log = orig;
    }
    expect(lines.join("\n")).toContain("stage uat");
  });
});

describe("slaude check, spawned", () => {
  test("exit 0 on the fixture, 1 on a broken copy, 2 without slaude.yaml, --json parses", async () => {
    const dir = copyFixture("agents-repo");
    expect((await runSlaude(["check", dir])).code).toBe(0);
    const j = await runSlaude(["check", dir, "--json"]);
    expect(JSON.parse(j.stdout).ok).toBe(true);
    writeFileSync(join(dir, "personas/default/agent.yaml"), readFileSync(join(dir, "personas/default/agent.yaml"), "utf8") + "bogus: 1\n");
    const bad = await runSlaude(["check", dir]);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain("personas/default/agent.yaml");
    rmSync(join(dir, "slaude.yaml"));
    const none = await runSlaude(["check", dir]);
    expect(none.code).toBe(2);
    expect(none.stderr).toContain("no slaude.yaml");
  });
});
