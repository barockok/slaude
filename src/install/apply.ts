// The installer: read slaude.json and slaude.lock under a home directory,
// clone what they name, copy it into place, write the lock and the receipt.
// Returns an exit code instead of exiting, so it can be tested in process.
//
// Exit codes: 0 ok, 1 --check found drift, 2 schema error, 3 git/net error or
// a --frozen mismatch, 4 marketplace error.
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  anyLockfileSchema,
  manifestSchema,
  resolveGitUrl,
  resolveSkillSlug,
  type AnyLockfile,
  type Lockfile,
  type LockfileV2,
  type Manifest,
} from "../config/manifest-schema";
import { builtinSkillRefusal, isBuiltinSkillName } from "../soul/builtin";
import {
  deriveMarketplaceSlug,
  detectMarketplaceSource,
  emptyInstalledPlugins,
  mergeInstalledPlugin,
  mergeKnownMarketplace,
  mergeSettings,
  pluginKey,
  type InstalledPluginsFile,
  type KnownMarketplacesEntry,
  type McSource,
  type SettingsPatch,
} from "../cli/cc-plugin-metadata";
import { gitClone, resolveRef, shortSha } from "./git";
import { installedTreeHash, writeReceipt, type ReceiptEntry } from "./receipt";
import { knowledgeFollows, manifestSha256, normalizeManifest, unsatisfiedEntries } from "./resolve";

export interface InstallOptions {
  home: string;
  /** The directory that holds plugins/ (a Claude Code config dir shape). */
  pluginConfig: string;
  update?: boolean;
  frozen?: boolean;
  check?: boolean;
  /** Install plugins and skills only: no KB is cloned or updated, and the lock keeps its KB entries. */
  skipKnowledge?: boolean;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
  error?: (msg: string) => void;
}

class Exit extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

function sanitizePathSegment(segment: string): string {
  return segment.replace(/[:\/]/g, "_").replace(/[^a-zA-Z0-9._-]/g, "_");
}

// Stage clones inside a sibling of the eventual destination so `renameSync`
// stays on the same filesystem. Container deploys often subPath-mount
// $SLAUDE_HOME/{.claude,skills,knowledge} as separate volumes, so a single
// $SLAUDE_HOME/.tmp would cross devices (EXDEV).
export function siblingTmpdir(destParent: string): string {
  mkdirSync(destParent, { recursive: true });
  const d = join(destParent, ".tmp");
  mkdirSync(d, { recursive: true });
  return d;
}

export function copyDirContents(srcDir: string, targetDir: string): void {
  mkdirSync(targetDir, { recursive: true });
  for (const file of readdirSync(srcDir)) {
    const s = join(srcDir, file);
    const d = join(targetDir, file);
    if (statSync(s).isDirectory()) cpSync(s, d, { recursive: true, verbatimSymlinks: true });
    else writeFileSync(d, readFileSync(s));
  }
}

export async function runInstall(opts: InstallOptions): Promise<number> {
  try {
    return await install(opts);
  } catch (e) {
    if (e instanceof Exit) return e.code;
    throw e;
  }
}

function install(opts: InstallOptions): number {
  const log = opts.log ?? ((m: string) => console.log(m));
  const warn = opts.warn ?? ((m: string) => console.warn(m));
  const error = opts.error ?? ((m: string) => console.error(m));
  const { home, pluginConfig } = opts;
  const update = !!opts.update;
  const skillsDir = join(home, "skills");
  const knowledgeDir = join(home, "knowledge");
  const fail = (code: number): never => {
    throw new Exit(code);
  };

  const manifestPath = join(home, "slaude.json");
  if (!existsSync(manifestPath)) {
    log("[install] no slaude.json - nothing to install");
    return 0;
  }
  let rawManifest: Manifest;
  try {
    rawManifest = manifestSchema.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
  } catch (e: any) {
    error(`[install] invalid slaude.json: ${e?.message ?? e}`);
    return 2;
  }
  const manifest = normalizeManifest(rawManifest);

  // The lock on disk, of either version. A version 2 lock is written only by
  // `slaude lock`, so install reads it and never replaces it.
  const lockPath = join(home, "slaude.lock");
  let onDisk: AnyLockfile | null = null;
  if (existsSync(lockPath)) {
    try {
      onDisk = anyLockfileSchema.parse(JSON.parse(readFileSync(lockPath, "utf8")));
    } catch {
      if (!update) warn("[install] unreadable lockfile - treating as empty");
    }
  }
  const lockV2: LockfileV2 | null = onDisk?.version === 2 ? onDisk : null;
  const freshLock = (): Lockfile => ({
    version: 1,
    generated_at: new Date().toISOString(),
    marketplaces: {},
    skills: {},
    knowledge: {},
  });
  let lock: Lockfile = onDisk?.version === 1 && !update ? onDisk : freshLock();
  if (opts.skipKnowledge && onDisk?.version === 1) lock.knowledge = { ...onDisk.knowledge };
  const readLock: AnyLockfile = lockV2 ?? lock;

  if (opts.check) {
    const unsatisfied = unsatisfiedEntries(manifest, readLock);
    if (lockV2 && lockV2.manifest_sha256 !== manifestSha256(rawManifest)) {
      unsatisfied.push("slaude.json (manifest_sha256 differs)");
    }
    if (unsatisfied.length) {
      error("[install] unsatisfied entries:");
      for (const u of unsatisfied) error(`  - ${u}`);
      return 1;
    }
    log("[install] lockfile satisfied");
    return 0;
  }

  const strict = !!opts.frozen && !!lockV2;
  if (opts.frozen) {
    if (!lockV2) warn("[install] slaude.lock is version 1, so --frozen does not pin; run slaude lock");
    const missing = unsatisfiedEntries(manifest, readLock);
    if (lockV2 && lockV2.manifest_sha256 !== manifestSha256(rawManifest)) {
      missing.push("slaude.json (changed since slaude lock; manifest_sha256 differs)");
    }
    if (missing.length) {
      error("[install] --frozen: the following entries are not in slaude.lock:");
      for (const m of missing) error(`  - ${m}`);
      error("Run slaude lock (or install --update for a version 1 lock) to resolve and regenerate the lockfile.");
      return 3;
    }
  }

  /** Clone at the locked SHA and verify HEAD, or fail with the --frozen message. */
  const frozenClone = (kind: string, id: string, url: string, ref: string, pinned: string, dir: string): string => {
    let head: string;
    try {
      head = gitClone(url, pinned, dir);
    } catch {
      // The pinned commit cannot be fetched: report where the ref points now.
      let now = "an unreachable commit";
      try {
        now = shortSha(resolveRef(url, ref));
      } catch {
        /* keep the generic text */
      }
      error(`[install] --frozen: ${kind} ${id} resolved to ${now}, slaude.lock pins ${shortSha(pinned)}`);
      return fail(3);
    }
    if (head !== pinned) {
      error(`[install] --frozen: ${kind} ${id} resolved to ${shortSha(head)}, slaude.lock pins ${shortSha(pinned)}`);
      fail(3);
    }
    return head;
  };

  const cloneOrExit = (what: string, url: string, ref: string, dir: string): string => {
    try {
      return gitClone(url, ref, dir);
    } catch (e: any) {
      error(`[install] git clone failed for ${what}: ${e?.message ?? e}`);
      return fail(3);
    }
  };

  let installed = 0;
  let skipped = 0;
  const receipt = { plugins: {} as Record<string, ReceiptEntry>, skills: {} as Record<string, ReceiptEntry> };

  // --- Plugins ---
  // Dedupe by (marketplace, ref) so one clone serves many plugins from the same marketplace
  const mpEntries = new Map<string, { marketplace: string; ref: string; plugins: string[] }>();
  for (const e of manifest.plugins) {
    const key = `${e.marketplace}@${e.ref}`;
    if (!mpEntries.has(key)) mpEntries.set(key, { marketplace: e.marketplace, ref: e.ref, plugins: [] });
    mpEntries.get(key)!.plugins.push(e.plugin);
  }

  const ccEnabledKeys: string[] = [];
  const ccMarketplaces: Record<string, { source: McSource }> = {};
  const ccKnownMarketplacesUpdates: Array<[string, KnownMarketplacesEntry]> = [];
  const ccInstalledPluginUpdates: Array<{ pluginKey: string; installPath: string; version: string; sha: string }> = [];

  for (const [key, entry] of mpEntries) {
    const resolvedUrl = resolveGitUrl(entry.marketplace);
    // Always clone into a tmp dir first: the canonical marketplace slug (from
    // marketplace.json `name`) is not known until the index is read.
    const stagingClone = mkdtempSync(join(siblingTmpdir(join(pluginConfig, "plugins")), "slaude-mp-"));
    let sha: string;
    try {
      sha = strict
        ? frozenClone("plugin", entry.plugins.join(","), resolvedUrl, entry.ref, lockV2!.marketplaces[key]!.sha, stagingClone)
        : gitClone(resolvedUrl, entry.ref, stagingClone);
    } catch (e: any) {
      rmSync(stagingClone, { recursive: true, force: true });
      if (e instanceof Exit) throw e;
      error(`[install] git clone failed for ${key}: ${e?.message ?? e}`);
      return 3;
    }

    // Prefer Claude Code's .claude-plugin/marketplace.json, fall back to the root.
    const mpJsonPath = [join(stagingClone, ".claude-plugin", "marketplace.json"), join(stagingClone, "marketplace.json")].find((p) =>
      existsSync(p),
    );
    if (!mpJsonPath) {
      rmSync(stagingClone, { recursive: true, force: true });
      error(`[install] marketplace.json missing in ${key} (looked at .claude-plugin/marketplace.json and marketplace.json)`);
      return 4;
    }
    // Accept either { path, version } (slaude shape) or { source } (CC shape).
    let mpJson: {
      name?: string;
      plugins: Array<{ name: string; version?: string; path?: string; source?: string }>;
    };
    try {
      mpJson = JSON.parse(readFileSync(mpJsonPath, "utf8"));
    } catch (e: any) {
      rmSync(stagingClone, { recursive: true, force: true });
      error(`[install] unreadable marketplace.json in ${key}: ${e?.message ?? e}`);
      return 4;
    }

    // Canonical marketplace slug: used in cache paths and the CC plugin key.
    const mpSlug = mpJson.name?.trim() || deriveMarketplaceSlug(entry.marketplace);
    const mpInstallLocation = join(pluginConfig, "plugins", "marketplaces", mpSlug);
    const mpCacheDir = join(pluginConfig, "plugins", "cache", mpSlug);

    mkdirSync(join(pluginConfig, "plugins", "marketplaces"), { recursive: true });
    if (existsSync(mpInstallLocation)) rmSync(mpInstallLocation, { recursive: true, force: true });
    renameSync(stagingClone, mpInstallLocation);
    installed++;

    const mpPlugins: Record<string, { version: string; subdir: string }> = {};
    for (const pn of entry.plugins) {
      const mpPlugin = mpJson.plugins.find((p) => p.name === pn);
      if (!mpPlugin) {
        const available = mpJson.plugins.map((p) => p.name).join(", ") || "(none)";
        error(`[install] plugin "${pn}" not found in ${key}. Available: ${available}`);
        return 4;
      }
      const subdir =
        mpPlugin.path ?? (typeof mpPlugin.source === "string" ? mpPlugin.source.replace(/^\.\//, "") : undefined);
      const version = mpPlugin.version ?? entry.ref;
      const targetDir = join(mpCacheDir, sanitizePathSegment(pn), sanitizePathSegment(version));
      const srcDir = subdir ? join(mpInstallLocation, subdir) : mpInstallLocation;

      if (existsSync(targetDir)) rmSync(targetDir, { recursive: true, force: true });
      copyDirContents(srcDir, targetDir);
      mpPlugins[pn] = { version, subdir: subdir ?? "." };

      const pKey = pluginKey(pn, mpSlug);
      ccEnabledKeys.push(pKey);
      ccInstalledPluginUpdates.push({ pluginKey: pKey, installPath: targetDir, version, sha });
      receipt.plugins[pKey] = { sha, treeHash: installedTreeHash(targetDir), path: targetDir };
    }
    lock.marketplaces[key] = { sha, plugins: mpPlugins };

    const source = detectMarketplaceSource(entry.marketplace, entry.ref);
    ccMarketplaces[mpSlug] = { source };
    ccKnownMarketplacesUpdates.push([
      mpSlug,
      { source, installLocation: mpInstallLocation, lastUpdated: new Date().toISOString() },
    ]);
  }

  if (mpEntries.size > 0) {
    writeCcPluginMetadata(pluginConfig, {
      knownMarketplacesUpdates: ccKnownMarketplacesUpdates,
      installedPluginUpdates: ccInstalledPluginUpdates,
      settingsEnabledKeys: ccEnabledKeys,
      settingsMarketplaces: ccMarketplaces,
    });
  }

  // --- Skills + Knowledge ---
  // Dedupe by (git, ref) so one clone serves many entries from the same repo.
  // Under a strict --frozen the ref is the locked SHA of each skill.
  type SkillItem = { entry: Manifest["skills"][number]; slug: string; entryPath: string };
  const skillGroups = new Map<string, { url: string; ref: string; pinned: boolean; skills: SkillItem[] }>();
  for (const e of manifest.skills) {
    if (!e.git) {
      skipped++;
      continue;
    }
    const slug = resolveSkillSlug(e);
    if (isBuiltinSkillName(slug)) {
      warn(`[install] skill "${slug}": ${builtinSkillRefusal(slug)} - skipping`);
      skipped++;
      continue;
    }
    const pin = strict ? lockV2!.skills[slug]!.sha : undefined;
    const key = `${e.git}@${pin ?? e.ref}`;
    if (!skillGroups.has(key)) skillGroups.set(key, { url: resolveGitUrl(e.git), ref: pin ?? e.ref!, pinned: !!pin, skills: [] });
    skillGroups.get(key)!.skills.push({ entry: e, slug, entryPath: e.path ?? slug });
  }

  type KbItem = { entry: Manifest["knowledge"][number]; label: string; entryPath: string };
  const kbGroups = new Map<string, { url: string; ref: string; kbs: KbItem[] }>();
  for (const e of manifest.knowledge) {
    if (!e.git) {
      skipped++;
      continue;
    }
    const follows = knowledgeFollows(e);
    const key = `${e.git}@${follows}`;
    if (!kbGroups.has(key)) kbGroups.set(key, { url: resolveGitUrl(e.git), ref: follows, kbs: [] });
    kbGroups.get(key)!.kbs.push({ entry: e, label: e.label, entryPath: e.path ?? e.label });
  }

  for (const [, group] of skillGroups) {
    const first = group.skills[0]!;
    const lockEntry = lock.skills[resolveSkillSlug(first.entry)];
    const cloneDir = mkdtempSync(join(siblingTmpdir(skillsDir), "slaude-install-"));
    try {
      const sha = group.pinned
        ? frozenClone("skill", first.slug, group.url, first.entry.ref!, group.ref, cloneDir)
        : cloneOrExit(`skill ${first.slug}`, group.url, group.ref, cloneDir);
      for (const { entry, slug, entryPath } of group.skills) {
        const targetDir = join(skillsDir, slug);
        const srcDir = join(cloneDir, entryPath);
        if (!existsSync(srcDir)) {
          warn(`[install] skill "${slug}" path "${entryPath}" not found in repo - skipping`);
          skipped++;
          continue;
        }
        const alreadyOk = !update && existsSync(targetDir) && lockEntry?.sha === sha;
        if (alreadyOk) {
          receipt.skills[slug] = { sha, treeHash: installedTreeHash(targetDir), path: targetDir };
          skipped++;
          continue;
        }
        if (existsSync(targetDir)) rmSync(targetDir, { recursive: true, force: true });
        copyDirContents(srcDir, targetDir);
        lock.skills[slug] = { git: entry.git!, ref: entry.ref!, sha, path: entryPath };
        receipt.skills[slug] = { sha, treeHash: installedTreeHash(targetDir), path: targetDir };
        installed++;
        if (!existsSync(join(targetDir, "SKILL.md"))) {
          warn(`[install] skill "${slug}" has no SKILL.md at path "${entryPath}" - will be skipped at runtime`);
        }
      }
    } finally {
      rmSync(cloneDir, { recursive: true, force: true });
    }
  }

  for (const [, group] of opts.skipKnowledge ? [] : kbGroups) {
    const lockEntry = lock.knowledge[group.kbs[0]!.label];
    const cloneDir = mkdtempSync(join(siblingTmpdir(knowledgeDir), "slaude-install-"));
    try {
      const sha = cloneOrExit(`knowledge ${group.kbs[0]!.label}`, group.url, group.ref, cloneDir);
      for (const { entry, label, entryPath } of group.kbs) {
        const targetDir = join(knowledgeDir, label);
        const srcDir = join(cloneDir, entryPath);
        if (!existsSync(srcDir)) {
          warn(`[install] knowledge "${label}" path "${entryPath}" not found in repo - skipping`);
          skipped++;
          continue;
        }
        if (!update && existsSync(targetDir) && lockEntry?.sha === sha) {
          skipped++;
          continue;
        }
        if (existsSync(targetDir)) rmSync(targetDir, { recursive: true, force: true });
        copyDirContents(srcDir, targetDir);
        lock.knowledge[label] = { git: entry.git!, ref: knowledgeFollows(entry), sha, path: entryPath };
        installed++;
        if (!existsSync(join(targetDir, "README.md")) && !existsSync(join(targetDir, "index.md"))) {
          warn(`[install] knowledge "${label}" has no README.md or index.md at path "${entryPath}" - will be skipped at runtime`);
        }
      }
    } finally {
      rmSync(cloneDir, { recursive: true, force: true });
    }
  }

  if (lockV2) {
    log("[install] slaude.lock is version 2: left as it is (slaude lock writes it)");
  } else {
    lock.generated_at = new Date().toISOString();
    writeFileSync(lockPath + ".tmp", JSON.stringify(lock, null, 2) + "\n", "utf8");
    renameSync(lockPath + ".tmp", lockPath);
  }
  writeReceipt(home, receipt);

  const total = manifest.plugins.length + manifest.skills.length + manifest.knowledge.length;
  log(
    `[install] ${total} entries: ${installed} installed, ${skipped} skipped (${manifest.plugins.length} plugins / ${manifest.skills.length} skills / ${manifest.knowledge.length} KBs)`,
  );
  return 0;
}

interface CcMetadataInput {
  knownMarketplacesUpdates: Array<[string, KnownMarketplacesEntry]>;
  installedPluginUpdates: Array<{ pluginKey: string; installPath: string; version: string; sha: string }>;
  settingsEnabledKeys: string[];
  settingsMarketplaces: Record<string, { source: McSource }>;
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  const tmp = path + ".tmp";
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  renameSync(tmp, path);
}

function readJsonOr<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function writeCcPluginMetadata(configDir: string, input: CcMetadataInput): void {
  const pluginsDir = join(configDir, "plugins");
  mkdirSync(pluginsDir, { recursive: true });

  const kmPath = join(pluginsDir, "known_marketplaces.json");
  let known = readJsonOr<Record<string, KnownMarketplacesEntry>>(kmPath, {});
  for (const [slug, entry] of input.knownMarketplacesUpdates) {
    known = mergeKnownMarketplace(known, slug, entry.source, entry.installLocation, entry.lastUpdated);
  }
  writeJsonAtomic(kmPath, known);

  const ipPath = join(pluginsDir, "installed_plugins.json");
  let installedPlugins = readJsonOr<InstalledPluginsFile>(ipPath, emptyInstalledPlugins());
  if (installedPlugins.version !== 2 || !installedPlugins.plugins) installedPlugins = emptyInstalledPlugins();
  for (const u of input.installedPluginUpdates) {
    installedPlugins = mergeInstalledPlugin(installedPlugins, u.pluginKey, u.installPath, u.version, u.sha);
  }
  writeJsonAtomic(ipPath, installedPlugins);

  // settings.json: merge enabledPlugins + extraKnownMarketplaces, keep every other key.
  const settingsPath = join(configDir, "settings.json");
  const settings = readJsonOr<SettingsPatch>(settingsPath, {});
  writeJsonAtomic(settingsPath, mergeSettings(settings, input.settingsEnabledKeys, input.settingsMarketplaces));
}
