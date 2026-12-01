/**
 * Turns the authored tree into what one stage runs.
 *
 * Each `personas/<name>/agent.yaml` is copied, with `soulInclude` resolved into the
 * soul (fragments.ts) first, then the stage's patch (`stages/<stage>.yaml`, see
 * stage-patch.ts) applied to that text.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { PERSONA_NAME_RE } from "../persona/sync/payload";
import { resolveBoxes, type ResolvedBox } from "./box-patch";
import { includeFragments, readFragments, unusedFragmentWarnings } from "./fragments";
import type { Layout } from "./layout";
import { stagePatchedYaml } from "./stage-patch";

export interface ResolvedPersona {
  name: string;
  /** The flat agent.yaml text for this stage. */
  agentYaml: string;
  /** Fragment names included into the soul, in order. */
  included: string[];
}

export interface ResolvedStage {
  personas: ResolvedPersona[];
  /** The boxes as this stage runs them (stage patches applied). Empty unless the stage enables boxes. */
  boxes: ResolvedBox[];
  warnings: string[];
}

/** `boxes: false` leaves box resolution to the caller (`check` reports a bad box patch itself). */
export function resolveStage(repo: string, layout: Layout, stage: string, opts: { boxes?: boolean } = {}): ResolvedStage {
  if (!layout.stages.some((s) => s.name === stage)) {
    throw new Error(`stage '${stage}' is not in slaude.yaml (stages: ${layout.stages.map((s) => s.name).join(", ")})`);
  }
  const root = join(repo, "personas");
  const names = existsSync(root)
    ? readdirSync(root)
        .filter((n) => !n.startsWith(".") && statSync(join(root, n)).isDirectory())
        .sort()
    : [];
  const fragments = readFragments(repo);
  const usedFragments = new Set<string>();
  const personas: ResolvedPersona[] = names.map((name) => {
    if (!PERSONA_NAME_RE.test(name)) throw new Error(`persona '${name}': a persona folder is named ${PERSONA_NAME_RE.source}`);
    const dir = join(root, name);
    const file = join(dir, "agent.yaml");
    if (!existsSync(file)) throw new Error(`persona '${name}': no agent.yaml in personas/${name}`);
    let agentYaml = readFileSync(file, "utf8");
    let doc: unknown;
    try {
      doc = parse(agentYaml);
    } catch (e) {
      throw new Error(`persona '${name}': agent.yaml is not valid YAML: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
    }
    let included: string[] = [];
    if (doc && typeof doc === "object" && "soulInclude" in doc) {
      const { soulInclude, ...rest } = doc as Record<string, unknown>;
      const soul = includeFragments(name, rest.soul, soulInclude, fragments);
      included = soulInclude as string[];
      included.forEach((n) => usedFragments.add(n));
      agentYaml = stringify({ ...rest, soul }, { lineWidth: 0 });
    }
    agentYaml = stagePatchedYaml({ dir, persona: name, stage, stages: layout.stages.map((s) => s.name), authored: agentYaml }) ?? agentYaml;
    return { name, agentYaml, included };
  });
  const enabled = layout.stages.find((s) => s.name === stage)!.boxes && opts.boxes !== false;
  const boxes = enabled ? resolveBoxes(repo, layout.stages.map((s) => s.name), stage) : [];
  return { personas, boxes, warnings: unusedFragmentWarnings(fragments, usedFragments) };
}
