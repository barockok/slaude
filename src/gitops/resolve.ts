/**
 * Turns the authored tree into what one stage runs.
 *
 * Foundation step: each `personas/<name>/agent.yaml` is copied unchanged. A
 * `soulInclude` key or a `stages/` folder is refused until the steps that resolve
 * them (fragments, stage patches) exist, so nothing is silently dropped.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { PERSONA_NAME_RE } from "../persona/sync/payload";
import type { Layout } from "./layout";

export interface ResolvedPersona {
  name: string;
  /** The flat agent.yaml text for this stage. */
  agentYaml: string;
  /** Fragment names included into the soul, in order. */
  included: string[];
}

export interface ResolvedStage {
  personas: ResolvedPersona[];
  warnings: string[];
}

export function resolveStage(repo: string, layout: Layout, stage: string): ResolvedStage {
  if (!layout.stages.some((s) => s.name === stage)) {
    throw new Error(`stage '${stage}' is not in slaude.yaml (stages: ${layout.stages.map((s) => s.name).join(", ")})`);
  }
  const root = join(repo, "personas");
  const names = existsSync(root)
    ? readdirSync(root)
        .filter((n) => !n.startsWith(".") && statSync(join(root, n)).isDirectory())
        .sort()
    : [];
  const personas: ResolvedPersona[] = names.map((name) => {
    if (!PERSONA_NAME_RE.test(name)) throw new Error(`persona '${name}': a persona folder is named ${PERSONA_NAME_RE.source}`);
    const dir = join(root, name);
    const file = join(dir, "agent.yaml");
    if (!existsSync(file)) throw new Error(`persona '${name}': no agent.yaml in personas/${name}`);
    const agentYaml = readFileSync(file, "utf8");
    let doc: unknown;
    try {
      doc = parse(agentYaml);
    } catch (e) {
      throw new Error(`persona '${name}': agent.yaml is not valid YAML: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
    }
    if (doc && typeof doc === "object" && "soulInclude" in doc) throw new Error(`persona '${name}': soulInclude is not supported yet`);
    if (existsSync(join(dir, "stages"))) throw new Error(`persona '${name}': stages/ is not supported yet`);
    return { name, agentYaml, included: [] };
  });
  return { personas, warnings: [] };
}
