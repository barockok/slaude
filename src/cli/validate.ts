// Validate the agent.yaml files under $SLAUDE_HOME: the default persona's and each named persona's.
// Usage: bun src/cli/validate.ts
// Exit code: 0 = ok, 1 = missing required fields or a persona with no agent.yaml, 2 = a file that does not compile.

import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { env } from "../config/env";
import { paths } from "../config/home";
import { readFileAgent } from "../persona/file-agent";
import { assertNamedDefault, soulOnlyPersonas } from "../persona/disk-check";
import { validateSoul } from "../soul/validate";

function main() {
  let status = 0;
  // With SLAUDE_DEFAULT_PERSONA the default persona is personas/<name>/agent.yaml.
  let named: string | undefined;
  try {
    named = env.defaultPersona();
    if (named) assertNamedDefault(named);
  } catch (e) {
    console.error(`[validate] ${(e as Error).message}`);
    process.exit(2);
  }
  const targets: Array<{ name: string; dir: string }> = [{ name: named ?? "default", dir: named ? join(paths.personas, named) : paths.home }];
  if (existsSync(paths.personas)) {
    for (const n of readdirSync(paths.personas).sort()) {
      const dir = join(paths.personas, n);
      try {
        if (n !== named && statSync(dir).isDirectory()) targets.push({ name: n, dir });
      } catch { /* skipped */ }
    }
  }
  for (const name of soulOnlyPersonas()) {
    console.error(`[validate] ${name}: has a SOUL.md and no agent.yaml; convert it with: slaude personas migrate ${name}`);
    status = 1;
  }
  let found = 0;
  for (const t of targets) {
    let agent;
    try {
      agent = readFileAgent(t.dir, t.name);
    } catch (e) {
      console.error(`[validate] ${t.name}: ${(e as Error).message}`);
      status = 2;
      continue;
    }
    if (!agent) continue;
    found++;
    for (const w of agent.warnings) console.warn(`[validate] ${t.name}: warning: ${w}`);
    const r = validateSoul(agent.soulJson, agent.soulMd);
    if (r.missing.length) {
      console.error(`[validate] ${t.name}: missing required fields:`);
      for (const m of r.missing) console.error(`  - ${m}`);
      status = Math.max(status, 1);
    }
    for (const w of r.warnings) console.warn(`[validate] ${t.name}: ${w}`);
    if (r.ok) console.log(`[validate] ${t.name}: ok`);
  }
  if (found === 0 && status === 0) {
    console.error("[validate] no agent.yaml found under $SLAUDE_HOME");
    status = 1;
  }
  process.exit(status);
}

main();
