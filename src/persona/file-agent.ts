/**
 * An agent.yaml that sits on disk: `$SLAUDE_HOME/agent.yaml` for the default
 * persona and `personas/<name>/agent.yaml` for a named one.
 *
 * It compiles with the same `parseAgentYaml` a synced agent.yaml does, and
 * yields the same three things a database-backed persona carries: the soul text
 * (prose plus the generated blocks), the compiled structure, and the definition.
 * Every reader that asks "is this persona defined by an agent.yaml" then works
 * for a file on disk with no change.
 *
 * `model`, `mcp`, `runsOn` and `userToken` are accepted. `model` and `mcp` are
 * carried as written; `runsOn` only warns, because a persona on disk has no
 * node label; `userToken` must be a `${PERSONA_*}` placeholder, resolved from
 * the environment here, so a token never sits in a file that may be committed.
 * What it cannot set yet: `provider`, `kbSources` and `background`. They stay
 * refused with a message that says where they live, because ignoring a key the
 * operator wrote is worse.
 *
 * Errors name the persona and the key, never a value.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_YAML, parseAgentYaml } from "./agent-def";
import { PayloadError, PERSONA_PLACEHOLDER_ONLY, type PersonaDefinition } from "./sync/payload";
import type { SoulData } from "../soul/data";

export interface FileAgent {
  /** Prose plus the blocks generated from `proactive` and `channels`. */
  soulMd: string;
  /** The compiled structure: what a SOUL.md persona gets from extraction. */
  soulJson: SoulData;
  definition: PersonaDefinition;
  /** The file's own `slackUserId`, resolved to a bare id; `config.json` is the fallback. */
  slackUserId?: string;
  /** The file's own `model`, when set. */
  model?: string;
  /** The file's `mcp` (`.mcp.json`-shaped) as written, placeholders unexpanded. */
  mcp?: unknown;
  /** The file's `userToken` placeholder, resolved from the environment. */
  userToken?: string;
  warnings: string[];
}

/** Where each refused key lives instead, for the message. */
const ELSEWHERE: Record<string, string> = {
  provider: "the environment",
  kbSources: "the installed knowledge bases",
  background: "the environment",
};

/** Files that hold the same things as agent.yaml and so cannot sit beside it. */
const COVERED = ["SOUL.md", "persona.yaml"] as const;

export function readFileAgent(dir: string, name: string, environ: Record<string, string | undefined> = process.env, isDefault: boolean = name === "default"): FileAgent | null {
  const file = join(dir, AGENT_YAML);
  if (!existsSync(file)) return null;
  const beside = COVERED.filter((f) => existsSync(join(dir, f)));
  if (beside.length) {
    throw new PayloadError(`persona '${name}': ${AGENT_YAML} cannot sit beside ${beside.join(", ")}; ${AGENT_YAML} replaces them, so move them away`);
  }
  const compiled = parseAgentYaml(name, readFileSync(file, "utf8"));
  const { spec } = compiled;
  const set: Record<string, unknown> = {
    provider: spec.provider,
    kbSources: spec.kbSources,
    background: spec.background,
  };
  for (const [key, value] of Object.entries(set)) {
    if (value !== undefined) {
      throw new PayloadError(
        `persona '${name}': agent.yaml ${key === "kbSources" || key === "background" ? `memory.${key}` : key} cannot be set in a file on disk yet; it comes from ${ELSEWHERE[key]}`,
      );
    }
  }
  // The default persona's machine-level file is `.mcp.json`, so `mcp.json` only conflicts for a named one.
  if (spec.mcp !== undefined && !isDefault && existsSync(join(dir, "mcp.json"))) {
    throw new PayloadError(`persona '${name}': ${AGENT_YAML} mcp cannot sit beside mcp.json; keep the servers in one place`);
  }
  const warnings = [...compiled.warnings];
  if (spec.runsOn !== undefined) warnings.push(`persona '${name}': ${AGENT_YAML} runsOn is ignored for a persona on disk`);
  let userToken: string | undefined;
  if (spec.userToken !== undefined) {
    if (isDefault) throw new PayloadError(`persona '${name}': ${AGENT_YAML} userToken is not used: the default persona does not post as a user`);
    if (!PERSONA_PLACEHOLDER_ONLY.test(spec.userToken)) {
      throw new PayloadError(`persona '${name}': ${AGENT_YAML} userToken must be a \${PERSONA_*} placeholder in a file on disk`);
    }
    const variable = spec.userToken.slice(2, -1);
    userToken = environ[variable];
    if (!userToken) throw new PayloadError(`persona '${name}': ${AGENT_YAML} userToken: environment variable ${variable} is not set`);
  }
  const { soulData, ...definition } = spec.definition;
  return {
    soulMd: spec.soul,
    soulJson: soulData,
    definition,
    ...(spec.slackUserId ? { slackUserId: spec.slackUserId } : {}),
    ...(spec.model !== undefined ? { model: spec.model } : {}),
    ...(spec.mcp !== undefined ? { mcp: spec.mcp } : {}),
    ...(userToken !== undefined ? { userToken } : {}),
    warnings,
  };
}
