/**
 * `slaude bundle` for a disk stage: the authored tree resolved for one stage and
 * written as a `$SLAUDE_HOME` overlay (section 2a of the agents-as-code plan).
 *
 * The output is deterministic: the same tree gives the same bytes and the same
 * hash whatever the mtimes. Only files of the layout are copied, secrets are
 * never written (a secret-shaped value is refused), and what the runtime would
 * refuse at boot is refused here, because the output is read back through
 * `readFileAgent`.
 */
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import pkg from "../../package.json";
import { isSecretShaped } from "../box/definition";
import { readGuardrailDir } from "../guardrails/files";
import { parseGuardrail } from "../guardrails/format";
import { AGENT_YAML_MODELINE } from "../persona/agent-schema";
import { readFileAgent } from "../persona/file-agent";
import { looksLikeToken } from "../secrets/token-shape";
import { validateSoul } from "../soul/validate";
import { bundlePrefix } from "../build-info";
import { BUNDLE_FILE, readBundleManifest, writeBundleManifest, type BundleManifest } from "./bundle-manifest";
import { listFiles, sha256Hex, treeHash, type TreeEntry } from "./canonical";
import { readLayout } from "./layout";
import { resolveStage } from "./resolve";

/** Exit 2: the request cannot be served (a sync stage, a bad output directory). */
export class BundleUsageError extends Error {}
/** Exit 1: the repository has a problem a person must fix. */
export class BundleCheckError extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join("\n"));
  }
}

export interface BundleOptions {
  repo: string;
  stage: string;
  /** Default `<repo>/.slaude/out/<stage>`. */
  out?: string;
  commit?: string | null;
  /** Test seam: runs after the files are written, before the guardrail cross-check and hashing. */
  afterWrite?: (out: string) => void;
}

export interface BundleResult {
  out: string;
  manifest: BundleManifest;
  warnings: string[];
}

/** Directories and files that make up the reviewed source. */
const SOURCE_ROOTS = ["personas", "fragments", "guardrails", "environments", "boxes", "machines"];

/** `sha256:` hash of what was reviewed, the same for every stage. */
export function sourceHash(repo: string): string {
  const entries: TreeEntry[] = [];
  const slaudeYaml = join(repo, "slaude.yaml");
  if (existsSync(slaudeYaml)) {
    const st = statSync(slaudeYaml);
    entries.push({ path: "slaude.yaml", sha256: sha256Hex(readFileSync(slaudeYaml)), mode: (st.mode & 0o111) !== 0 ? "x" : "-" });
  }
  for (const dir of SOURCE_ROOTS) for (const e of listFiles(join(repo, dir))) entries.push({ ...e, path: `${dir}/${e.path}` });
  return treeHash("slaude-source/1", entries);
}

/**
 * The guardrail slugs the repository defines must equal the slugs of the output's
 * `guardrails/` folder. The boot import prunes every file guardrail the bundle
 * lacks, so a short folder would silently remove them all.
 */
export function crossCheckGuardrails(repoSlugs: readonly string[], out: string): string[] {
  const dir = join(out, "guardrails");
  const outSlugs = existsSync(dir) ? readGuardrailDir(dir).map((g) => g.slug) : [];
  const problems: string[] = [];
  if (repoSlugs.length > 0 && !existsSync(dir)) problems.push(`guardrails: the repository defines ${repoSlugs.length} guardrail(s) but the bundle has no guardrails folder; booting it would remove them`);
  else if (repoSlugs.length > 0 && outSlugs.length === 0) problems.push(`guardrails: the repository defines ${repoSlugs.length} guardrail(s) but the bundle's guardrails folder is empty; booting it would remove them`);
  else {
    const missing = repoSlugs.filter((s) => !outSlugs.includes(s));
    const extra = outSlugs.filter((s) => !repoSlugs.includes(s));
    if (missing.length) problems.push(`guardrails: the bundle lacks ${missing.join(", ")}, which the repository defines`);
    if (extra.length) problems.push(`guardrails: the bundle has ${extra.join(", ")}, which the repository does not define`);
  }
  return problems;
}

/** String values that look like a secret, as paths. `${NAME}` placeholders are references and do not count. */
function secretPaths(value: unknown, path: string, skip: (path: string) => boolean = () => false): string[] {
  if (skip(path)) return [];
  if (typeof value === "string") {
    const bare = value.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, "");
    return looksLikeToken(bare) || isSecretShaped(bare) ? [path] : [];
  }
  if (Array.isArray(value)) return value.flatMap((v, i) => secretPaths(v, `${path}[${i}]`, skip));
  if (value && typeof value === "object") return Object.entries(value).flatMap(([k, v]) => secretPaths(v, path ? `${path}.${k}` : k, skip));
  return [];
}

function put(out: string, rel: string, bytes: string | Uint8Array, exec = false): void {
  const file = join(out, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes);
  chmodSync(file, exec ? 0o755 : 0o644);
}

function prepareOut(out: string): void {
  if (existsSync(out)) {
    if (!statSync(out).isDirectory()) throw new BundleUsageError(`${out} exists and is not a directory`);
    const entries = readdirSync(out);
    if (entries.length > 0) {
      let isBundle = false;
      try {
        isBundle = readBundleManifest(out) !== null;
      } catch {
        isBundle = existsSync(join(out, BUNDLE_FILE));
      }
      if (!isBundle) throw new BundleUsageError(`${out} is not empty and is not a bundle (no ${BUNDLE_FILE}); choose another --out`);
    }
    rmSync(out, { recursive: true, force: true });
  }
  mkdirSync(out, { recursive: true });
}

export function buildBundle(opts: BundleOptions): BundleResult {
  const layout = readLayout(opts.repo);
  const stage = layout.stages.find((s) => s.name === opts.stage);
  if (!stage) throw new BundleUsageError(`stage '${opts.stage}' is not in slaude.yaml (stages: ${layout.stages.map((s) => s.name).join(", ")})`);
  if (stage.mode === "sync") throw new BundleUsageError(`stage '${stage.name}' is a sync stage; bundling a sync stage is not supported yet`);
  const machine = stage.machine!;
  const machineDir = join(opts.repo, "machines", machine);
  if (!existsSync(join(machineDir, "slaude.json"))) throw new BundleCheckError([`stage '${stage.name}': machines/${machine}/slaude.json is missing`]);

  const problems: string[] = [];
  let resolved: ReturnType<typeof resolveStage>;
  try {
    resolved = resolveStage(opts.repo, layout, stage.name);
  } catch (e) {
    throw new BundleCheckError([e instanceof Error ? e.message : String(e)]);
  }
  const warnings = [...resolved.warnings];
  const defaultName = stage.defaultPersona ?? "default";
  const emitted = new Map<string, string>();
  for (const p of resolved.personas) {
    let text = p.agentYaml;
    if (!text.startsWith("# Generated by slaude bundle")) {
      const header = `# Generated by slaude bundle from personas/${p.name}/agent.yaml (stage ${stage.name}). Do not edit.\n${AGENT_YAML_MODELINE}\n`;
      text = header + stringify(parse(text), { lineWidth: 0 });
    }
    for (const at of secretPaths(parse(text), "", (path) => path === "soul")) problems.push(`persona '${p.name}': agent.yaml ${at} looks like a secret; keep secrets as \${PERSONA_*} references`);
    emitted.set(p.name, text);
  }

  const mcpFile = join(machineDir, "mcp.json");
  if (existsSync(mcpFile)) {
    try {
      for (const at of secretPaths(JSON.parse(readFileSync(mcpFile, "utf8")), "")) problems.push(`machines/${machine}/mcp.json ${at} looks like a secret; keep secrets as \${NAME} references`);
    } catch {
      problems.push(`machines/${machine}/mcp.json is not valid JSON`);
    }
  }

  const guardDir = join(opts.repo, "guardrails");
  const guardrails = existsSync(guardDir) ? readGuardrailDir(guardDir) : [];
  for (const g of guardrails) {
    const parsed = parseGuardrail(g.slug, g.md);
    if (parsed.blocking.length) problems.push(`guardrail '${g.slug}': ${parsed.blocking.join("; ")}`);
  }
  if (problems.length) throw new BundleCheckError(problems);

  const out = opts.out ?? join(opts.repo, ".slaude", "out", stage.name);
  prepareOut(out);
  const personaNames: string[] = [];
  for (const [name, text] of emitted) {
    personaNames.push(name);
    put(out, name === defaultName && !stage.defaultPersona ? "agent.yaml" : `personas/${name}/agent.yaml`, text);
  }
  for (const g of guardrails) {
    const src = join(guardDir, g.slug, "GUARDRAIL.md");
    put(out, `guardrails/${g.slug}/GUARDRAIL.md`, readFileSync(src), (statSync(src).mode & 0o111) !== 0);
  }
  put(out, "slaude.json", readFileSync(join(machineDir, "slaude.json")));
  const lockFile = join(machineDir, "slaude.lock");
  let lock: string | null = null;
  if (existsSync(lockFile)) {
    const bytes = readFileSync(lockFile);
    put(out, "slaude.lock", bytes);
    lock = `sha256:${sha256Hex(bytes)}`;
  }
  if (existsSync(mcpFile)) cpSync(mcpFile, join(out, ".mcp.json"));
  if (existsSync(join(out, ".mcp.json"))) chmodSync(join(out, ".mcp.json"), 0o644);
  opts.afterWrite?.(out);

  const check = crossCheckGuardrails(
    guardrails.map((g) => g.slug),
    out,
  );
  if (check.length) {
    rmSync(out, { recursive: true, force: true });
    throw new BundleCheckError(check);
  }

  // The runtime reads the output, so the output must pass what the runtime checks.
  const readBack: string[] = [];
  const rootAgent = existsSync(join(out, "agent.yaml"));
  for (const name of personaNames) {
    const dir = name === defaultName && rootAgent ? out : join(out, "personas", name);
    try {
      const agent = readFileAgent(dir, name);
      if (!agent) {
        readBack.push(`persona '${name}': the bundle has no agent.yaml for it`);
        continue;
      }
      warnings.push(...agent.warnings);
      const r = validateSoul(agent.soulJson, agent.soulMd);
      if (r.missing.length) readBack.push(`persona '${name}': missing required fields: ${r.missing.join(", ")}`);
    } catch (e) {
      readBack.push(e instanceof Error ? e.message : String(e));
    }
  }
  if (readBack.length) {
    rmSync(out, { recursive: true, force: true });
    throw new BundleCheckError(readBack);
  }

  const files = listFiles(out, { dotFiles: [".mcp.json"] });
  const manifest: BundleManifest = {
    version: 1,
    stage: stage.name,
    mode: "disk",
    hash: treeHash(bundlePrefix(stage.name, "disk"), files),
    source: sourceHash(opts.repo),
    commit: opts.commit ?? null,
    slaude: pkg.version,
    machine,
    defaultPersona: emitted.has(defaultName) ? defaultName : null,
    lock,
    personas: [...personaNames].sort(),
    guardrails: guardrails.map((g) => g.slug),
    files,
  };
  writeBundleManifest(out, manifest);
  return { out, manifest, warnings };
}
