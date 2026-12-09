import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseAgentYaml } from "../../src/persona/agent-def";
import { __resetPersonaRegistry, setPersonaRegistry, type PersonaRegistry } from "../../src/persona/registry";
import type { Persona } from "../../src/persona/types";
import { thresholds } from "../../src/proactive/channel-compact";

const YAML = `
name: ana
slackUserId: UANA1
soul: You are Ana.
channels:
  C0EXAMPLE: { proactive: true, compactAt: 80000 }
  C0OFF: { proactive: true, compactAt: 0 }
  C0PLAIN: { proactive: true }
`;

function registry(p: Persona): PersonaRegistry {
  return {
    lookupByUserId: (id) => (id === p.slackUserId ? p : null),
    lookupByName: (n) => (n === p.name ? p : null),
    list: () => [p],
    isMultiPersonaMode: () => true,
    isManaged: () => true,
    tombstonedPersonaFor: () => null,
    defaultPersona: () => ({ model: null, mcp: null, definition: null }),
  };
}
function persona(): Persona {
  const { spec } = parseAgentYaml("ana", YAML);
  const { soulData, ...definition } = spec.definition;
  return {
    name: "ana", slackUserId: "UANA1", soulMd: spec.soul, config: { slackUserId: "UANA1", name: "ana" },
    outClient: null, model: null, runsOn: null, provider: null, kbSources: null, background: null, mcp: null,
    soulJson: soulData, definition,
  };
}

const NAMES = ["SLAUDE_CHANNEL_COMPACT_TOKENS", "SLAUDE_CHANNEL_COMPACT_HARD_TOKENS"];
beforeEach(() => setPersonaRegistry(registry(persona())));
afterEach(() => {
  __resetPersonaRegistry();
  for (const n of NAMES) delete process.env[n];
});

describe("thresholds", () => {
  test("the deployment defaults where a channel sets none", () => {
    expect(thresholds("ana", "C0PLAIN")).toEqual({ soft: 60_000, hard: 120_000 });
    process.env.SLAUDE_CHANNEL_COMPACT_TOKENS = "1000";
    process.env.SLAUDE_CHANNEL_COMPACT_HARD_TOKENS = "5000";
    expect(thresholds("ana", "C0PLAIN")).toEqual({ soft: 1000, hard: 5000 });
  });
  test("a channel's compactAt is the soft one and twice it the hard one", () => {
    expect(thresholds("ana", "C0EXAMPLE")).toEqual({ soft: 80_000, hard: 160_000 });
  });
  test("compactAt 0 is off for the channel", () => {
    expect(thresholds("ana", "C0OFF")).toBeNull();
  });
  test("a deployment soft threshold of 0 is off, and a hard one below the soft one is raised to it", () => {
    process.env.SLAUDE_CHANNEL_COMPACT_TOKENS = "0";
    expect(thresholds("ana", "C0PLAIN")).toBeNull();
    process.env.SLAUDE_CHANNEL_COMPACT_TOKENS = "90000";
    process.env.SLAUDE_CHANNEL_COMPACT_HARD_TOKENS = "50000";
    expect(thresholds("ana", "C0PLAIN")).toEqual({ soft: 90_000, hard: 90_000 });
  });
});
