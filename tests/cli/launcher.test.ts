import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const launcher = join(import.meta.dir, "../../bin/slaude.ts");
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "slaude-launcher-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

// An empty environment but for PATH, HOME and SLAUDE_HOME: proves each
// subcommand runs with no Slack, database or model variables set.
function run(args: string[]) {
  const r = Bun.spawnSync(["bun", launcher, ...args], {
    cwd: home,
    env: { PATH: process.env.PATH ?? "", HOME: home, SLAUDE_HOME: home },
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

describe("slaude subcommands for the former bun run scripts", () => {
  test("personas with no verb prints usage and exits 2", () => {
    const r = run(["personas"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("usage: personas");
  });

  test("validate passes on a home with a complete agent.yaml", () => {
    writeFileSync(
      join(home, "agent.yaml"),
      [
        "name: default",
        "soul: You are a test assistant.",
        "access:",
        "  manager: slack:user:U0EXAMPLE",
        "  approvers:",
        "    - { user: slack:user:U0EXAMPLE, scope: anything }",
        "  channels:",
        "    trusted: [slack:channel:C0EXAMPLE]",
        "mandate:",
        "  global: Answer questions.",
        "",
      ].join("\n"),
    );
    const r = run(["validate"]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("ok");
  });

  test("install with no slaude.json exits 0", () => {
    const r = run(["install"]);
    expect(r.code).toBe(0);
  });

  test("help lists the three commands", () => {
    const r = run(["--help"]);
    expect(r.out).toContain("slaude personas");
    expect(r.out).toContain("slaude install");
    expect(r.out).toContain("slaude validate");
  });
});
