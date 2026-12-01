// Pure manifest and lock logic: normalising entries, hashing the manifest,
// deciding whether a lock satisfies it, and building a version 2 lock.
import { createHash } from "node:crypto";
import {
  resolveGitUrl,
  resolveSkillSlug,
  resolveSkillSource,
  type AnyLockfile,
  type LockfileV2,
  type Manifest,
} from "../config/manifest-schema";

/** Thrown for a bad `--update <id>`: a usage error, not a network one. */
export class UnknownEntryError extends Error {}

/** JSON with sorted keys, two spaces, a trailing newline: the same bytes for the same data. */
export function canonicalJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])]));
    }
    return v;
  };
  return JSON.stringify(sort(value), null, 2) + "\n";
}

/** Hash of the parsed manifest, so a reformatted slaude.json still matches its lock. */
export function manifestSha256(manifest: Manifest): string {
  return createHash("sha256").update(canonicalJson(manifest)).digest("hex");
}

/** Vercel-style `source` entries become git + ref + path. Returns a copy. */
export function normalizeManifest(manifest: Manifest): Manifest {
  return {
    ...manifest,
    skills: manifest.skills.map((e) => {
      if (!e.source) return e;
      const r = resolveSkillSource(e.source);
      return { ...e, git: r.git, ref: r.ref, ...(r.path ? { path: r.path } : {}) };
    }),
  };
}

/** The ref an entry follows: plugins and skills always `ref`, knowledge `track` or `ref`. */
export function knowledgeFollows(e: { ref?: string; track?: string }): string {
  return (e.track ?? e.ref)!;
}

/** Entries the lock does not cover, as the words install and lock print. */
export function unsatisfiedEntries(manifest: Manifest, lock: AnyLockfile): string[] {
  const out: string[] = [];
  for (const e of manifest.plugins) {
    const key = `${e.marketplace}@${e.ref}`;
    if (!lock.marketplaces[key]?.plugins[e.plugin]) out.push(`plugin ${e.plugin} from ${key}`);
  }
  for (const e of normalizeManifest(manifest).skills) {
    if (!e.git) continue;
    const slug = resolveSkillSlug(e);
    if (!lock.skills[slug]) out.push(`skill ${slug}`);
  }
  for (const e of manifest.knowledge) {
    if (!e.git) continue;
    if (!lock.knowledge[e.label]) out.push(`knowledge ${e.label}`);
  }
  return out;
}

export interface BuildLockOptions {
  manifest: Manifest;
  /** The lock on disk when it is version 2; entries it already pins are kept. */
  prior: LockfileV2 | null;
  /** true: re-resolve everything. A string: re-resolve the entry with that id. */
  update: boolean | string;
  /** Maps (git url, ref) to a commit SHA. */
  resolve: (url: string, ref: string) => string;
}

/**
 * Resolve every plugin and skill ref to a SHA and return a version 2 lock.
 * Without `update`, an entry the prior lock already pins (same url and ref) is
 * kept, so the file only changes when you ask. An id is a plugin name, a skill
 * slug or a knowledge label.
 */
export function buildLock(opts: BuildLockOptions): LockfileV2 {
  const manifest = normalizeManifest(opts.manifest);
  const { prior, update } = opts;
  const lock: LockfileV2 = {
    version: 2,
    manifest_sha256: manifestSha256(opts.manifest),
    marketplaces: {},
    skills: {},
    knowledge: {},
  };
  const ids = new Set<string>();
  const wanted = (id: string) => update === true || update === id;
  const memo = new Map<string, string>();
  const resolve = (url: string, ref: string): string => {
    const k = `${url}\0${ref}`;
    if (!memo.has(k)) memo.set(k, opts.resolve(resolveGitUrl(url), ref));
    return memo.get(k)!;
  };

  for (const e of manifest.plugins) {
    ids.add(e.plugin);
    const key = `${e.marketplace}@${e.ref}`;
    const entry = lock.marketplaces[key] ?? (lock.marketplaces[key] = { sha: "", plugins: {} });
    entry.plugins[e.plugin] = {};
  }
  for (const [key, entry] of Object.entries(lock.marketplaces)) {
    const mp = manifest.plugins.find((p) => `${p.marketplace}@${p.ref}` === key)!;
    const names = Object.keys(entry.plugins);
    const kept = prior?.marketplaces[key];
    const refresh = update === true || names.some((n) => update === n);
    entry.sha = kept && !refresh ? kept.sha : resolve(mp.marketplace, mp.ref);
  }
  for (const e of manifest.skills) {
    if (!e.git) continue;
    const slug = resolveSkillSlug(e);
    ids.add(slug);
    const kept = prior?.skills[slug];
    const same = kept && kept.git === e.git && kept.ref === e.ref && kept.path === e.path;
    const sha = same && !wanted(slug) ? kept.sha : resolve(e.git, e.ref!);
    lock.skills[slug] = { git: e.git, ref: e.ref!, sha, ...(e.path ? { path: e.path } : {}) };
  }
  for (const e of manifest.knowledge) {
    if (!e.git) continue;
    ids.add(e.label);
    const kept = prior?.knowledge[e.label];
    const same = kept && kept.git === e.git && kept.ref === e.ref && kept.track === e.track;
    const sha = same && !wanted(e.label) ? kept.sha : resolve(e.git, knowledgeFollows(e));
    lock.knowledge[e.label] = {
      git: e.git,
      ...(e.track ? { track: e.track } : { ref: e.ref! }),
      sha,
      ...(e.path ? { path: e.path } : {}),
    };
  }
  if (typeof update === "string" && !ids.has(update)) {
    throw new UnknownEntryError(`--update ${update}: no plugin, skill or knowledge entry has that id`);
  }
  return lock;
}
