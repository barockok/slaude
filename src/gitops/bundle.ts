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
import { BOX_REGISTRY_ENV, compileBoxes, dockerResolver, type ImageResolver } from "../cli/box";
import { renderDir } from "../cli/personas";
import { PayloadError } from "../persona/sync/errors";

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
  /** Sync only: read box files only, no registry and no build (stand-in digests; the payload is for a dry run). */
  check?: boolean;
  /** Sync only: build the images the registry lacks without pushing them (stand-in digests; the payload is for a dry run). */
  noPush?: boolean;
  /** Sync only: the payload's `committedAt` (ISO 8601). Default: now. It orders deploys, so give the commit's own time. */
  committedAt?: string;
  /** Sync only, test seam: the registry and builder behind boxes (default: docker). */
  resolver?: ImageResolver;
  /** Sync only: SLAUDE_BOX_REGISTRY. */
  registry?: string;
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

/** The generated agent.yaml text of each resolved persona (header and modeline added once); secret-shaped values go to `problems`. */
function emitPersonas(resolved: ReturnType<typeof resolveStage>, stage: string, problems: string[]): Map<string, string> {
  const emitted = new Map<string, string>();
  for (const p of resolved.personas) {
    let text = p.agentYaml;
    if (!text.startsWith("# Generated by slaude bundle")) {
      const header = `# Generated by slaude bundle from personas/${p.name}/agent.yaml (stage ${stage}). Do not edit.\n${AGENT_YAML_MODELINE}\n`;
      text = header + stringify(parse(text), { lineWidth: 0 });
    }
    for (const at of secretPaths(parse(text), "", (path) => path === "soul")) problems.push(`persona '${p.name}': agent.yaml ${at} looks like a secret; keep secrets as \${PERSONA_*} references`);
    emitted.set(p.name, text);
  }
  return emitted;
}

export function buildBundle(opts: BundleOptions): BundleResult {
  const layout = readLayout(opts.repo);
  const stage = layout.stages.find((s) => s.name === opts.stage);
  if (!stage) throw new BundleUsageError(`stage '${opts.stage}' is not in slaude.yaml (stages: ${layout.stages.map((s) => s.name).join(", ")})`);
  if (stage.mode === "sync") throw new BundleUsageError(`stage '${stage.name}' is a sync stage; it is bundled by buildSyncBundle`);
  if (opts.check || opts.noPush || opts.committedAt) throw new BundleUsageError("--check, --no-push and --committed-at apply to a sync stage only");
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
  const emitted = emitPersonas(resolved, stage.name, problems);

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

/** The result of a sync bundle: the usual result plus the payload it wrote to `<out>/payload.json`. */
export interface SyncBundleResult extends BundleResult {
  payloadFile: string;
}

/**
 * `slaude bundle` for a sync stage: the same resolved tree, written under `out`
 * (`personas/<name>/agent.yaml`, `guardrails/`, `environments/`, and `boxes/` when the stage enables
 * boxes), then rendered through `renderDir` into `payload.json`, the body of a `/deploy` request.
 * `revision` is `commit`. `payload.json` is not in the manifest's file list: it carries the commit time
 * and the resolved image digests, which are not part of what was reviewed.
 */
export async function buildSyncBundle(opts: BundleOptions): Promise<SyncBundleResult> {
  const layout = readLayout(opts.repo);
  const stage = layout.stages.find((s) => s.name === opts.stage);
  if (!stage) throw new BundleUsageError(`stage '${opts.stage}' is not in slaude.yaml (stages: ${layout.stages.map((s) => s.name).join(", ")})`);
  if (stage.mode !== "sync") throw new BundleUsageError(`stage '${stage.name}' is a disk stage`);
  if (!opts.commit) throw new BundleUsageError(`stage '${stage.name}' is a sync stage: its payload revision is the commit, so --commit <sha> is required`);
  if (opts.check && opts.noPush) throw new BundleUsageError("--check and --no-push cannot be combined");
  const committedAt = opts.committedAt ?? new Date().toISOString();
  if (Number.isNaN(Date.parse(committedAt))) throw new BundleUsageError("--committed-at must be an ISO 8601 date and time");

  const problems: string[] = [];
  let resolved: ReturnType<typeof resolveStage>;
  try {
    resolved = resolveStage(opts.repo, layout, stage.name);
  } catch (e) {
    throw new BundleCheckError([e instanceof Error ? e.message : String(e)]);
  }
  const warnings = [...resolved.warnings];
  const emitted = emitPersonas(resolved, stage.name, problems);
  const guardDir = join(opts.repo, "guardrails");
  const guardrails = existsSync(guardDir) ? readGuardrailDir(guardDir) : [];
  for (const g of guardrails) {
    const parsed = parseGuardrail(g.slug, g.md);
    if (parsed.blocking.length) problems.push(`guardrail '${g.slug}': ${parsed.blocking.join("; ")}`);
  }
  const boxesDir = join(opts.repo, "boxes");
  const withBoxes = stage.boxes && existsSync(boxesDir);
  if (withBoxes) {
    // A box stage patch is applied by the box rules; until they land here, a patch for this stage is refused, never skipped.
    for (const box of readdirSync(boxesDir)) {
      const patch = join(boxesDir, box, "stages", `${stage.name}.yaml`);
      if (existsSync(patch)) problems.push(`boxes/${box}/stages/${stage.name}.yaml: box stage patches are not applied by slaude bundle yet; remove it or bundle without it`);
    }
  }
  if (problems.length) throw new BundleCheckError(problems);

  const out = opts.out ?? join(opts.repo, ".slaude", "out", stage.name);
  prepareOut(out);
  for (const [name, text] of emitted) put(out, `personas/${name}/agent.yaml`, text);
  for (const g of guardrails) {
    const src = join(guardDir, g.slug, "GUARDRAIL.md");
    put(out, `guardrails/${g.slug}/GUARDRAIL.md`, readFileSync(src), (statSync(src).mode & 0o111) !== 0);
  }
  const envDir = join(opts.repo, "environments");
  if (existsSync(envDir)) cpSync(envDir, join(out, "environments"), { recursive: true });
  if (withBoxes) cpSync(boxesDir, join(out, "boxes"), { recursive: true, filter: (src) => !/[\\/]stages$/.test(src) });
  const files = listFiles(out);

  let payload: ReturnType<typeof renderDir>;
  try {
    let boxes: Awaited<ReturnType<typeof compileBoxes>> | undefined;
    if (withBoxes) {
      const mode = opts.check ? "static" : opts.noPush ? "check" : "push";
      boxes = await compileBoxes(join(out, "boxes"), {
        mode,
        registry: opts.registry ?? process.env[BOX_REGISTRY_ENV],
        ...(mode === "static" ? {} : { resolver: opts.resolver ?? dockerResolver() }),
      });
      if (boxes.unpushed.length) warnings.push(`not pushed, so this payload is for a dry run only and must not be deployed (its image digests are stand-ins): ${boxes.unpushed.join(", ")}`);
    }
    payload = renderDir(out, { revision: opts.commit, committedAt }, undefined, (w) => warnings.push(...w), boxes?.boxes);
  } catch (e) {
    rmSync(out, { recursive: true, force: true });
    if (e instanceof PayloadError) throw new BundleCheckError([e.message]);
    throw e;
  }
  const payloadFile = join(out, "payload.json");
  writeFileSync(payloadFile, JSON.stringify(payload, null, 2) + "\n");

  const manifest: BundleManifest = {
    version: 1,
    stage: stage.name,
    mode: "sync",
    hash: treeHash(bundlePrefix(stage.name, "sync"), files),
    source: sourceHash(opts.repo),
    commit: opts.commit,
    slaude: pkg.version,
    machine: null,
    defaultPersona: null,
    lock: null,
    personas: [...emitted.keys()].sort(),
    guardrails: guardrails.map((g) => g.slug),
    files,
  };
  writeBundleManifest(out, manifest);
  return { out, manifest, warnings, payloadFile };
}

/** One entry for the command line: the stage's delivery mode decides which bundle is built. */
export async function bundleStage(opts: BundleOptions): Promise<BundleResult | SyncBundleResult> {
  const stage = readLayout(opts.repo).stages.find((s) => s.name === opts.stage);
  return stage?.mode === "sync" ? buildSyncBundle(opts) : buildBundle(opts);
}
