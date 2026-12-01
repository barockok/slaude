// slaude lock <repo> [--machine <label>] [--update [<id>]] [--check]
//
// Resolves every plugin and skill ref of machines/<label>/slaude.json to a
// commit SHA and writes machines/<label>/slaude.lock (version 2) without
// installing anything. Without --update an entry the lock already pins is kept.
// --check writes nothing: exit 1 when the lock does not satisfy the manifest
// or its manifest_sha256 differs.
// Exit codes: 0 ok, 1 check failed, 2 usage or unreadable input, 3 git failure.
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { anyLockfileSchema, manifestSchema, type LockfileV2, type Manifest } from "../config/manifest-schema";
import { resolveRef } from "../install/git";
import { UnknownEntryError, buildLock, canonicalJson, manifestSha256, normalizeManifest, unsatisfiedEntries } from "../install/resolve";

const USAGE = "usage: slaude lock <repo> [--machine <label>] [--update [<id>]] [--check]";

export interface LockDeps {
  resolveRef?: (url: string, ref: string) => string;
  log?: (m: string) => void;
  error?: (m: string) => void;
}

interface Parsed {
  repo: string;
  machine?: string;
  update: boolean | string;
  check: boolean;
}

function parseArgs(argv: string[]): Parsed | string {
  let repo: string | undefined;
  let machine: string | undefined;
  let update: boolean | string = false;
  let check = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--check") check = true;
    else if (a === "--machine") {
      machine = argv[++i];
      if (!machine || machine.startsWith("--")) return "--machine needs a label";
    } else if (a === "--update") {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        update = next;
        i++;
      } else update = true;
    } else if (a.startsWith("--")) return `unknown option ${a}`;
    else if (!repo) repo = a;
    else return `unexpected argument ${a}`;
  }
  if (!repo) return "a repository directory is required";
  return { repo, machine, update, check };
}

export async function main(argv: string[], deps: LockDeps = {}): Promise<number> {
  const log = deps.log ?? ((m: string) => console.log(m));
  const error = deps.error ?? ((m: string) => console.error(m));
  const args = parseArgs(argv);
  if (typeof args === "string") {
    error(`[lock] ${args}\n${USAGE}`);
    return 2;
  }
  const repo = resolve(args.repo);
  const machinesDir = join(repo, "machines");
  let label = args.machine;
  if (!label) {
    const labels = existsSync(machinesDir) ? readdirSync(machinesDir).filter((n) => existsSync(join(machinesDir, n, "slaude.json"))).sort() : [];
    if (labels.length !== 1) {
      error(`[lock] ${labels.length ? `several machines (${labels.join(", ")}): pass --machine <label>` : `no machines/<label>/slaude.json in ${repo}`}`);
      return 2;
    }
    label = labels[0]!;
  }
  const dir = join(machinesDir, label);
  const manifestPath = join(dir, "slaude.json");
  const lockPath = join(dir, "slaude.lock");
  if (!existsSync(manifestPath)) {
    error(`[lock] machine "${label}": no slaude.json at ${manifestPath}`);
    return 2;
  }
  let manifest: Manifest;
  try {
    manifest = manifestSchema.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
  } catch (e: any) {
    error(`[lock] machine "${label}": invalid slaude.json: ${e?.message ?? e}`);
    return 2;
  }

  let prior: LockfileV2 | null = null;
  let priorVersion1 = false;
  if (existsSync(lockPath)) {
    try {
      const l = anyLockfileSchema.parse(JSON.parse(readFileSync(lockPath, "utf8")));
      if (l.version === 2) prior = l;
      else priorVersion1 = true;
    } catch {
      if (args.check) {
        error(`[lock] machine "${label}": slaude.lock is unreadable`);
        return 1;
      }
    }
  }

  if (args.check) {
    if (!prior) {
      error(`[lock] machine "${label}": ${priorVersion1 ? "slaude.lock is version 1" : "no slaude.lock"}; run slaude lock`);
      return 1;
    }
    const problems = unsatisfiedEntries(normalizeManifest(manifest), prior);
    if (prior.manifest_sha256 !== manifestSha256(manifest)) problems.push("slaude.json (manifest_sha256 differs)");
    if (problems.length) {
      error(`[lock] machine "${label}": slaude.lock does not satisfy slaude.json:`);
      for (const p of problems) error(`  - ${p}`);
      return 1;
    }
    log(`[lock] machine "${label}": slaude.lock satisfied`);
    return 0;
  }

  let lock: LockfileV2;
  try {
    lock = buildLock({ manifest, prior, update: args.update, resolve: deps.resolveRef ?? resolveRef });
  } catch (e: any) {
    if (e instanceof UnknownEntryError) {
      error(`[lock] ${e.message}`);
      return 2;
    }
    error(`[lock] machine "${label}": could not resolve a ref: ${e?.message ?? e}`);
    return 3;
  }
  writeFileSync(lockPath + ".tmp", canonicalJson(lock), "utf8");
  renameSync(lockPath + ".tmp", lockPath);
  const n = Object.keys(lock.marketplaces).length + Object.keys(lock.skills).length + Object.keys(lock.knowledge).length;
  log(`[lock] machine "${label}": wrote ${lockPath} (${n} pinned)`);
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
