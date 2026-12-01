import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAgentYaml } from "../../src/persona/agent-def";
import { checkDiskPersonas, soulOnlyPersonas, STARTER_AGENT_YAML } from "../../src/persona/disk-check";
import { readFileAgent } from "../../src/persona/file-agent";
import { validateSoul } from "../../src/soul/validate";

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "disk-check-")); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });
const put = (rel: string, text: string) => {
  const f = join(home, rel);
  mkdirSync(join(f, ".."), { recursive: true });
  writeFileSync(f, text);
};

describe("the starter agent.yaml", () => {
  test("compiles, and says what is missing before going live", () => {
    const { spec } = parseAgentYaml("default", STARTER_AGENT_YAML);
    expect(spec.name).toBe("default");
    put("agent.yaml", STARTER_AGENT_YAML);
    const a = readFileAgent(home, "default")!;
    const r = validateSoul(a.soulJson, a.soulMd);
    expect(r.ok).toBe(false);
    expect(r.missing).toContain("manager.userId");
  });
});

describe("checkDiskPersonas", () => {
  test("a bare home gets the starter, once", () => {
    expect(checkDiskPersonas(home).seeded).toBe(join(home, "agent.yaml"));
    expect(readFileSync(join(home, "agent.yaml"), "utf8")).toBe(STARTER_AGENT_YAML);
    expect(checkDiskPersonas(home)).toEqual({});
  });

  test("a SOUL.md with no agent.yaml stops, naming the persona and the command", () => {
    put("SOUL.md", "# old");
    expect(() => checkDiskPersonas(home)).toThrow(/'default'.*slaude personas migrate/s);
    expect(existsSync(join(home, "agent.yaml"))).toBe(false);
  });

  test("a named persona with only a SOUL.md stops too, and the default does not hide it", () => {
    put("agent.yaml", "name: default\nsoul: x\n");
    put("personas/sam/SOUL.md", "# old");
    put("personas/ok/agent.yaml", "name: ok\nsoul: x\n");
    expect(soulOnlyPersonas(home)).toEqual(["sam"]);
    expect(() => checkDiskPersonas(home)).toThrow(/'sam'/);
  });

  test("a home with an agent.yaml is left alone", () => {
    put("agent.yaml", "name: default\nsoul: x\n");
    expect(checkDiskPersonas(home)).toEqual({});
  });
});

describe("checkDiskPersonas with a named default", () => {
  const ana = "name: ana\nsoul: x\n";

  test("nothing is seeded on a bare home, and the named directory is enough", () => {
    put("personas/ana/agent.yaml", ana);
    expect(checkDiskPersonas(home, join(home, "personas"), "ana")).toEqual({});
    expect(existsSync(join(home, "agent.yaml"))).toBe(false);
  });

  test("a missing directory is an error, never a seeded starter", () => {
    expect(() => checkDiskPersonas(home, join(home, "personas"), "ana")).toThrow(/SLAUDE_DEFAULT_PERSONA='ana'.*does not exist/);
    expect(existsSync(join(home, "agent.yaml"))).toBe(false);
  });

  test("an agent.yaml or SOUL.md in the home is refused", () => {
    put("personas/ana/agent.yaml", ana);
    put("agent.yaml", "name: default\nsoul: x\n");
    expect(() => checkDiskPersonas(home, join(home, "personas"), "ana")).toThrow(/\$SLAUDE_HOME\/agent\.yaml also defines one/);
    rmSync(join(home, "agent.yaml"));
    put("SOUL.md", "# old");
    expect(() => checkDiskPersonas(home, join(home, "personas"), "ana")).toThrow(/SOUL\.md also defines one/);
  });

  test("a name that differs from the variable is refused, naming both", () => {
    put("personas/ana/agent.yaml", "name: bea\nsoul: x\n");
    expect(() => checkDiskPersonas(home, join(home, "personas"), "ana")).toThrow(/'ana'.*name: 'bea'/);
  });

  test("a SOUL.md-only named persona elsewhere still stops; the home SOUL.md is not double reported", () => {
    put("personas/ana/agent.yaml", ana);
    put("personas/sam/SOUL.md", "# old");
    expect(soulOnlyPersonas(home, join(home, "personas"), "ana")).toEqual(["sam"]);
    expect(() => checkDiskPersonas(home, join(home, "personas"), "ana")).toThrow(/'sam'/);
  });
});
