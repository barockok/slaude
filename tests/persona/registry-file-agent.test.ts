import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { paths } from "../../src/config/home";
import { loadExternalMcp, sessionExternalMcp } from "../../src/gateway/core/external-mcp";
import {
  managedPersonaModel,
  __resetPersonaRegistry,
  __setPersonaStateLoader,
  getPersonaRegistry,
  loadPersonaRegistry,
  managedPersonaDefinition,
  refreshPersonaState,
  skillsAllowedFor,
} from "../../src/persona/registry";
import { personaSoulText } from "../../src/persona/soul-source";
import { compiledSoulFor, soulDataFor } from "../../src/soul/per-persona";
import { soulData } from "../../src/soul/extract";
import { loadSoul } from "../../src/soul/loader";
import { channelSessionOn, proactiveRead } from "../../src/soul/proactive";

let root: string;
let prevHome: string;
let prevPersonas: string;

const put = (path: string, text: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "slaude-file-agent-"));
  prevHome = paths.home;
  prevPersonas = paths.personas;
  (paths as { home: string }).home = root;
  (paths as { personas: string }).personas = join(root, "personas");
  (paths as { soul: string }).soul = join(root, "SOUL.md");
  __resetPersonaRegistry();
  // The filesystem, whatever the database of a shared test run holds.
  __setPersonaStateLoader(async () => ({ registry: loadPersonaRegistry(), managed: null }));
});

afterEach(() => {
  (paths as { home: string }).home = prevHome;
  (paths as { personas: string }).personas = prevPersonas;
  (paths as { soul: string }).soul = join(prevHome, "SOUL.md");
  __resetPersonaRegistry();
  rmSync(root, { recursive: true, force: true });
});

const ANA = [
  "name: ana",
  "slackUserId: slack:user:U0ANA",
  "soul: |",
  "  You are Ana.",
  "access:",
  "  manager: slack:user:U0BOSS",
  "  channels:",
  "    trusted: [slack:channel:C0TEAM]",
  "skills: [triage]",
  "channels:",
  "  slack:channel:C0TEAM: { proactive: true }",
  "",
].join("\n");

describe("a persona directory with an agent.yaml", () => {
  test("loads with no SOUL.md and carries the compiled fields", () => {
    put(join(root, "personas/ana/agent.yaml"), ANA);
    const p = loadPersonaRegistry().lookupByName("ana")!;
    expect(p.slackUserId).toBe("U0ANA");
    expect(p.soulMd).toContain("You are Ana.");
    expect(p.definition).toEqual({ skills: ["triage"] });
    expect((p.soulJson as { manager: { userId: string } }).manager.userId).toBe("U0BOSS");
    expect(p.outClient).toBeNull();
  });

  test("the token and the id come from config.json when the file has none", () => {
    put(join(root, "personas/ana/agent.yaml"), "name: ana\nsoul: x\n");
    put(join(root, "personas/ana/config.json"), JSON.stringify({ slackUserId: "U0CFG", userToken: "tok-seam" }));
    const p = loadPersonaRegistry().lookupByName("ana")!;
    expect(p.slackUserId).toBe("U0CFG");
    expect(p.outClient).not.toBeNull();
  });

  test("a config.json that does not read stops the load instead of dropping the token", () => {
    put(join(root, "personas/ana/agent.yaml"), "name: ana\nslackUserId: slack:user:U0ANA\nsoul: x\n");
    put(join(root, "personas/ana/config.json"), "{ not json");
    expect(() => loadPersonaRegistry()).toThrow(/config\.json is not a valid JSON object/);
  });

  test("no Slack user anywhere stops the load", () => {
    put(join(root, "personas/ana/agent.yaml"), "name: ana\nsoul: x\n");
    expect(() => loadPersonaRegistry()).toThrow(/no Slack user/);
  });

  test("a malformed file stops the load instead of skipping the persona", () => {
    put(join(root, "personas/ana/agent.yaml"), "name: ana\nsoul: x\nbogus: 1\n");
    expect(() => loadPersonaRegistry()).toThrow(/persona 'ana'/);
  });

  test("the readers see it as compiled: access is its own, soul text and proactive follow", async () => {
    put(join(root, "personas/ana/agent.yaml"), ANA);
    put(join(root, "SOUL.md"), "# Default\n\n## Trusted channels\n- <#C0DEFAULT>\n");
    await refreshPersonaState("default");
    expect(getPersonaRegistry().lookupByName("ana")).not.toBeNull();
    expect(personaSoulText("ana")).toContain("You are Ana.");
    expect(compiledSoulFor("ana")?.manager.userId).toBe("U0BOSS");
    expect(soulDataFor("ana").trustedChannels).toEqual(["C0TEAM"]);
    expect(managedPersonaDefinition("ana")).toEqual({ skills: ["triage"] });
    expect(skillsAllowedFor("ana")).toEqual(["triage"]);
    expect(channelSessionOn("ana", "C0TEAM")).toBe(true);
    expect(proactiveRead("ana")).toEqual(["C0TEAM"]);
  });

  test("a directory without one still reads SOUL.md as before", () => {
    put(join(root, "personas/old/SOUL.md"), "# Old\n");
    put(join(root, "personas/old/config.json"), JSON.stringify({ slackUserId: "U0OLD" }));
    const p = loadPersonaRegistry().lookupByName("old")!;
    expect(p.soulPath).toBeDefined();
    expect(p.definition).toBeUndefined();
    expect(managedPersonaDefinition("old")).toBeNull();
  });
});

describe("the default persona with $SLAUDE_HOME/agent.yaml", () => {
  const DEFAULT = [
    "name: default",
    "soul: |",
    "  You are the default.",
    "access:",
    "  manager: slack:user:U0BOSS",
    "  channels:",
    "    trusted: [slack:channel:C0HOME]",
    "proactive:",
    "  read: [slack:channel:C0HOME]",
    "channels:",
    "  slack:channel:C0HOME: { proactive: true }",
    "",
  ].join("\n");

  test("installs its soul text and structure with no model call", async () => {
    put(join(root, "agent.yaml"), DEFAULT);
    expect(await refreshPersonaState("default")).toBe(true);
    expect(personaSoulText()).toContain("You are the default.");
    expect(soulData().manager.userId).toBe("U0BOSS");
    expect(soulData().trustedChannels).toEqual(["C0HOME"]);
    expect(managedPersonaDefinition(undefined)).not.toBeNull();
    expect(compiledSoulFor("default")?.manager.userId).toBe("U0BOSS");
    expect(channelSessionOn("default", "C0HOME")).toBe(true);
    expect(getPersonaRegistry().isManaged()).toBe(false);
  });

  test("with no SOUL.md, nothing seeds a starter beside it", async () => {
    put(join(root, "agent.yaml"), DEFAULT);
    expect(loadSoul()).toBe("");
    expect(existsSync(join(root, "SOUL.md"))).toBe(false);
    expect(existsSync(join(root, "SOUL.md"))).toBe(false);
    // The boot order: prewarm, then the registry load; the file is still readable.
    expect(await refreshPersonaState("default")).toBe(true);
    expect(soulData().manager.userId).toBe("U0BOSS");
  });

  test("SOUL.md beside it is refused", () => {
    put(join(root, "agent.yaml"), DEFAULT);
    put(join(root, "SOUL.md"), "# old\n");
    expect(() => loadPersonaRegistry()).toThrow(/cannot sit beside SOUL\.md/);
  });

  test("without the file the default is read exactly as before", async () => {
    put(join(root, "SOUL.md"), "# Plain\n");
    await refreshPersonaState("default");
    expect(getPersonaRegistry().defaultPersona).toBeUndefined();
    expect(managedPersonaDefinition(undefined)).toBeNull();
    expect(compiledSoulFor("default")).toBeNull();
  });
});

describe("model, mcp and userToken in a file on disk", () => {
  const withMcp = (extra = "") => `name: ana\nslackUserId: slack:user:U0ANA\nsoul: x\n${extra}`;
  const MCP = "mcp:\n  mcpServers:\n    wiki: { type: http, url: \"https://wiki.example/mcp\", headers: { authorization: \"Bearer ${ANA_WIKI_TOKEN}\" } }\n";
  let saved: string | undefined;
  beforeEach(() => { saved = process.env.ANA_WIKI_TOKEN; process.env.ANA_WIKI_TOKEN = "wiki-secret-seam"; });
  afterEach(() => {
    if (saved === undefined) delete process.env.ANA_WIKI_TOKEN; else process.env.ANA_WIKI_TOKEN = saved;
    delete process.env.PERSONA_ANA_XOXP;
  });

  test("the file's model reaches managedPersonaModel; without one it stays undefined", () => {
    put(join(root, "personas/ana/agent.yaml"), withMcp("model: provider/m\n"));
    put(join(root, "personas/bob/agent.yaml"), "name: bob\nslackUserId: slack:user:U0BOB\nsoul: x\n");
    const r = loadPersonaRegistry();
    expect(managedPersonaModel("ana", r)).toBe("provider/m");
    expect(managedPersonaModel("bob", r)).toBeUndefined();
    expect(managedPersonaModel(undefined, r)).toBeUndefined();
  });

  test("the default file's model reaches managedPersonaModel", () => {
    put(join(root, "agent.yaml"), "name: default\nsoul: x\nmodel: provider/d\n");
    const r = loadPersonaRegistry();
    expect(managedPersonaModel(undefined, r)).toBe("provider/d");
    expect(managedPersonaModel("default", r)).toBe("provider/d");
  });

  test("mcp in the file is what loadExternalMcp returns, placeholders expanded", async () => {
    put(join(root, "personas/ana/agent.yaml"), withMcp(MCP));
    await refreshPersonaState("default");
    const m = loadExternalMcp("ana");
    expect(Object.keys(m.servers)).toEqual(["wiki"]);
    expect((m.servers.wiki as { headers: Record<string, string> }).headers.authorization).toBe("Bearer wiki-secret-seam");
    // expanding never mutates the snapshot
    expect(JSON.stringify(getPersonaRegistry().lookupByName("ana")!.mcp)).toContain("${ANA_WIKI_TOKEN}");
  });

  test("without mcp in the file, mcp.json is read as before", async () => {
    put(join(root, "personas/ana/agent.yaml"), withMcp());
    put(join(root, "personas/ana/mcp.json"), JSON.stringify({ mcpServers: { old: { type: "http", url: "https://old.example" } } }));
    await refreshPersonaState("default");
    expect(Object.keys(loadExternalMcp("ana").servers)).toEqual(["old"]);
    expect(loadExternalMcp("nobody").servers).toEqual({});
  });

  test("a file with mcp beside mcp.json stops the load", () => {
    put(join(root, "personas/ana/agent.yaml"), withMcp(MCP));
    put(join(root, "personas/ana/mcp.json"), "{}");
    expect(() => loadPersonaRegistry()).toThrow(/cannot sit beside mcp\.json/);
  });

  test("the default persona's mcp merges with the machine .mcp.json", async () => {
    put(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { machine: { type: "http", url: "https://m.example" } }, privateServices: ["machine"] }));
    put(join(root, "agent.yaml"), "name: default\nsoul: x\n" + MCP);
    await refreshPersonaState("default");
    const global = loadExternalMcp();
    const merged = sessionExternalMcp(undefined, global);
    expect(Object.keys(merged.servers).sort()).toEqual(["machine", "wiki"]);
    expect(merged.privateServices).toEqual(["machine"]);
    expect((merged.servers.wiki as { headers: Record<string, string> }).headers.authorization).toBe("Bearer wiki-secret-seam");
  });

  test("the default persona's mcp alone works with no .mcp.json", async () => {
    put(join(root, "agent.yaml"), "name: default\nsoul: x\n" + MCP);
    await refreshPersonaState("default");
    expect(Object.keys(sessionExternalMcp(undefined, loadExternalMcp()).servers)).toEqual(["wiki"]);
  });

  test("a server in both the file and .mcp.json stops the load", () => {
    put(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { wiki: { type: "http", url: "https://m.example" } } }));
    put(join(root, "agent.yaml"), "name: default\nsoul: x\n" + MCP);
    expect(() => loadPersonaRegistry()).toThrow("persona 'default': agent.yaml mcp server 'wiki' is also in .mcp.json; a server may be defined in one place only");
  });

  test("an unreadable .mcp.json is not this check's business", async () => {
    put(join(root, ".mcp.json"), "{ not json");
    put(join(root, "agent.yaml"), "name: default\nsoul: x\n" + MCP);
    await refreshPersonaState("default");
    expect(Object.keys(sessionExternalMcp(undefined, loadExternalMcp()).servers)).toEqual(["wiki"]);
  });

  test("a userToken placeholder builds the persona's own client", () => {
    process.env.PERSONA_ANA_XOXP = "tok-seam";
    put(join(root, "personas/ana/agent.yaml"), withMcp('userToken: "${PERSONA_ANA_XOXP}"\n'));
    const p = loadPersonaRegistry().lookupByName("ana")!;
    expect(p.outClient).not.toBeNull();
    expect(p.config.userToken).toBe("tok-seam");
  });

  test("an unset variable stops the load and names it", () => {
    put(join(root, "personas/ana/agent.yaml"), withMcp('userToken: "${PERSONA_ANA_XOXP}"\n'));
    expect(() => loadPersonaRegistry()).toThrow(/PERSONA_ANA_XOXP is not set/);
  });

  test("userToken in both agent.yaml and config.json is refused", () => {
    process.env.PERSONA_ANA_XOXP = "tok-seam";
    put(join(root, "personas/ana/agent.yaml"), withMcp('userToken: "${PERSONA_ANA_XOXP}"\n'));
    put(join(root, "personas/ana/config.json"), JSON.stringify({ userToken: "other-seam" }));
    expect(() => loadPersonaRegistry()).toThrow("persona 'ana': userToken is set in both agent.yaml and config.json; keep it in one place");
  });

  test("a runsOn warning is printed and nothing else changes", () => {
    const warn = console.warn;
    const seen: string[] = [];
    console.warn = (m: string) => { seen.push(m); };
    try {
      put(join(root, "personas/ana/agent.yaml"), withMcp("runsOn: finance\n"));
      const p = loadPersonaRegistry().lookupByName("ana")!;
      expect(p.runsOn).toBeUndefined();
    } finally { console.warn = warn; }
    expect(seen).toContain("[persona] persona 'ana': agent.yaml runsOn is ignored for a persona on disk");
  });
});
