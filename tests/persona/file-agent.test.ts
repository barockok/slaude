import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileAgent } from "../../src/persona/file-agent";
import { PayloadError } from "../../src/persona/sync/payload";
import { parseProactive } from "../../src/soul/proactive";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "file-agent-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const put = (f: string, text: string) => writeFileSync(join(dir, f), text);
const err = (f: () => unknown): Error => { try { f(); } catch (e) { return e as Error; } throw new Error("did not throw"); };

describe("readFileAgent", () => {
  test("no agent.yaml reads as null", () => {
    expect(readFileAgent(dir, "ana")).toBeNull();
  });

  test("compiles the soul, the structure and the definition", () => {
    put("agent.yaml", [
      "name: ana",
      "description: Handles support",
      "slackUserId: slack:user:U0ANA",
      "soul: |",
      "  You are Ana.",
      "access:",
      "  manager: slack:user:U0BOSS",
      "  channels:",
      "    trusted: [slack:channel:C0TEAM]",
      "skills: [triage]",
      "proactive:",
      "channels:",
      "  slack:channel:C0TEAM: { proactive: true }",
      "",
    ].join("\n"));
    const a = readFileAgent(dir, "ana")!;
    expect(a.slackUserId).toBe("U0ANA");
    expect(a.soulJson.manager.userId).toBe("U0BOSS");
    expect(a.soulJson.trustedChannels).toEqual(["C0TEAM"]);
    expect(a.definition).toEqual({ description: "Handles support", skills: ["triage"] });
    expect(a.soulMd.startsWith("You are Ana.")).toBe(true);
    const p = parseProactive(a.soulMd);
    expect(p.channels).toEqual({ C0TEAM: true });
    expect(a.warnings).toEqual([]);
  });

  test("SOUL.md or persona.yaml beside it is refused", () => {
    put("agent.yaml", "name: ana\nsoul: x\n");
    put("SOUL.md", "old");
    const e = err(() => readFileAgent(dir, "ana"));
    expect(e).toBeInstanceOf(PayloadError);
    expect(e.message).toContain("SOUL.md");
  });

  test("config.json beside it is fine, and so is mcp.json when the file sets no mcp", () => {
    put("agent.yaml", "name: ana\nsoul: x\n");
    put("config.json", "{}");
    put("mcp.json", "{}");
    const a = readFileAgent(dir, "ana")!;
    expect(a.mcp).toBeUndefined();
    expect(a.model).toBeUndefined();
    expect(a.userToken).toBeUndefined();
    expect(a.warnings).toEqual([]);
  });

  test("model is carried", () => {
    put("agent.yaml", "name: ana\nsoul: x\nmodel: provider/m\n");
    expect(readFileAgent(dir, "ana")!.model).toBe("provider/m");
  });

  test("mcp is carried as written, placeholders unexpanded", () => {
    put("agent.yaml", "name: ana\nsoul: x\nmcp:\n  mcpServers:\n    s: { type: http, url: \"https://x.example/${PERSONA_ANA_PATH}\" }\n");
    const a = readFileAgent(dir, "ana")!;
    expect(a.mcp).toEqual({ mcpServers: { s: { type: "http", url: "https://x.example/${PERSONA_ANA_PATH}" } } });
  });

  test("mcp beside mcp.json is refused", () => {
    put("agent.yaml", "name: ana\nsoul: x\nmcp:\n  mcpServers: {}\n");
    put("mcp.json", "{}");
    const e = err(() => readFileAgent(dir, "ana"));
    expect(e).toBeInstanceOf(PayloadError);
    expect(e.message).toBe("persona 'ana': agent.yaml mcp cannot sit beside mcp.json; keep the servers in one place");
  });

  test("the default persona's mcp is not checked against a mcp.json (its machine file is .mcp.json)", () => {
    put("agent.yaml", "name: default\nsoul: x\nmcp:\n  mcpServers: {}\n");
    put("mcp.json", "{}");
    expect(readFileAgent(dir, "default")!.mcp).toEqual({ mcpServers: {} });
  });

  test("runsOn is accepted with a warning and not carried", () => {
    put("agent.yaml", "name: ana\nsoul: x\nrunsOn: finance\n");
    const a = readFileAgent(dir, "ana")!;
    expect(a.warnings).toEqual(["persona 'ana': agent.yaml runsOn is ignored for a persona on disk"]);
  });

  test("userToken resolves a PERSONA_ placeholder from the environment", () => {
    put("agent.yaml", "name: ana\nsoul: x\nuserToken: \"${PERSONA_ANA_XOXP}\"\n");
    expect(readFileAgent(dir, "ana", { PERSONA_ANA_XOXP: "tok-seam" })!.userToken).toBe("tok-seam");
  });

  test("a literal userToken is refused without echoing it", () => {
    put("agent.yaml", "name: ana\nsoul: x\nuserToken: literal-value-seam\n");
    const e = err(() => readFileAgent(dir, "ana", {}));
    expect(e).toBeInstanceOf(PayloadError);
    expect(e.message).toBe("persona 'ana': agent.yaml userToken must be a ${PERSONA_*} placeholder in a file on disk");
    expect(e.message).not.toContain("literal-value-seam");
  });

  test("a placeholder outside PERSONA_ is refused", () => {
    put("agent.yaml", "name: ana\nsoul: x\nuserToken: \"${SLAUDE_MASTER_KEY}\"\n");
    expect(err(() => readFileAgent(dir, "ana", { SLAUDE_MASTER_KEY: "k" })).message).toContain("must be a ${PERSONA_*} placeholder");
  });

  test("an unset or empty placeholder variable is named", () => {
    put("agent.yaml", "name: ana\nsoul: x\nuserToken: \"${PERSONA_ANA_XOXP}\"\n");
    expect(err(() => readFileAgent(dir, "ana", {})).message).toBe("persona 'ana': agent.yaml userToken: environment variable PERSONA_ANA_XOXP is not set");
    expect(err(() => readFileAgent(dir, "ana", { PERSONA_ANA_XOXP: "" })).message).toContain("PERSONA_ANA_XOXP is not set");
  });

  test("the default persona has no user token", () => {
    put("agent.yaml", "name: default\nsoul: x\nuserToken: \"${PERSONA_DEFAULT_XOXP}\"\n");
    expect(err(() => readFileAgent(dir, "default", { PERSONA_DEFAULT_XOXP: "t" })).message).toContain("the default persona does not post as a user");
  });

  for (const [yaml, key, where] of [
    ["provider:\n  apiKey: env://PERSONA_ANA_KEY\n", "provider", "environment"],
    ["memory:\n  kbSources: [kb-a]\n", "memory.kbSources", "knowledge bases"],
    ["memory:\n  background: { budgetUsd: 2 }\n", "memory.background", "environment"],
  ] as const) {
    test(`${key} is refused and says where it lives`, () => {
      put("agent.yaml", `name: ana\nsoul: x\n${yaml}`);
      const e = err(() => readFileAgent(dir, "ana"));
      expect(e).toBeInstanceOf(PayloadError);
      expect(e.message).toContain(`agent.yaml ${key} cannot be set in a file on disk yet`);
      expect(e.message).toContain(where);
    });
  }

  test("a malformed file throws with the persona and the key", () => {
    mkdirSync(join(dir, "x"));
    put("agent.yaml", "name: ana\nsoul: x\naccess:\n  manager: 12\n");
    const e = err(() => readFileAgent(dir, "ana"));
    expect(e).toBeInstanceOf(PayloadError);
    expect(e.message).toContain("persona 'ana'");
  });
});
