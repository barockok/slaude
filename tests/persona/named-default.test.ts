import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { env } from "../../src/config/env";
import { paths } from "../../src/config/home";
import { PERSONA_NAME_RE } from "../../src/persona/sync/payload";
import { __resetPersonaRegistry, __setPersonaStateLoader, getPersonaRegistry, loadPersonaRegistry, managedPersonaDefinition, refreshPersonaState } from "../../src/persona/registry";
import { personaSoulText } from "../../src/persona/soul-source";
import { compiledSoulFor } from "../../src/soul/per-persona";
import { readFileAgent } from "../../src/persona/file-agent";

let root: string;
let prevHome: string;
let prevPersonas: string;
let prevVar: string | undefined;

const put = (rel: string, text: string) => {
  const f = join(root, rel);
  mkdirSync(join(f, ".."), { recursive: true });
  writeFileSync(f, text);
};
const agent = (name: string, soul = "You are Ana.") => `name: ${name}\nsoul: |\n  ${soul}\naccess:\n  manager: slack:user:U0BOSS\n`;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "slaude-named-default-"));
  prevHome = paths.home;
  prevPersonas = paths.personas;
  prevVar = process.env.SLAUDE_DEFAULT_PERSONA;
  (paths as { home: string }).home = root;
  (paths as { personas: string }).personas = join(root, "personas");
  __resetPersonaRegistry();
});
afterEach(() => {
  (paths as { home: string }).home = prevHome;
  (paths as { personas: string }).personas = prevPersonas;
  if (prevVar === undefined) delete process.env.SLAUDE_DEFAULT_PERSONA;
  else process.env.SLAUDE_DEFAULT_PERSONA = prevVar;
  __resetPersonaRegistry();
  rmSync(root, { recursive: true, force: true });
});

describe("env.defaultPersona", () => {
  test("unset, empty and `default` mean the home form; a valid name is returned; a bad one throws", () => {
    delete process.env.SLAUDE_DEFAULT_PERSONA;
    expect(env.defaultPersona()).toBeUndefined();
    process.env.SLAUDE_DEFAULT_PERSONA = "  ";
    expect(env.defaultPersona()).toBeUndefined();
    process.env.SLAUDE_DEFAULT_PERSONA = "default";
    expect(env.defaultPersona()).toBeUndefined();
    process.env.SLAUDE_DEFAULT_PERSONA = "ana-2";
    expect(env.defaultPersona()).toBe("ana-2");
    process.env.SLAUDE_DEFAULT_PERSONA = "Ana Bell";
    expect(() => env.defaultPersona()).toThrow(/SLAUDE_DEFAULT_PERSONA must be a persona name/);
  });

  test("its name rule is the persona name rule", () => {
    const src = readFileSync(join(import.meta.dir, "../../src/config/env.ts"), "utf8");
    expect(src).toContain(`const DEFAULT_PERSONA_NAME_RE = ${PERSONA_NAME_RE.toString()};`);
  });
});

describe("a named default persona", () => {
  test("loads as the default, with the id `default`, and is not listed as a named persona", () => {
    process.env.SLAUDE_DEFAULT_PERSONA = "ana";
    put("personas/ana/agent.yaml", agent("ana"));
    put("personas/bob/agent.yaml", "name: bob\nslackUserId: slack:user:U0BOB\nsoul: x\n");
    const r = loadPersonaRegistry();
    expect(r.list().map((p) => p.name)).toEqual(["bob"]);
    expect(r.lookupByName("ana")).toBeNull();
    const d = r.defaultPersona!()!;
    expect(d.soulMd).toContain("You are Ana.");
    expect((d.soulJson as { manager: { userId: string } }).manager.userId).toBe("U0BOSS");
    expect(managedPersonaDefinition(undefined, r)).toEqual(d.definition ?? null);
  });

  test("the readers see it as `default`: soul text and access", async () => {
    process.env.SLAUDE_DEFAULT_PERSONA = "ana";
    put("personas/ana/agent.yaml", agent("ana"));
    __setPersonaStateLoader(async () => ({ registry: loadPersonaRegistry(), managed: null }));
    expect(await refreshPersonaState("default")).toBe(true);
    expect(personaSoulText()).toContain("You are Ana.");
    expect(compiledSoulFor("default")?.manager.userId).toBe("U0BOSS");
    expect(getPersonaRegistry().lookupByName("ana")).toBeNull();
  });

  test("the file's name must be the variable's: the refusal names both", () => {
    process.env.SLAUDE_DEFAULT_PERSONA = "ana";
    put("personas/ana/agent.yaml", agent("bea"));
    expect(() => loadPersonaRegistry()).toThrow(/SLAUDE_DEFAULT_PERSONA='ana'.*personas\/ana\/agent\.yaml says name: 'bea'/);
  });

  test("a file with no name is refused the same way", () => {
    process.env.SLAUDE_DEFAULT_PERSONA = "ana";
    put("personas/ana/agent.yaml", "soul: x\n");
    expect(() => loadPersonaRegistry()).toThrow(/says name: \(none\)/);
  });

  test("a missing directory is an error", () => {
    process.env.SLAUDE_DEFAULT_PERSONA = "ana";
    expect(() => loadPersonaRegistry()).toThrow(/SLAUDE_DEFAULT_PERSONA='ana' but personas\/ana\/agent\.yaml does not exist/);
  });

  test("both forms present is refused", () => {
    process.env.SLAUDE_DEFAULT_PERSONA = "ana";
    put("personas/ana/agent.yaml", agent("ana"));
    put("agent.yaml", agent("default"));
    expect(() => loadPersonaRegistry()).toThrow(/\$SLAUDE_HOME\/agent\.yaml also defines one/);
  });

  test("a SOUL.md in the home is a second definition too", () => {
    process.env.SLAUDE_DEFAULT_PERSONA = "ana";
    put("personas/ana/agent.yaml", agent("ana"));
    put("SOUL.md", "# old");
    expect(() => loadPersonaRegistry()).toThrow(/\$SLAUDE_HOME\/SOUL\.md also defines one/);
  });

  test("a file that is not YAML is left to the agent.yaml loader", () => {
    process.env.SLAUDE_DEFAULT_PERSONA = "ana";
    put("personas/ana/agent.yaml", "name: [unclosed\n");
    expect(() => loadPersonaRegistry()).toThrow(/persona 'ana': agent\.yaml is not valid YAML/);
  });

  test("userToken is refused for it as for the default, mcp.json beside it is not a clash", () => {
    process.env.SLAUDE_DEFAULT_PERSONA = "ana";
    put("personas/ana/agent.yaml", `${agent("ana")}userToken: \${PERSONA_X}\n`);
    expect(() => loadPersonaRegistry()).toThrow(/persona 'ana'.*does not post as a user/);
    put("personas/ana/agent.yaml", `${agent("ana")}mcp:\n  mcpServers: {}\n`);
    put("personas/ana/mcp.json", "{}");
    expect(readFileAgent(join(root, "personas/ana"), "ana", process.env, true)).not.toBeNull();
    expect(() => readFileAgent(join(root, "personas/ana"), "ana", process.env, false)).toThrow(/mcp cannot sit beside mcp\.json/);
  });
});

describe("with the variable unset", () => {
  test("$SLAUDE_HOME/agent.yaml with `name: default` still works, and personas/ is unchanged", () => {
    delete process.env.SLAUDE_DEFAULT_PERSONA;
    put("agent.yaml", agent("default", "You are the default."));
    put("personas/ana/agent.yaml", "name: ana\nslackUserId: slack:user:U0ANA\nsoul: x\n");
    const r = loadPersonaRegistry();
    expect(r.list().map((p) => p.name)).toEqual(["ana"]);
    expect(r.defaultPersona!()!.soulMd).toContain("You are the default.");
  });

  test("the variable set to `default` is the same as unset", () => {
    process.env.SLAUDE_DEFAULT_PERSONA = "default";
    put("agent.yaml", agent("default", "You are the default."));
    expect(loadPersonaRegistry().defaultPersona!()!.soulMd).toContain("You are the default.");
  });
});
