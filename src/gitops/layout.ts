/**
 * `slaude.yaml`: the layout of an agents repository (spec: docs/superpowers/specs/2026-12-01-agents-as-code.md).
 *
 * It names the stages of a delivery pipeline and, for each, how it is delivered:
 * `disk` (a mono process reads a bundle as its $SLAUDE_HOME) or `sync` (a gateway
 * takes the content on /deploy). Errors name the file and the key, never a value.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { PERSONA_NAME_RE } from "../persona/sync/payload";

export const LAYOUT_FILE = "slaude.yaml";
export const LAYOUT_SCHEMA_URL = "https://barockok.github.io/slaude/schemas/layout.schema.json";
export const STAGE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
/** A directory name under machines/. */
export const MACHINE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;

const StageSchema = z
  .object({
    name: z.string().regex(STAGE_NAME_RE).describe("The stage's name, unique in this file: lower-case letters, digits and -, at most 31 characters"),
    mode: z.enum(["disk", "sync"]).describe("disk: a mono process reads a bundle as its $SLAUDE_HOME. sync: a gateway takes the content on /deploy"),
    machine: z.string().regex(MACHINE_NAME_RE).optional().describe("Disk only, required there: the directory under machines/ whose plugins, skills and MCP servers this stage runs"),
    defaultPersona: z.string().regex(PERSONA_NAME_RE).optional().describe("Disk only: the persona under personas/ that is the default persona (SLAUDE_DEFAULT_PERSONA)"),
    boxes: z.boolean().default(false).describe("Sync only: this stage enables boxes, so boxes/ is checked and its image digests are locked"),
    minBoxTier: z.enum(["gvisor", "bwrap", "none"]).optional().describe("Only with boxes: true: the weakest sandbox tier a box of this stage may ask for"),
    promotesFrom: z.string().optional().describe("The stage whose lock this stage takes in `slaude promote`"),
  })
  .strict();

export const LayoutSchema = z
  .object({
    version: z.literal(1).describe("The layout version"),
    stages: z.array(StageSchema).min(1).describe("The stages, in the order a change moves through them"),
  })
  .strict()
  .superRefine((layout, ctx) => {
    const issue = (index: number, key: string, message: string): void => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["stages", index, key], message });
    };
    const names = layout.stages.map((s) => s.name);
    layout.stages.forEach((stage, i) => {
      if (names.indexOf(stage.name) !== i) issue(i, "name", `duplicate stage '${stage.name}'`);
      if (stage.mode === "disk") {
        if (!stage.machine) issue(i, "machine", "a disk stage needs a machine");
        if (stage.boxes) issue(i, "boxes", "only a sync stage can enable boxes");
      } else {
        if (stage.machine) issue(i, "machine", "only a disk stage has a machine");
        if (stage.defaultPersona) issue(i, "defaultPersona", "only a disk stage has a defaultPersona");
      }
      if (stage.minBoxTier && !stage.boxes) issue(i, "minBoxTier", "needs boxes: true");
      const from = stage.promotesFrom;
      if (from === undefined) return;
      if (from === stage.name) return issue(i, "promotesFrom", "a stage cannot promote from itself");
      if (!names.includes(from)) return issue(i, "promotesFrom", `no stage named '${from}'`);
      // Follow the chain; report a cycle once, at the stage with the lowest index in it.
      const path = [i];
      for (let cur: string | undefined = from; cur !== undefined; ) {
        const at = names.indexOf(cur);
        if (at < 0) break; // a dangling promotesFrom is reported on that stage
        if (at === i) {
          if (path.every((p) => p >= i)) issue(i, "promotesFrom", `cycle through ${path.map((p) => `'${names[p]}'`).join(", ")}`);
          break;
        }
        if (path.includes(at)) break;
        path.push(at);
        cur = layout.stages[at]!.promotesFrom;
      }
    });
  });

export type Layout = z.infer<typeof LayoutSchema>;
export type Stage = Layout["stages"][number];

export function readLayout(repo: string): Layout {
  const file = join(repo, LAYOUT_FILE);
  if (!existsSync(file)) throw new Error(`no ${LAYOUT_FILE} in ${repo}; run slaude init`);
  let doc: unknown;
  try {
    doc = parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`${LAYOUT_FILE} is not valid YAML: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
  }
  const r = LayoutSchema.safeParse(doc);
  if (!r.success) throw new Error(r.error.issues.map((i) => `${LAYOUT_FILE}: ${i.path.join(".") || "(top level)"}: ${i.message}`).join("; "));
  return r.data;
}
