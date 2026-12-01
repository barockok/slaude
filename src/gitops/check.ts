/**
 * `slaude check <repo>`: every offline rule an agents repository can break, per
 * stage, before anything is bundled or deployed.
 *
 * It needs no secret, no home and no network. A problem names the file and the
 * field and never quotes a value. Errors fail the check; warnings do not.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkBoxes } from "../cli/box";
import { mcpProblems } from "../cli/personas";
import { anyLockfileSchema, manifestSchema } from "../config/manifest-schema";
import { readGuardrailDir } from "../guardrails/files";
import { parseGuardrail } from "../guardrails/format";
import { manifestSha256, normalizeManifest, unsatisfiedEntries } from "../install/resolve";
import { parseAgentYaml } from "../persona/agent-def";
import { BUILTIN_BOX_NAME } from "../box/builtin";
import { isSecretShaped, parseBoxYaml } from "../box/definition";
import { tierSatisfies } from "../box/policy";
import { BoxPatchError, resolveBoxes } from "./box-patch";
import { validateSoul } from "../soul/validate";
import { listFiles } from "./canonical";
import { LAYOUT_FILE, readLayout, type Layout, type Stage } from "./layout";
import { resolveStage, type ResolvedStage } from "./resolve";

export interface CheckIssue {
  /** A short rule name: layout, files, resolve, agent, soul, environment, box, guardrail, machine, lock, mcp, secret, default-persona. */
  code: string;
  /** The file or folder, relative to the repository. */
  path: string;
  message: string;
}

export interface StageReport {
  name: string;
  errors: CheckIssue[];
  warnings: CheckIssue[];
}

export interface CheckReport {
  ok: boolean;
  /** Problems that belong to the repository and not to one stage (an invalid slaude.yaml). */
  errors: CheckIssue[];
  stages: StageReport[];
}

const SCANNED_TOP = new Set(["personas", "fragments", "guardrails", "boxes", "environments"]);
const SCANNED_EXT = /\.(md|ya?ml|json)$/;
/** A bare commit id or digest is hex, which the long-word rule would otherwise read as a token. */
const HEX_ID = /\b(?:[a-f0-9]{40}|[a-f0-9]{64})\b/g;

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function checkRepo(repo: string, opts: { stage?: string } = {}): CheckReport {
  let layout: Layout;
  try {
    layout = readLayout(repo);
  } catch (e) {
    // A missing slaude.yaml is a usage error for the caller; an invalid one is a finding.
    if (!existsSync(join(repo, LAYOUT_FILE))) throw e;
    return { ok: false, errors: [{ code: "layout", path: LAYOUT_FILE, message: message(e) }], stages: [] };
  }
  if (opts.stage !== undefined && !layout.stages.some((s) => s.name === opts.stage)) {
    throw new Error(`stage '${opts.stage}' is not in slaude.yaml (stages: ${layout.stages.map((s) => s.name).join(", ")})`);
  }
  const stages = layout.stages.filter((s) => opts.stage === undefined || s.name === opts.stage).map((s) => checkStage(repo, layout, s));
  return { ok: stages.every((s) => s.errors.length === 0), errors: [], stages };
}

function checkStage(repo: string, layout: Layout, stage: Stage): StageReport {
  const report: StageReport = { name: stage.name, errors: [], warnings: [] };
  const error = (code: string, path: string, msg: string): void => void report.errors.push({ code, path, message: msg });
  const warn = (code: string, path: string, msg: string): void => void report.warnings.push({ code, path, message: msg });

  let resolved: ResolvedStage | undefined;
  try {
    resolved = resolveStage(repo, layout, stage.name, { boxes: false });
    for (const w of resolved.warnings) warn("resolve", "fragments", w);
  } catch (e) {
    const who = /persona '([^']+)'/.exec(message(e))?.[1];
    error("resolve", who ? `personas/${who}/agent.yaml` : "personas", message(e));
  }

  for (const p of resolved?.personas ?? []) {
    const file = `personas/${p.name}/agent.yaml`;
    let compiled: ReturnType<typeof parseAgentYaml>;
    try {
      compiled = parseAgentYaml(p.name, p.agentYaml);
    } catch (e) {
      error("agent", file, message(e));
      continue;
    }
    for (const w of compiled.warnings) warn("agent", file, w);
    const soul = validateSoul(compiled.spec.definition.soulData, compiled.spec.soul);
    for (const m of soul.missing) error("soul", file, `persona '${p.name}': missing required field ${m}`);
    for (const w of soul.warnings) warn("soul", file, `persona '${p.name}': ${w}`);
    if (compiled.spec.definition.environment && stage.mode === "disk") {
      error("environment", file, `stage '${stage.name}' is a disk stage: shared environments are a gateway feature (persona '${p.name}' sets environment)`);
    }
    const box = compiled.spec.definition.box;
    if (box && !stage.boxes) error("box", file, `stage '${stage.name}' does not enable boxes, but persona '${p.name}' names box '${box}'`);
    if (box && stage.boxes && existsSync(join(repo, "boxes")) && !existsSync(join(repo, "boxes", box, "box.yaml"))) {
      if (box === BUILTIN_BOX_NAME) warn("box", file, `persona '${p.name}' names box '${box}', which this repository does not define: it is the box built into the gateway's image, if that image carries one`);
      else error("box", file, `persona '${p.name}': box names '${box}', but this repository has no boxes/${box}/box.yaml`);
    }
  }

  if (stage.defaultPersona && resolved && !resolved.personas.some((p) => p.name === stage.defaultPersona)) {
    error("default-persona", LAYOUT_FILE, `stage '${stage.name}': defaultPersona '${stage.defaultPersona}' is not a persona under personas/`);
  }
  if (stage.mode === "disk" && existsSync(join(repo, "environments"))) {
    error("environment", "environments", `stage '${stage.name}' is a disk stage: shared environments are a gateway feature (environments/ exists)`);
  }
  if (stage.boxes) {
    try {
      // checkBoxes falls back to the repository itself when boxes/ is missing.
      if (!existsSync(join(repo, "boxes"))) throw new Error(`stage '${stage.name}' enables boxes, but there is no boxes/ directory`);
      checkBoxes(repo);
    } catch (e) {
      error("box", "boxes", message(e));
    }
    checkBoxPatches(repo, layout, stage, error);
  }
  checkGuardrails(repo, error, warn);
  if (stage.machine) checkMachine(repo, stage.machine, error, warn);
  scanSecrets(repo, stage, layout, error);
  return report;
}

type Emit = (code: string, path: string, msg: string) => void;

/** The stage patches of every box, then the tier rule on each box as this stage runs it. */
function checkBoxPatches(repo: string, layout: Layout, stage: Stage, error: Emit): void {
  let boxes: ReturnType<typeof resolveBoxes>;
  try {
    boxes = resolveBoxes(repo, layout.stages.map((s) => s.name), stage.name);
  } catch (e) {
    return error("box", e instanceof BoxPatchError ? e.path : "boxes", message(e));
  }
  if (!stage.minBoxTier) return;
  for (const b of boxes) {
    let tier;
    try {
      tier = parseBoxYaml(b.name, b.yaml).policy.tier;
    } catch {
      continue; // a box that does not parse is reported by box check
    }
    if (!tierSatisfies(tier, stage.minBoxTier)) {
      error("box", `boxes/${b.name}/box.yaml`, `box '${b.name}': tier ${tier} is weaker than stage '${stage.name}' allows (minBoxTier ${stage.minBoxTier})`);
    }
  }
}

function checkGuardrails(repo: string, error: Emit, warn: Emit): void {
  if (!existsSync(join(repo, "guardrails"))) return;
  try {
    for (const g of readGuardrailDir(join(repo, "guardrails"))) {
      const path = `guardrails/${g.slug}/GUARDRAIL.md`;
      const parsed = parseGuardrail(g.slug, g.md);
      for (const m of parsed.blocking) error("guardrail", path, m);
      for (const m of parsed.errors.filter((x) => !parsed.blocking.includes(x))) warn("guardrail", path, m);
    }
  } catch (e) {
    error("guardrail", "guardrails", message(e));
  }
}

function checkMachine(repo: string, machine: string, error: Emit, warn: Emit): void {
  const dir = `machines/${machine}`;
  if (!existsSync(join(repo, dir))) return error("machine", dir, `machine '${machine}' has no folder machines/${machine}`);
  const manifestFile = `${dir}/slaude.json`;
  let manifest: ReturnType<typeof manifestSchema.parse> | undefined;
  if (!existsSync(join(repo, manifestFile))) {
    error("machine", manifestFile, `machine '${machine}' has no slaude.json`);
  } else {
    try {
      manifest = manifestSchema.parse(JSON.parse(readFileSync(join(repo, manifestFile), "utf8")));
    } catch (e) {
      error("machine", manifestFile, e instanceof SyntaxError ? "is not valid JSON" : `does not match the manifest schema: ${message(e).replace(/\s+/g, " ")}`);
    }
  }
  const lockFile = `${dir}/slaude.lock`;
  if (!existsSync(join(repo, lockFile))) {
    error("lock", lockFile, `no slaude.lock for machine '${machine}'; run slaude lock`);
  } else {
    let lock: ReturnType<typeof anyLockfileSchema.parse> | undefined;
    try {
      lock = anyLockfileSchema.parse(JSON.parse(readFileSync(join(repo, lockFile), "utf8")));
    } catch {
      error("lock", lockFile, "slaude.lock is unreadable (not valid JSON or not a lockfile)");
    }
    if (lock && lock.version === 1) warn("lock", lockFile, "slaude.lock is version 1, so --frozen does not pin; run slaude lock");
    if (lock && manifest) {
      for (const p of unsatisfiedEntries(normalizeManifest(manifest), lock)) error("lock", lockFile, `slaude.lock does not cover ${p}; run slaude lock`);
      if (lock.version === 2 && lock.manifest_sha256 !== manifestSha256(manifest)) {
        error("lock", lockFile, "manifest_sha256 differs from slaude.json; run slaude lock");
      }
    }
  }
  const mcpFile = `${dir}/mcp.json`;
  if (existsSync(join(repo, mcpFile))) {
    let cfg: unknown;
    try {
      cfg = JSON.parse(readFileSync(join(repo, mcpFile), "utf8"));
    } catch {
      return error("mcp", mcpFile, "is not valid JSON");
    }
    for (const p of mcpProblems(cfg)) error("mcp", mcpFile, p);
  }
}

/** Authored text a stage reads: its own patches, not another stage's. Never the lock. */
function scanSecrets(repo: string, stage: Stage, layout: Layout, error: Emit): void {
  const others = new Set(layout.stages.filter((s) => s.name !== stage.name).map((s) => s.name));
  let files: ReturnType<typeof listFiles>;
  try {
    files = listFiles(repo);
  } catch (e) {
    return error("files", ".", message(e));
  }
  for (const f of files) {
    const parts = f.path.split("/");
    const inMachine = parts[0] === "machines" && parts[1] === stage.machine;
    if (!(f.path === LAYOUT_FILE || SCANNED_TOP.has(parts[0]!) || inMachine) || !SCANNED_EXT.test(f.path)) continue;
    const m = /(?:^|\/)stages\/([^/]+)\.yaml$/.exec(f.path);
    if (m && others.has(m[1]!)) continue;
    const full = join(repo, f.path);
    readFileSync(full, "utf8")
      .split("\n")
      .forEach((line, i) => {
        if (isSecretShaped(line.replace(HEX_ID, ""))) error("secret", f.path, `line ${i + 1} looks like a credential; move it to an environment variable or a placeholder`);
      });
  }
}

export function formatReport(report: CheckReport): string {
  const lines: string[] = [];
  const issue = (kind: string, i: CheckIssue): void => void lines.push(`  ${kind} ${i.code} ${i.path}: ${i.message}`);
  for (const e of report.errors) issue("error", e);
  for (const s of report.stages) {
    const n = s.errors.length;
    const w = s.warnings.length;
    lines.push(n === 0 ? `[check] stage ${s.name}: ok${w ? ` (${w} warning${w === 1 ? "" : "s"})` : ""}` : `[check] stage ${s.name}: ${n} error${n === 1 ? "" : "s"}, ${w} warning${w === 1 ? "" : "s"}`);
    for (const e of s.errors) issue("error", e);
    for (const x of s.warnings) issue("warning", x);
  }
  return lines.join("\n");
}
