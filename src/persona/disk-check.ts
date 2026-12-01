/**
 * What a filesystem tenant's $SLAUDE_HOME must look like before it boots.
 *
 * A persona's structure (who manages it, who may approve, which channels it
 * trusts, its mandates) comes from its agent.yaml and from nowhere else. A
 * SOUL.md with no agent.yaml beside it would start with an empty access list
 * and look healthy, so the process stops instead, and says which command
 * converts it. A fresh home gets a starter agent.yaml for the default persona.
 *
 * Runs for the gateway and mono on a tenant that reads the filesystem, never
 * for a managed tenant (its personas come from the database) and never on a node.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { env } from "../config/env";
import { paths } from "../config/home";
import { AGENT_YAML } from "./agent-def";
import { AGENT_YAML_MODELINE } from "./agent-schema";

export const STARTER_AGENT_YAML = `${AGENT_YAML_MODELINE}
# The default persona. Fill in who manages it before going live: without a
# manager and approvers nobody can approve a tool call or change its settings.
name: default
description: "<one line, what this agent is for>"
soul: |
  # Persona

  ## Identity
  - Name: <agent display name>
  - Voice: <for example terse, direct, no filler>
# access:
#   manager: slack:user:U0EXAMPLE
#   approvers:
#     - { user: slack:user:U0EXAMPLE, scope: anything }
#   channels:
#     trusted: [slack:channel:C0EXAMPLE]
# mandate:
#   global: "<what this agent is meant to accomplish>"
`;

/**
 * With `SLAUDE_DEFAULT_PERSONA=<name>` the default persona is
 * `personas/<name>/agent.yaml`. That file must exist, say `name: <name>`, and be
 * the only definition: `$SLAUDE_HOME/agent.yaml` or SOUL.md beside it would be a
 * second default. Throws, naming the variable and the file, on any of those.
 */
export function assertNamedDefault(name: string, home: string = paths.home, personasDir: string = join(home, "personas")): void {
  const rel = `personas/${name}/${AGENT_YAML}`;
  const file = join(personasDir, name, AGENT_YAML);
  if (!existsSync(file)) throw new Error(`SLAUDE_DEFAULT_PERSONA='${name}' but ${rel} does not exist; create it, or unset the variable`);
  const second = [AGENT_YAML, "SOUL.md"].filter((f) => existsSync(join(home, f)));
  if (second.length) {
    throw new Error(
      `SLAUDE_DEFAULT_PERSONA='${name}' makes ${rel} the default persona, but $SLAUDE_HOME/${second.join(" and $SLAUDE_HOME/")} also defines one; keep one of them`,
    );
  }
  let written: unknown;
  try {
    written = (parseYaml(readFileSync(file, "utf8")) as { name?: unknown } | null)?.name;
  } catch {
    return; // not valid YAML: the agent.yaml loader reports it
  }
  if (written !== name) {
    throw new Error(`SLAUDE_DEFAULT_PERSONA='${name}' but ${rel} says name: ${typeof written === "string" ? `'${written}'` : "(none)"}; they must be the same`);
  }
}

/** The personas on disk that still have a SOUL.md and no agent.yaml. */
export function soulOnlyPersonas(home: string = paths.home, personasDir: string = join(home, "personas"), named: string | undefined = env.defaultPersona()): string[] {
  const out: string[] = [];
  if (!named && existsSync(join(home, "SOUL.md")) && !existsSync(join(home, AGENT_YAML))) out.push("default");
  if (existsSync(personasDir)) {
    for (const name of readdirSync(personasDir).sort()) {
      const d = join(personasDir, name);
      try {
        if (!statSync(d).isDirectory()) continue;
      } catch {
        continue;
      }
      if (existsSync(join(d, "SOUL.md")) && !existsSync(join(d, AGENT_YAML))) out.push(name);
    }
  }
  return out;
}

/**
 * Stop on a SOUL.md-only persona; seed the starter for a home with no default
 * definition at all. Returns what it seeded, for the boot log.
 */
export function checkDiskPersonas(
  home: string = paths.home,
  personasDir: string = join(home, "personas"),
  named: string | undefined = env.defaultPersona(),
): { seeded?: string } {
  // A named default is defined in its own directory: nothing is seeded, and a second definition is refused.
  if (named) assertNamedDefault(named, home, personasDir);
  const legacy = soulOnlyPersonas(home, personasDir, named);
  if (legacy.length) {
    throw new Error(
      `persona(s) ${legacy.map((n) => `'${n}'`).join(", ")} have a SOUL.md and no agent.yaml. A persona's access and mandates are read from agent.yaml only. ` +
        `Convert each with: slaude personas migrate <name|default> (then review the file and restart), or delete the directory if it is not a persona.`,
    );
  }
  if (named) return {};
  const file = join(home, AGENT_YAML);
  if (!existsSync(join(home, "SOUL.md")) && !existsSync(file)) {
    writeFileSync(file, STARTER_AGENT_YAML, "utf8");
    return { seeded: file };
  }
  return {};
}
