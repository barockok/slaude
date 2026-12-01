/**
 * Per-stage patches for a persona: `personas/<name>/stages/<stage>.yaml`.
 *
 * A patch is a strict merge patch over the authored agent document. It may set
 * only the keys of the table in the plan (section 2a): model, mcp, channels,
 * the access fields that differ per deployment, and mandate.scoped. Every list
 * is replaced whole, never merged. The merged document is validated by the
 * normal agent parser, so a patch cannot produce what the runtime refuses.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { parseAgentYaml } from "../persona/agent-def";
import { AGENT_YAML_MODELINE } from "../persona/agent-schema";
import { PayloadError } from "../persona/sync/payload";
import { CHANNEL_ID_RE } from "../refs/ids";

type Doc = Record<string, unknown>;

export interface StagePatchContext {
  persona: string;
  stage: string;
  /** The patch file name inside `stages/`, for messages. */
  file: string;
}

const ALLOWED = "channels, access, mcp, model, mandate.scoped";
const isMap = (v: unknown): v is Doc => typeof v === "object" && v !== null && !Array.isArray(v);

/** A channel boundary in one spelling: a bare id and the older `channel:<id>` both become `slack:channel:<id>`. */
export function normalizeBoundary(b: string): string {
  const v = b.trim();
  if (CHANNEL_ID_RE.test(v)) return `slack:channel:${v}`;
  if (v.startsWith("channel:") && CHANNEL_ID_RE.test(v.slice("channel:".length))) return `slack:${v}`;
  return v;
}

/** Applies one stage patch to a copy of `base`. Throws an Error naming the persona, file and key. */
export function applyStagePatch(base: Doc, patch: unknown, ctx: StagePatchContext): Doc {
  const where = `persona '${ctx.persona}': stages/${ctx.file}`;
  const notStageKey = (k: string): never => {
    throw new Error(`${where} key '${k}' is not a stage key; a stage patch may set only ${ALLOWED}`);
  };
  const mustMap = (k: string, v: unknown): Doc => {
    if (!isMap(v)) throw new Error(`${where} ${k} must be a mapping`);
    return v;
  };
  /** The sub-mapping of `parent` at `key` as a fresh copy, or an empty one. */
  const childOf = (parent: Doc, key: string, path: string): Doc => (parent[key] === undefined || parent[key] === null ? {} : { ...mustMap(path, parent[key]) });
  /** Replaces a value, or drops the key for null. */
  const put = (into: Doc, key: string, v: unknown): void => {
    if (v === null) delete into[key];
    else into[key] = v;
  };

  if (patch === null || patch === undefined) return { ...base };
  if (!isMap(patch)) throw new Error(`${where} must be a mapping`);
  const out: Doc = { ...base };

  // Keys added by a patch are appended in a fixed order (below), whatever the patch order.
  for (const k of Object.keys(patch)) if (!["model", "mcp", "mandate", "access", "channels"].includes(k)) notStageKey(k);

  if ("model" in patch) put(out, "model", patch.model);

  if ("mcp" in patch) {
    const p = mustMap("mcp", patch.mcp);
    for (const k of Object.keys(p)) if (k !== "mcpServers" && k !== "privateServices") notStageKey(`mcp.${k}`);
    const mcp = childOf(out, "mcp", "mcp");
    if ("mcpServers" in p) {
      const servers = childOf(mcp, "mcpServers", "mcp.mcpServers");
      for (const [name, entry] of Object.entries(mustMap("mcp.mcpServers", p.mcpServers))) put(servers, name, entry);
      mcp.mcpServers = servers;
    }
    if ("privateServices" in p) put(mcp, "privateServices", p.privateServices);
    out.mcp = mcp;
  }

  if ("mandate" in patch) {
    const p = mustMap("mandate", patch.mandate);
    if ("global" in p) throw new Error(`${where} mandate.global is not a stage key; a stage patch may set only mandate.scoped`);
    for (const k of Object.keys(p)) if (k !== "scoped") notStageKey(`mandate.${k}`);
    const mandate = childOf(out, "mandate", "mandate");
    if ("scoped" in p) {
      const incoming = p.scoped;
      if (incoming === null) throw new Error(`${where} mandate.scoped cannot be removed by a stage patch`);
      if (!Array.isArray(incoming)) mandate.scoped = incoming;
      else {
        const list: unknown[] = Array.isArray(mandate.scoped) ? [...mandate.scoped] : [];
        const keyOf = (e: unknown): string | null => (isMap(e) && typeof e.boundary === "string" ? normalizeBoundary(e.boundary) : null);
        for (const entry of incoming) {
          const key = keyOf(entry);
          const at = key === null ? -1 : list.findIndex((e) => keyOf(e) === key);
          if (at >= 0) list[at] = entry;
          else list.push(entry);
        }
        mandate.scoped = list;
      }
    }
    out.mandate = mandate;
  }

  if ("access" in patch) {
    const p = mustMap("access", patch.access);
    const plain = ["manager", "backupManager", "approvalTimeoutSeconds", "approvers", "dm", "blocked", "redact"];
    for (const k of Object.keys(p)) if (k !== "channels" && !plain.includes(k)) notStageKey(`access.${k}`);
    if (p.manager === null) throw new Error(`${where} access.manager cannot be removed by a stage patch`);
    const access = childOf(out, "access", "access");
    for (const k of plain) if (k in p) put(access, k, p[k]);
    if ("channels" in p) {
      const c = mustMap("access.channels", p.channels);
      for (const k of Object.keys(c)) if (k !== "public" && k !== "trusted") notStageKey(`access.channels.${k}`);
      const classes = childOf(access, "channels", "access.channels");
      for (const k of ["public", "trusted"]) if (k in c) put(classes, k, c[k]);
      access.channels = classes;
    }
    out.access = access;
  }

  if ("channels" in patch) {
    const incoming = mustMap("channels", patch.channels);
    const patched = new Map(Object.entries(incoming).map(([k, v]) => [normalizeBoundary(k), [k, v] as const]));
    const result: Doc = {};
    for (const [k, v] of Object.entries(childOf(out, "channels", "channels"))) {
      const hit = patched.get(normalizeBoundary(k));
      if (!hit) result[k] = v;
      else {
        patched.delete(normalizeBoundary(k));
        if (hit[1] !== null) result[hit[0]] = hit[1];
      }
    }
    for (const [k, v] of patched.values()) if (v !== null) result[k] = v;
    out.channels = result;
  }

  // Re-insert so keys a patch added land in the documented order after the authored ones.
  const ordered: Doc = {};
  for (const k of Object.keys(base)) if (k in out) ordered[k] = out[k];
  for (const k of ["model", "mcp", "mandate", "access", "channels"]) if (k in out && !(k in ordered)) ordered[k] = out[k];
  return ordered;
}

/**
 * The flat agent.yaml text for one stage of a persona, or null when the persona has no
 * stage patch for it (the caller keeps the authored text). A file in `stages/` that
 * names no stage is refused even when another stage is being resolved.
 */
export function stagePatchedYaml(opts: { dir: string; persona: string; stage: string; stages: string[]; authored: string }): string | null {
  const stagesDir = join(opts.dir, "stages");
  if (!existsSync(stagesDir)) return null;
  const files = readdirSync(stagesDir).filter((f) => !f.startsWith(".")).sort();
  for (const f of files) {
    if (!f.endsWith(".yaml") || !opts.stages.includes(f.slice(0, -".yaml".length))) {
      throw new Error(`persona '${opts.persona}': stages/${f} names no stage of slaude.yaml (stages: ${opts.stages.join(", ")})`);
    }
  }
  const file = `${opts.stage}.yaml`;
  if (!files.includes(file)) return null;
  let patch: unknown;
  try {
    patch = parse(readFileSync(join(stagesDir, file), "utf8"));
  } catch (e) {
    throw new Error(`persona '${opts.persona}': stages/${file} is not valid YAML: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
  }
  const authored = parse(opts.authored);
  if (!isMap(authored)) throw new Error(`persona '${opts.persona}': agent.yaml must be a mapping`);
  const merged = applyStagePatch(authored, patch, { persona: opts.persona, stage: opts.stage, file });
  const text = `# Generated by slaude bundle from personas/${opts.persona}/agent.yaml (stage ${opts.stage}). Do not edit.\n${AGENT_YAML_MODELINE}\n${stringify(merged, { lineWidth: 0 })}`;
  try {
    parseAgentYaml(opts.persona, text);
  } catch (e) {
    if (!(e instanceof PayloadError)) throw e;
    throw new Error(`persona '${opts.persona}' (stage ${opts.stage}): ${e.message.replace(`persona '${opts.persona}': `, "")}`);
  }
  return text;
}
