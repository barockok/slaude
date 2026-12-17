import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseAgentYaml } from "../../src/persona/agent-def";
import { __resetPersonaRegistry, setPersonaRegistry, type PersonaRegistry } from "../../src/persona/registry";
import type { Persona } from "../../src/persona/types";
import { PayloadError } from "../../src/persona/sync/payload";
import { threadQuietMinutesFor, threadsModeFor } from "../../src/soul/threads-mode";

const YAML = `
name: ana
slackUserId: UANA1
soul: You are Ana.
channels:
  C0OWN: { proactive: true, threads: own, threadsQuietMinutes: 45 }
  C0OFF: { proactive: true, threads: off }
  C0LEGACY: { threads: legacy }
  C0QUIET: { threadsQuietMinutes: 5 }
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

beforeEach(() => setPersonaRegistry(registry(persona())));
afterEach(() => {
  __resetPersonaRegistry();
  delete process.env.SLAUDE_CHANNEL_THREADS;
  delete process.env.SLAUDE_THREAD_HANDOVER_QUIET_MINUTES;
});

describe("threadsModeFor", () => {
  test("a channel value wins", () => {
    process.env.SLAUDE_CHANNEL_THREADS = "off";
    expect(threadsModeFor("ana", "C0OWN")).toBe("own");
    expect(threadsModeFor("ana", "C0LEGACY")).toBe("legacy");
    process.env.SLAUDE_CHANNEL_THREADS = "own";
    expect(threadsModeFor("ana", "C0OFF")).toBe("off");
  });
  test("a channel that sets none, or an unknown one, takes the env default, then legacy", () => {
    expect(threadsModeFor("ana", "C0PLAIN")).toBe("legacy");
    expect(threadsModeFor("ana", "C0NOPE")).toBe("legacy");
    process.env.SLAUDE_CHANNEL_THREADS = "own";
    expect(threadsModeFor("ana", "C0PLAIN")).toBe("own");
    expect(threadsModeFor(null, "C0NOPE")).toBe("own");
  });
});

describe("threadQuietMinutesFor", () => {
  test("a channel value wins, then env, then 30", () => {
    process.env.SLAUDE_THREAD_HANDOVER_QUIET_MINUTES = "60";
    expect(threadQuietMinutesFor("ana", "C0OWN")).toBe(45);
    expect(threadQuietMinutesFor("ana", "C0QUIET")).toBe(5);
    expect(threadQuietMinutesFor("ana", "C0PLAIN")).toBe(60);
    delete process.env.SLAUDE_THREAD_HANDOVER_QUIET_MINUTES;
    expect(threadQuietMinutesFor("ana", "C0PLAIN")).toBe(30);
    expect(threadQuietMinutesFor("ana", "C0NOPE")).toBe(30);
  });
});

describe("threads in agent.yaml", () => {
  const doc = (extra: string) => `name: ana\nsoul: You are Ana.\n${extra}`;
  const msgOf = (yaml: string): string => {
    try {
      parseAgentYaml("ana", yaml);
    } catch (e) {
      expect(e).toBeInstanceOf(PayloadError);
      return (e as Error).message;
    }
    throw new Error("expected a refusal");
  };

  test("carried per channel as written; absent when not set", () => {
    const s = parseAgentYaml("ana", doc("channels:\n  slack:channel:C0A:\n    threads: own\n    threadsQuietMinutes: 45\n  C0B:\n    threads: off\n  C0C:\n    proactive: true\n")).spec.definition.soulData;
    expect(s.channelThreads).toEqual([
      { channel: "C0A", threads: "own", quietMinutes: 45 },
      { channel: "C0B", threads: "off" },
    ]);
  });

  test("a bad mode names the field and not the value", () => {
    const m = msgOf(doc("channels:\n  C0A:\n    threads: sneaky-value\n"));
    expect(m).toContain("threads");
    expect(m).toContain("legacy, own or off");
    expect(m).not.toContain("sneaky-value");
  });

  test("quiet minutes out of range or not whole are errors, not clamped", () => {
    for (const v of ["0", "1441", "-5", "1.5", "'30'"]) {
      const m = msgOf(doc(`channels:\n  C0A:\n    threadsQuietMinutes: ${v}\n`));
      expect(m).toContain("threadsQuietMinutes");
      expect(m).toContain("whole number from 1 to 1440");
    }
  });
});
