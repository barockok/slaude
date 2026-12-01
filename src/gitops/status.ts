/**
 * `slaude status`: compare what a process runs (the `build` object of /healthz,
 * or a home's `.bundle.json`) with `stages/<stage>.lock`, and report plugin
 * drift from the install receipt. Pure comparison plus an injected fetch; the
 * command lives in src/cli/status.ts.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { anyLockfileSchema } from "../config/manifest-schema";
import { installedTreeHash, readReceipt, type ReceiptEntry } from "../install/receipt";
import { sha256Hex } from "./canonical";
import { readBundleManifest } from "./bundle-manifest";
import type { StageLock } from "./stage-lock";

/** Exit 3: the process could not be asked, or its answer is not a build report. */
export class StatusUnreachable extends Error {}

const nullableStr = z.string().nullable().default(null);
const LiveBuildSchema = z.object({
  version: z.string().min(1),
  image: nullableStr,
  stage: nullableStr,
  bundle: nullableStr,
  source: nullableStr,
  commit: nullableStr,
  lock: nullableStr,
  revision: nullableStr,
});
export type LiveBuild = z.infer<typeof LiveBuildSchema>;

export type FetchFn = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** `GET <base>/healthz` and return its `build`. */
export async function fetchLiveBuild(base: string, fetchFn: FetchFn = fetch as unknown as FetchFn, timeoutMs = 10_000): Promise<LiveBuild> {
  const url = `${base.replace(/\/+$/, "")}/healthz`;
  let body: unknown;
  try {
    const res = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    body = await res.json();
  } catch (e) {
    throw new StatusUnreachable(`cannot read ${url}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const build = (body as { build?: unknown } | null)?.build;
  const r = LiveBuildSchema.safeParse(build);
  if (!r.success) throw new StatusUnreachable(`${url} did not answer with a build report (${r.error.issues[0]?.path.join(".") || "build"}: ${r.error.issues[0]?.message})`);
  return r.data;
}

/** The same report read from a home on disk (`.bundle.json` and `slaude.lock`); the image is not knowable there. */
export function liveBuildFromHome(home: string): LiveBuild {
  const mf = readBundleManifest(home);
  const lockFile = join(home, "slaude.lock");
  return {
    version: mf?.slaude ?? "unknown",
    image: null,
    stage: mf?.stage ?? null,
    bundle: mf?.hash ?? null,
    source: mf?.source ?? null,
    commit: mf?.commit ?? null,
    lock: existsSync(lockFile) ? "sha256:" + sha256Hex(readFileSync(lockFile)) : null,
    revision: null,
  };
}

export interface FieldResult {
  name: string;
  live: string | null;
  expected: string | null;
  ok: boolean;
}

export const NOT_REPORTED = "not reported";

/**
 * Version always; image only when both sides have it (`strict` demands it);
 * bundle (a sync stage: revision against commit); lock; source and commit when
 * the process reports them.
 */
export function compareBuild(lock: StageLock, live: LiveBuild, opts: { strict?: boolean } = {}): FieldResult[] {
  const out: FieldResult[] = [];
  const eq = (name: string, l: string | null, e: string | null, ok = l === e) => out.push({ name, live: l, expected: e, ok });
  eq("version", live.version, lock.runtime.version);
  const img = live.image !== null && lock.runtime.image !== null;
  eq("image", live.image, lock.runtime.image, img ? live.image === lock.runtime.image : !opts.strict);
  if (lock.mode === "sync") eq("revision", live.revision, lock.commit);
  else eq("bundle", live.bundle, lock.bundle);
  eq("lock", live.lock, lock.lock);
  if (lock.mode === "disk") {
    eq("source", live.source, lock.source, live.source === null || live.source === lock.source);
    eq("commit", live.commit, lock.commit, live.commit === null || live.commit === lock.commit);
  }
  return out;
}

export const fieldText = (v: string | null): string => v ?? NOT_REPORTED;

/** One line per failing field: `<field>: live <x>, lock <y>`. */
export function mismatchLines(fields: FieldResult[]): string[] {
  return fields.filter((f) => !f.ok).map((f) => `${f.name}: live ${fieldText(f.live)}, lock ${fieldText(f.expected)}`);
}

export type PluginStatus = "ok" | "missing" | "modified" | "unlocked";
export interface PluginResult {
  id: string;
  kind: "plugin" | "skill";
  status: PluginStatus;
}

function entryStatus(e: ReceiptEntry | undefined, lockedSha: string): PluginStatus {
  if (!e || !existsSync(e.path)) return "missing";
  if (e.sha !== lockedSha) return "modified";
  try {
    return installedTreeHash(e.path) === e.treeHash ? "ok" : "modified";
  } catch {
    return "missing";
  }
}

/**
 * Plugin drift of a home: each plugin and skill of its `slaude.lock` is `ok`,
 * `missing` (no receipt entry or the directory is gone), `modified` (another
 * commit than the lock, or the directory's tree hash differs from the receipt)
 * or `unlocked` (installed, not in the lock).
 */
export function pluginDrift(home: string): PluginResult[] {
  const receipt = readReceipt(home);
  const out: PluginResult[] = [];
  const lockFile = join(home, "slaude.lock");
  let lock: z.infer<typeof anyLockfileSchema> | null = null;
  if (existsSync(lockFile)) {
    try {
      lock = anyLockfileSchema.parse(JSON.parse(readFileSync(lockFile, "utf8")));
    } catch {
      throw new Error(`${lockFile} is not a readable slaude.lock`);
    }
  }
  const seenPlugins = new Set<string>();
  const seenSkills = new Set<string>();
  if (lock) {
    for (const mp of Object.values(lock.marketplaces)) {
      for (const name of Object.keys(mp.plugins)) {
        const key = Object.keys(receipt.plugins).find((k) => k === name || k.startsWith(`${name}@`));
        if (key) seenPlugins.add(key);
        out.push({ id: key ?? name, kind: "plugin", status: entryStatus(key ? receipt.plugins[key] : undefined, mp.sha) });
      }
    }
    for (const [slug, sk] of Object.entries(lock.skills)) {
      seenSkills.add(slug);
      out.push({ id: slug, kind: "skill", status: entryStatus(receipt.skills[slug], sk.sha) });
    }
  }
  for (const k of Object.keys(receipt.plugins)) if (!seenPlugins.has(k)) out.push({ id: k, kind: "plugin", status: "unlocked" });
  for (const k of Object.keys(receipt.skills)) if (!seenSkills.has(k)) out.push({ id: k, kind: "skill", status: "unlocked" });
  return out;
}
