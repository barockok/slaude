/**
 * Personas as code, from the command line.
 *
 *   personas render <dir> [--revision <sha>] [--committed-at <iso>] [--check]
 *       Repository → sync payload, validated exactly as the gateway validates
 *       it, so a malformed file fails the pull request rather than the deploy.
 *       A guardrails/<slug>/GUARDRAIL.md folder rides along (payload version 5
 *       when it holds any); a guardrail's own validation errors are warnings.
 *       This command only renders; the pipeline posts the payload to
 *       POST /deploy/v1/tenants/<tenant>/personas. Add ?strict=1 (with
 *       &dryRun=1 on a pull request) to refuse a reference that would create a
 *       domain record: a mistyped user or channel id otherwise creates an empty
 *       declared record. Default off. The report's `records` lists what was or
 *       would be created (Slack references as written, emails masked).
 *   personas export [--out <dir>]
 *       $SLAUDE_HOME → repository layout. Every userToken, header and env value
 *       is replaced by a ${PERSONA_*} placeholder and the variables are listed.
 *       Anything export cannot make safe — an unknown key, a non-object
 *       headers/env, a non-list args, a token-shaped url path, command or arg —
 *       fails the export instead of being copied, so seeding a repository
 *       refuses rather than puts a secret in git. With --format agent-yaml it
 *       writes one agent.yaml per persona instead: the structured parts come
 *       from the existing soul extraction (the cache, else a model call), and
 *       the soul keeps its prose.
 *   personas migrate <name|default> [--out <dir>] [--keep-soul] [--allow-loss]
 *       A SOUL.md persona in $SLAUDE_HOME becomes an agent.yaml beside it, and
 *       SOUL.md moves to SOUL.md.pre-agent-yaml (the loader refuses both). The
 *       access it used to inherit from the default persona is written out, and
 *       the file is compared with what the soul read before it is written.
 *       --out writes a copy under <dir> and touches nothing else. A soul that
 *       sets Wake, Highest or Cooldown under ## Proactive is refused (the file
 *       has no key for them and would be looser) unless --allow-loss.
 */
import { looksLikeToken } from "../secrets/token-shape";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify as yamlStringify } from "yaml";
import { paths } from "../config/home";
import { LABEL_RE } from "../queue/keys";
import { readGuardrailDir } from "../guardrails/files";
import { parseGuardrail } from "../guardrails/format";
import { definitionGuardrailWarnings, parsePayload, PayloadError, PERSONA_NAME_RE, PERSONA_PLACEHOLDER_ONLY, PERSONA_VAR_PREFIX, resolvePlaceholders, safeKey, capPaths, payloadVersionFor, providerWarnings, type SyncPayload } from "../persona/sync/payload";
import { AGENT_YAML_MODELINE } from "../persona/agent-schema";
import { AGENT_YAML, agentDocument, documentPartsFromSoul, exportedChannelSettings, LEGACY_FILES, parseAgentYaml, proseOnlySoul } from "../persona/agent-def";
import { extractSoulData } from "./legacy-soul-extract";
import { parseEnvironmentYaml } from "../remote/definitions/parse";
import { ENV_DEF_NAME_RE } from "../remote/definitions/name";
import { migratePersona } from "../persona/migrate";
import { BOX_NAME_RE, type BoxPayloadEntry } from "../box/definition";
import { BUILTIN_BOX_NAME } from "../box/builtin";
import { BOX_REGISTRY_ENV, BOX_YAML, compileBoxes, dockerResolver } from "./box";
import type { SoulData } from "../soul/data";

const read = (f: string) => (existsSync(f) ? readFileSync(f, "utf8") : undefined);
// The gateway only resolves ${PERSONA_UPPER_CASE_NAME}; persona names are lower-case with hyphens.
const varFor = (name: string) => `${PERSONA_VAR_PREFIX}${name.replace(/-/g, "_").toUpperCase()}_XOXP`;

/** Every environments/<name>.yaml of a deploy repository, parsed (and so vetted) and kept as written. */
export function readEnvironmentDir(dir: string): Array<{ name: string; yaml: string }> {
  const out: Array<{ name: string; yaml: string }> = [];
  for (const f of readdirSync(dir).sort()) {
    const m = f.match(/^(.+)\.yaml$/);
    if (!m || !statSync(join(dir, f)).isFile()) throw new PayloadError(`environments/ holds only <name>.yaml files; '${ENV_DEF_NAME_RE.test(f.replace(/\.[^.]*$/, "")) ? f : "an entry"}' is not one`);
    const name = m[1]!;
    if (!ENV_DEF_NAME_RE.test(name)) throw new PayloadError(`environments/: '${name.slice(0, 48).replace(/[^A-Za-z0-9._-]/g, "?")}.yaml' is not a valid environment name (${ENV_DEF_NAME_RE.source})`);
    const yaml = readFileSync(join(dir, f), "utf8");
    parseEnvironmentYaml(name, yaml);
    out.push({ name, yaml });
  }
  return out;
}

/** A rendered payload: what is POSTed. Its boxes are payload entries, which the gateway parses itself. */
export type RenderedPayload = Omit<SyncPayload, "boxes"> & { boxes?: BoxPayloadEntry[] };

const YAML_KEYS = new Set(["slackUserId", "userToken", "model", "provider", "runsOn", "kbSources", "background"]);

/** `onUnknown` receives `persona.<name>.<key>` for each persona.yaml key the payload has no field for (names only).
 *  `onWarnings` receives the gateway's provider/model sync warnings (WS-A §4). */
export function renderDir(
  dir: string,
  meta: { revision: string; committedAt: string },
  onUnknown?: (paths: string[]) => void,
  onWarnings?: (warnings: string[]) => void,
  /** The compiled boxes of the repository's boxes/ folder (src/cli/box.ts, compileBoxes). Absent: the payload carries no boxes list. */
  boxes?: BoxPayloadEntry[],
): RenderedPayload {
  const unknown: string[] = [];
  const root = join(dir, "personas");
  if (!existsSync(root)) throw new PayloadError(`no personas/ directory in ${dir}`);
  const personas = [];
  const definitionWarnings: string[] = [];
  for (const name of readdirSync(root).sort()) {
    if (!statSync(join(root, name)).isDirectory()) continue;
    if (!PERSONA_NAME_RE.test(name)) throw new PayloadError(`directory '${name}' is not a valid persona name`);
    const agentYaml = read(join(root, name, AGENT_YAML));
    if (agentYaml !== undefined) {
      const beside = LEGACY_FILES.filter((f) => existsSync(join(root, name, f)));
      if (beside.length) throw new PayloadError(`persona '${name}': ${AGENT_YAML} cannot sit beside ${beside.join(", ")}; delete those files, ${AGENT_YAML} replaces them`);
      const compiled = parseAgentYaml(name, agentYaml);
      definitionWarnings.push(...compiled.warnings);
      personas.push(compiled.spec);
      continue;
    }
    definitionWarnings.push(`persona '${name}' has no agent.yaml: its soul can be synced only while it is unchanged from what is stored; convert it with \`personas export --format agent-yaml\``);
    const yaml = read(join(root, name, "persona.yaml"));
    let cfg: { slackUserId?: string; userToken?: string; model?: string; provider?: unknown; runsOn?: string; kbSources?: unknown; background?: unknown };
    try {
      cfg = ((yaml ? Bun.YAML.parse(yaml) : {}) ?? {}) as typeof cfg;
    } catch (e) {
      throw new PayloadError(`persona '${name}': persona.yaml is not valid YAML (${(e as Error).message})`);
    }
    if (cfg && typeof cfg === "object") {
      for (const k of Object.keys(cfg)) if (!YAML_KEYS.has(k)) unknown.push(`persona.${name}.${safeKey(k)}`);
    }
    const soul = read(join(root, name, "SOUL.md"));
    if (soul === undefined) throw new PayloadError(`persona '${name}' has no SOUL.md`);
    const mcpRaw = read(join(root, name, "mcp.json"));
    let mcp: unknown;
    if (mcpRaw) {
      try {
        mcp = JSON.parse(mcpRaw);
      } catch (e) {
        throw new PayloadError(`persona '${name}': mcp.json is not valid JSON (${(e as Error).message})`);
      }
    }
    personas.push({
      name,
      soul,
      // String() so a YAML scalar like an unquoted number reaches the schema as a string, not a type error.
      ...(cfg.slackUserId ? { slackUserId: String(cfg.slackUserId) } : {}),
      ...(cfg.userToken ? { userToken: String(cfg.userToken) } : {}),
      ...(cfg.model ? { model: String(cfg.model) } : {}),
      ...(cfg.runsOn ? { runsOn: String(cfg.runsOn) } : {}),
      // Passed as written: parsePayload validates it with the gateway's own parser.
      ...(cfg.provider !== undefined ? { provider: cfg.provider } : {}),
      // Absent = every installed KB; [] = none. A YAML `kbSources:` with no
      // value (null) is absent too. Validated by the gateway's parser.
      ...(cfg.kbSources != null ? { kbSources: cfg.kbSources } : {}),
      // Validated by the gateway's parser (budget range, IANA zone).
      ...(cfg.background != null ? { background: cfg.background } : {}),
      ...(mcp !== undefined ? { mcp } : {}),
    });
  }
  // The gateway refuses a non-empty sync without a default persona; catch it on the pull request.
  if (personas.length > 0 && !personas.some((p) => p.name === "default")) {
    throw new PayloadError("personas/ has personas but no default/ — a non-empty sync must include a persona named 'default'");
  }
  // guardrails/<slug>/GUARDRAIL.md: the deploy's owner guardrails. A folder
  // that exists (even empty) is the whole set; no folder leaves the stored
  // git guardrails as they are.
  let guardrails: Array<{ slug: string; md: string }> | undefined;
  if (existsSync(join(dir, "guardrails"))) {
    try {
      guardrails = readGuardrailDir(join(dir, "guardrails"));
    } catch (e) {
      throw new PayloadError((e as Error).message);
    }
    // A rule that fails to parse fails the pull request (the gateway refuses it too);
    // other problems are warnings.
    const parsed = guardrails.map((g) => ({ slug: g.slug, p: parseGuardrail(g.slug, g.md) }));
    const refused = parsed.filter((x) => x.p.blocking.length).map((x) => `guardrail '${x.slug}': ${x.p.blocking.join("; ")}`);
    if (refused.length) throw new PayloadError(refused.join(" | "));
    if (onWarnings) {
      const bad = parsed.flatMap((x) => x.p.errors.map((err) => `guardrail '${x.slug}': ${err}`));
      if (bad.length) onWarnings(bad);
    }
  }
  // environments/<name>.yaml: shared machines. A folder that exists (even empty) is the whole set;
  // no folder leaves the stored definitions as they are. The raw text is what the gateway parses;
  // it is parsed here too, so a bad file fails the pull request.
  let environments: Array<{ name: string; yaml: string }> | undefined;
  if (existsSync(join(dir, "environments"))) {
    environments = readEnvironmentDir(join(dir, "environments"));
  }
  const refs = personas.flatMap((p) => ((p as { definition?: { environment?: { allow: string[] } } }).definition?.environment?.allow ?? []).map((n) => ({ persona: p.name, name: n })));
  if (environments) {
    const have = new Set(environments.map((e) => e.name));
    for (const r of refs) if (!have.has(r.name)) throw new PayloadError(`persona '${r.persona}': environment.allow names env:${r.name}, but this repository has no environments/${r.name}.yaml`);
  } else if (refs.length) {
    definitionWarnings.push(`persona '${refs[0]!.persona}' allows environments, but this repository has no environments/ folder: the references are checked against the deployed definitions at sync, not here`);
  }
  // boxes/<name>/box.yaml: a folder that exists (even empty) is the whole set. A persona may name
  // only a box the deploy will have; with no folder the name is checked against the deployed boxes at sync.
  const boxRefs = personas.flatMap((p) => {
    const b = (p as { definition?: { box?: string } }).definition?.box;
    return b ? [{ persona: p.name, name: b }] : [];
  });
  if (boxes) {
    const have = new Set(boxes.map((b) => b.name));
    for (const r of boxRefs) {
      if (have.has(r.name)) continue;
      // The gateway's image may carry a box of this one name. Whether it does is known only there, so the sync decides.
      if (r.name === BUILTIN_BOX_NAME) {
        definitionWarnings.push(`persona '${r.persona}' names box '${r.name}', which this repository does not define: it is the box built into the gateway's image, if that image carries one (the sync refuses it otherwise)`);
        continue;
      }
      throw new PayloadError(`persona '${r.persona}': box names '${r.name}', but this repository has no boxes/${r.name}/${BOX_YAML}`);
    }
  } else if (boxRefs.length) {
    definitionWarnings.push(`persona '${boxRefs[0]!.persona}' names a box, but this repository has no boxes/ folder: the name is checked against the deployed boxes at sync, not here`);
  }
  const parsed = parsePayload({ version: payloadVersionFor(personas, guardrails, environments, boxes), ...meta, personas, ...(guardrails ? { guardrails } : {}), ...(environments ? { environments } : {}), ...(boxes ? { boxes } : {}) });
  // The payload that is sent carries each box as its entry (what the gateway's own check reads), not as the parsed form.
  const { boxes: _parsedBoxes, ...withoutBoxes } = parsed;
  const payload: RenderedPayload = { ...withoutBoxes, ...(boxes ? { boxes } : {}) };
  if (unknown.length) onUnknown?.(capPaths(unknown));
  const warnings = [
    ...providerWarnings(payload),
    ...definitionWarnings,
    // A guardrail slug no rule in this repository has. Only checkable when the
    // repository carries its guardrails; the gateway checks the deployed set too.
    ...(guardrails ? definitionGuardrailWarnings(payload, new Set(guardrails.map((g) => g.slug))) : []),
  ];
  if (warnings.length) onWarnings?.(warnings);
  // Run the gateway's placeholder validation (with every name satisfied) so a
  // malformed ${...} fails the pull request instead of 422ing at deploy.
  const anyEnv = new Proxy({}, { get: () => "x" }) as Record<string, string>;
  for (const p of payload.personas) resolvePlaceholders(p, anyEnv);
  return payload;
}

const upper = (s: string) => s.replace(/[^A-Za-z0-9]/g, "_").toUpperCase();
// Only a placeholder the gateway will resolve is kept as is; any other value,
// including a ${NAME} outside PERSONA_*, is replaced by a generated PERSONA_ name.

const SECRET_ARG_RE = /(key=|token=|secret=|password=|passwd=|bearer )/i;
const SECRET_FLAG_RE = /^--?[a-z0-9_-]*(key|token|secret|password)$/i;

/** The only keys export knows how to make safe. Anything else could hold a
 *  credential export has no way to recognise, so it is refused, not copied. */
const SERVER_KEYS = new Set(["type", "url", "command", "args", "headers", "env"]);
const TOP_KEYS = new Set(["mcpServers", "privateServices"]);

/** Claim a generated variable name; two different origins must never share one. */
function claim(reg: Map<string, string>, name: string, origin: string): void {
  const prior = reg.get(name);
  if (prior !== undefined && prior !== origin) {
    throw new PayloadError(`variable name collision on \${${name}}: ${prior} and ${origin} would share one variable`);
  }
  reg.set(name, origin);
}

/**
 * What is wrong with an MCP config that was already parsed, as phrases that follow the file name
 * (`<file> <problem>`). Empty when nothing is. Never quotes a value. Used by export (which refuses
 * the first problem) and by `slaude check` (which lists all of them).
 */
export function mcpProblems(cfg: unknown): string[] {
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return ["is not a JSON object"];
  const c = cfg as Record<string, any>;
  const out: string[] = [];
  for (const k of Object.keys(c)) {
    if (!TOP_KEYS.has(k)) out.push(`has unknown top-level key '${k}' — export cannot tell whether it holds a secret; remove it first`);
  }
  if (c.privateServices !== undefined && (!Array.isArray(c.privateServices) || c.privateServices.some((n: unknown) => typeof n !== "string"))) {
    out.push("privateServices is not a list of server names");
  }
  const servers = c.mcpServers;
  if (servers !== undefined && (!servers || typeof servers !== "object" || Array.isArray(servers))) {
    out.push("mcpServers is not an object");
    return out;
  }
  for (const [server, def] of Object.entries<any>(servers ?? {})) {
    const bad = (why: string): void => {
      out.push(`server '${server}' ${why}`);
    };
    if (!def || typeof def !== "object" || Array.isArray(def)) {
      bad("is not an object");
      continue;
    }
    // One problem per server, the first found, in the order export has always checked them.
    const first = (): void => {
      for (const k of Object.keys(def)) {
        if (!SERVER_KEYS.has(k)) return bad(`has unknown key '${k}' — export cannot tell whether it holds a secret; remove it or move it into headers/env first`);
      }
      if (def.type !== undefined && typeof def.type !== "string") return bad("type is not a string");
      if (def.url !== undefined) {
        if (typeof def.url !== "string") return bad("url is not a string");
        let path = def.url as string;
        let carries = false;
        try {
          const u = new URL(def.url);
          carries = !!(u.username || u.password || u.search || u.hash);
          path = u.pathname;
        } catch {
          carries = /[@?#]/.test(def.url);
        }
        if (carries) return bad("url carries credentials (userinfo, query string or fragment) — move the secret into a header first");
        if (looksLikeToken(path)) return bad("url path looks like it carries a token — move the secret into a header first");
      }
      if (def.command !== undefined) {
        if (typeof def.command !== "string") return bad("command is not a string");
        if (SECRET_ARG_RE.test(def.command) || looksLikeToken(def.command)) {
          return bad("command looks like it carries a credential — move it into env as a placeholder first");
        }
      }
      if (def.args !== undefined) {
        if (!Array.isArray(def.args)) return bad("args is not a list — cannot be exported safely");
        const args: unknown[] = def.args;
        const risky = args.some((a, i) =>
          typeof a !== "string" ||
          SECRET_ARG_RE.test(a) || looksLikeToken(a) ||
          (SECRET_FLAG_RE.test(a) && i + 1 < args.length && !String(args[i + 1]).startsWith("-")));
        if (risky) return bad("has args that look like a credential — move it into env as a placeholder first");
      }
      for (const field of ["headers", "env"]) {
        const m = def[field];
        if (m === undefined) continue;
        if (!m || typeof m !== "object" || Array.isArray(m)) return bad(`${field} is not an object — cannot be exported safely`);
        for (const [k, v] of Object.entries(m)) {
          if (typeof v !== "string") return bad(`${field}.${k} is not a string — cannot be exported safely`);
        }
      }
    };
    first();
  }
  return out;
}

/** Rewrite literal credentials in MCP config to placeholders; never keeps the original value. */
function scrubMcp(persona: string, file: string, raw: string, reg: Map<string, string>, argsServers: string[]): string {
  let cfg: any;
  try {
    cfg = JSON.parse(raw);
  } catch {
    // Deliberately no parser message: it can quote file content.
    throw new PayloadError(`persona '${persona}': ${file} is not valid JSON`);
  }
  const problems = mcpProblems(cfg);
  if (problems.length) throw new PayloadError(`persona '${persona}': ${file} ${problems[0]}`);
  for (const [server, def] of Object.entries<any>(cfg.mcpServers ?? {})) {
    if (Array.isArray(def.args) && def.args.length) argsServers.push(`${persona}/${server}`);
    for (const field of ["headers", "env"]) {
      const m = def[field];
      if (m === undefined) continue;
      for (const [k, v] of Object.entries(m)) {
        if (PERSONA_PLACEHOLDER_ONLY.test(v as string)) continue;
        const name = `${PERSONA_VAR_PREFIX}${upper(persona)}_${upper(server)}_${upper(k)}`;
        claim(reg, name, `${persona}/${server}/${k}`);
        m[k] = `\${${name}}`;
      }
    }
  }
  return JSON.stringify(cfg, null, 2) + "\n";
}

/** Export never carries an `environment` key and never invents a definition: a persona that has one is refused, not exported without it. */
function refuseEnvironmentKey(name: string, dir: string, cfg: object): void {
  const inAgentYaml = /^environment\s*:/m.test(read(join(dir, AGENT_YAML)) ?? "");
  if ("environment" in cfg || inAgentYaml) {
    throw new PayloadError(`persona '${name}': has an environment key, which export cannot carry (shared machines are defined in environments/<name>.yaml in the deploy repository); copy its agent.yaml as it is instead`);
  }
}

/**
 * The box a persona on disk names: `box` in its config.json, or a top-level
 * `box:` line of an agent.yaml beside it. A name is not a secret, so it is
 * carried; a value that is not a box name is refused, never copied.
 */
function boxKeyOf(name: string, dir: string, cfg: object): string | undefined {
  const fromCfg = (cfg as { box?: unknown }).box;
  const m = /^box\s*:\s*["']?([^"'\s#]+)["']?\s*(?:#.*)?$/m.exec(read(join(dir, AGENT_YAML)) ?? "");
  const raw = fromCfg !== undefined && fromCfg !== null ? fromCfg : m?.[1];
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !BOX_NAME_RE.test(raw)) throw new PayloadError(`persona '${name}': its box key is not a valid box name`);
  return raw;
}

export function exportHome(home: string, out: string): { variables: string[] } {
  const reg = new Map<string, string>();
  const argsServers: string[] = [];
  const write = (name: string, files: Record<string, string>) => {
    const d = join(out, "personas", name);
    mkdirSync(d, { recursive: true });
    for (const [f, body] of Object.entries(files)) writeFileSync(join(d, f), body);
  };
  const defaultSoul = read(join(home, "SOUL.md"));
  const defaultMcp = read(join(home, ".mcp.json"));
  if (defaultSoul !== undefined) {
    write("default", { "SOUL.md": defaultSoul, ...(defaultMcp ? { "mcp.json": scrubMcp("default", ".mcp.json", defaultMcp, reg, argsServers) } : {}) });
  }
  const root = join(home, "personas");
  if (existsSync(root)) {
    for (const name of readdirSync(root).sort()) {
      const d = join(root, name);
      if (!statSync(d).isDirectory()) continue;
      if (!PERSONA_NAME_RE.test(name)) throw new PayloadError(`directory '${name}' is not a valid persona name`);
      let cfg: { slackUserId?: string; userToken?: string; runsOn?: unknown };
      try {
        cfg = (JSON.parse(read(join(d, "config.json")) ?? "{}") ?? null) as typeof cfg;
        if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) throw new Error("not an object");
      } catch {
        throw new PayloadError(`persona '${name}': config.json is malformed`);
      }
      refuseEnvironmentKey(name, d, cfg);
      // persona.yaml has no box key. Exporting without it would turn a boxed agent into an unboxed one at the next deploy.
      if (boxKeyOf(name, d, cfg) !== undefined) {
        throw new PayloadError(`persona '${name}': has a box key, which persona.yaml cannot carry; export it with --format agent-yaml`);
      }
      const lines = [`slackUserId: ${JSON.stringify(cfg.slackUserId ?? "")}`];
      // Carried only when the persona already names a node label; render
      // validates it against the label pattern like any other field.
      if (cfg.runsOn !== undefined) {
        if (typeof cfg.runsOn !== "string" || !LABEL_RE.test(cfg.runsOn)) {
          throw new PayloadError(`persona '${name}': config.json runsOn is not a valid node label`);
        }
        lines.push(`runsOn: ${JSON.stringify(cfg.runsOn)}`);
      }
      if (cfg.userToken) {
        const v = varFor(name);
        claim(reg, v, `${name}/userToken`);
        lines.push(`userToken: "\${${v}}"`); // the value never leaves $SLAUDE_HOME
      }
      const mcp = read(join(d, "mcp.json"));
      write(name, {
        "persona.yaml": lines.join("\n") + "\n",
        "SOUL.md": read(join(d, "SOUL.md")) ?? "",
        ...(mcp ? { "mcp.json": scrubMcp(name, "mcp.json", mcp, reg, argsServers) } : {}),
      });
    }
  }
  if (argsServers.length) {
    console.error(`[personas] review stdio args before committing (names only): ${argsServers.join(", ")}`);
  }
  return { variables: [...reg.keys()] };
}

/**
 * $SLAUDE_HOME to one agent.yaml per persona. `extract` reads a soul's
 * structure (default: the strict extractor, which serves its cache first);
 * secrets become the same `${PERSONA_*}` placeholders the plain export writes.
 */
export async function exportAgentYaml(
  home: string,
  out: string,
  opts: { only?: string; extract?: (soulMd: string) => Promise<SoulData> } = {},
): Promise<{ variables: string[] }> {
  const reg = new Map<string, string>();
  const argsServers: string[] = [];
  const extract = opts.extract ?? ((soulMd: string) => extractSoulData(soulMd, { strict: true }));
  const write = async (args: {
    name: string; soulMd: string; mcpFile?: string; mcpRaw?: string; slackUserId?: string; userToken?: string; runsOn?: string; box?: string;
  }) => {
    if (opts.only && opts.only !== args.name) return;
    const data = await extract(args.soulMd);
    const mcp = args.mcpRaw ? JSON.parse(scrubMcp(args.name, args.mcpFile ?? "mcp.json", args.mcpRaw, reg, argsServers)) : undefined;
    const prose = proseOnlySoul(args.soulMd);
    // With no prose left the soul is exported whole, and its own sections carry these settings.
    const exported = prose.trim() ? exportedChannelSettings(args.soulMd) : { channels: {}, dropped: [] };
    for (const d of exported.dropped) {
      console.error(`[personas] warning: persona '${args.name}': channel ${d.channel}: ${d.keys.join(", ")} not exported, agent.yaml has no key for them`);
    }
    const doc = agentDocument({
      name: args.name,
      description: data.identity.role,
      slackUserId: args.slackUserId,
      userToken: args.userToken,
      runsOn: args.runsOn,
      soul: prose.trim() ? prose : args.soulMd,
      ...documentPartsFromSoul(data),
      mcp,
      box: args.box,
      channels: exported.channels,
    });
    const dir = join(out, "personas", args.name);
    mkdirSync(dir, { recursive: true });
    // The modeline makes yaml-language-server editors complete and check the file.
    writeFileSync(join(dir, AGENT_YAML), `${AGENT_YAML_MODELINE}\n${yamlStringify(doc, { lineWidth: 0 })}`);
  };
  const defaultSoul = read(join(home, "SOUL.md"));
  if (defaultSoul !== undefined) await write({ name: "default", soulMd: defaultSoul, mcpFile: ".mcp.json", mcpRaw: read(join(home, ".mcp.json")) });
  const root = join(home, "personas");
  if (existsSync(root)) {
    for (const name of readdirSync(root).sort()) {
      const d = join(root, name);
      if (!statSync(d).isDirectory()) continue;
      if (!PERSONA_NAME_RE.test(name)) throw new PayloadError(`directory '${name}' is not a valid persona name`);
      const soulMd = read(join(d, "SOUL.md"));
      if (soulMd === undefined) throw new PayloadError(`persona '${name}' has no SOUL.md`);
      let cfg: { slackUserId?: string; userToken?: string; runsOn?: unknown };
      try {
        cfg = (JSON.parse(read(join(d, "config.json")) ?? "{}") ?? null) as typeof cfg;
        if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) throw new Error("not an object");
      } catch {
        throw new PayloadError(`persona '${name}': config.json is malformed`);
      }
      refuseEnvironmentKey(name, d, cfg);
      if (cfg.runsOn !== undefined && (typeof cfg.runsOn !== "string" || !LABEL_RE.test(cfg.runsOn))) {
        throw new PayloadError(`persona '${name}': config.json runsOn is not a valid node label`);
      }
      let userToken: string | undefined;
      if (cfg.userToken && (!opts.only || opts.only === name)) {
        const v = varFor(name);
        claim(reg, v, `${name}/userToken`);
        userToken = `\${${v}}`; // the value never leaves $SLAUDE_HOME
      }
      await write({ name, soulMd, mcpRaw: read(join(d, "mcp.json")), slackUserId: cfg.slackUserId, userToken, runsOn: cfg.runsOn as string | undefined, box: boxKeyOf(name, d, cfg) });
    }
  }
  if (argsServers.length) {
    console.error(`[personas] review stdio args before committing (names only): ${argsServers.join(", ")}`);
  }
  return { variables: [...reg.keys()] };
}

if (import.meta.main) {
  const [cmd, ...args] = process.argv.slice(2);
  const valued = new Set(["--revision", "--committed-at", "--out", "--format", "--persona"]);
  const flags = new Map<string, string>();
  const rest: string[] = []; // positionals, flags removed
  for (let i = 0; i < args.length; i++) {
    if (valued.has(args[i]!)) flags.set(args[i]!, args[++i] ?? "");
    else if (args[i]!.startsWith("--")) flags.set(args[i]!, "");
    else rest.push(args[i]!);
  }
  const flag = (n: string) => flags.get(n);
  try {
    if (cmd === "render" && rest[0]) {
      // boxes/: resolved to digests before the payload is built. --check reads files only (no registry,
      // no build); --no-push builds what the registry lacks without pushing, for a pull request's dry run.
      let boxes: BoxPayloadEntry[] | undefined;
      if (existsSync(join(rest[0], "boxes"))) {
        const mode = flags.has("--check") ? "static" : flags.has("--no-push") ? "check" : "push";
        const compiled = await compileBoxes(join(rest[0], "boxes"), {
          mode,
          registry: process.env[BOX_REGISTRY_ENV],
          ...(mode === "static" ? {} : { resolver: dockerResolver() }),
          log: (line) => console.error(`[personas] ${line}`),
        });
        boxes = compiled.boxes;
        if (compiled.unpushed.length && mode !== "static") {
          console.error(`[personas] warning: not pushed, so this payload is for a dry run only and must not be deployed (its image digests are stand-ins): ${compiled.unpushed.join(", ")}`);
        }
      }
      const p = renderDir(rest[0], {
        revision: flag("--revision") ?? process.env.GITHUB_SHA ?? "local",
        committedAt: flag("--committed-at") ?? new Date().toISOString(),
      }, (paths) => {
        if (flags.has("--check")) console.error(`[personas] unknown persona.yaml keys, left out of the payload (the gateway never sees them): ${paths.join(", ")}`);
      }, (warnings) => {
        for (const w of warnings) console.error(`[personas] warning: ${w}`);
      }, boxes);
      if (!flags.has("--check")) console.log(JSON.stringify(p, null, 2));
    } else if (cmd === "export") {
      const out = flag("--out") ?? "./persona-repo";
      const format = flag("--format") ?? "files";
      if (format !== "files" && format !== "agent-yaml") throw new PayloadError(`--format must be files or agent-yaml`);
      const persona = flag("--persona");
      if (persona !== undefined && format !== "agent-yaml") throw new PayloadError("--persona needs --format agent-yaml");
      const { variables } = format === "agent-yaml"
        ? await exportAgentYaml(paths.home, out, persona ? { only: persona } : {})
        : exportHome(paths.home, out);
      console.error(`[personas] exported to ${out}`);
      if (variables.length) console.error(`[personas] set these in the gateway environment: ${variables.join(", ")}`);
    } else if (cmd === "migrate" && rest[0]) {
      const r = await migratePersona({
        home: paths.home,
        name: rest[0],
        extract: (soulMd) => extractSoulData(soulMd, { strict: true }),
        ...(flag("--out") ? { out: flag("--out")! } : {}),
        keepSoul: flags.has("--keep-soul"),
        allowLoss: flags.has("--allow-loss"),
      });
      for (const w of r.warnings) console.error(`[personas] warning: ${w}`);
      console.error(`[personas] wrote ${r.file}`);
      if (r.soulMovedTo) console.error(`[personas] moved SOUL.md to ${r.soulMovedTo}`);
    } else {
      console.error("usage: personas migrate <name|default> [--out <dir>] [--keep-soul] [--allow-loss] | personas render <dir> [--revision <sha>] [--committed-at <iso>] [--check] | personas export [--out <dir>] [--format files|agent-yaml] [--persona <name>]");
      process.exit(2);
    }
  } catch (e) {
    console.error(`[personas] ${(e as Error).message}`);
    process.exit(1);
  }
}
