import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import pkg from "../package.json";
import { SLAUDE_HOME } from "./config/home";
import { m } from "./metrics";

/**
 * What this process is running, reported on /healthz (`build`) and as the
 * `slaude_build_info` gauge. Every field except `version` is null when the
 * thing it names is absent, so a home that was never built by `slaude bundle`
 * reports exactly the version and nothing else.
 */
export type BuildInfo = {
  /** package.json version of the running code. */
  version: string;
  /** SLAUDE_RUNTIME_IMAGE: the image reference the pipeline deployed. */
  image: string | null;
  stage: string | null;
  /** `hash` of $SLAUDE_HOME/.bundle.json: what runs. */
  bundle: string | null;
  /** The listed bundle files still match their recorded hashes. Null when there is no bundle or verification is off. */
  bundle_verified: boolean | null;
  source: string | null;
  commit: string | null;
  /** `sha256:` plus the hash of $SLAUDE_HOME/slaude.lock. */
  lock: string | null;
  /** Reserved for a sync deployment (the revision a gateway serves). */
  revision: string | null;
};

export type BundleVerifyMode = "report" | "enforce" | "off";

type Entry = { path: string; sha256: string; mode: string };

const sha256Hex = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

/** Hash of a bundle's file list: `slaude-bundle/1`, the stage and the mode, then one line per file in path order. */
export function bundleTreeHash(stage: string, mode: string, entries: readonly Entry[]): string {
  const lines = [...entries]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((e) => `${e.sha256} ${e.mode} ${e.path}\n`)
    .join("");
  return "sha256:" + sha256Hex(`slaude-bundle/1\n${stage}\n${mode}\n${lines}`);
}

function verifyMode(env: Record<string, string | undefined>): BundleVerifyMode {
  const raw = (env.SLAUDE_BUNDLE_VERIFY ?? "").trim().toLowerCase();
  if (raw === "") return "report";
  if (raw === "report" || raw === "enforce" || raw === "off") return raw;
  throw new Error(`SLAUDE_BUNDLE_VERIFY must be report, enforce or off (got '${raw}')`);
}

type Manifest = {
  stage: string;
  mode: string;
  hash: string;
  source: string | null;
  commit: string | null;
  files: Entry[];
};

function readManifest(file: string): Manifest | null {
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    const files = j?.files;
    if (typeof j?.hash !== "string" || typeof j?.stage !== "string" || typeof j?.mode !== "string") return null;
    if (!Array.isArray(files)) return null;
    for (const f of files) {
      if (typeof f?.path !== "string" || typeof f?.sha256 !== "string" || typeof f?.mode !== "string") return null;
    }
    return {
      stage: j.stage,
      mode: j.mode,
      hash: j.hash,
      source: typeof j.source === "string" ? j.source : null,
      commit: typeof j.commit === "string" ? j.commit : null,
      files,
    };
  } catch {
    return null;
  }
}

/** Recompute the listed files once. Returns the first problem, or null when all match. */
function verifyBundle(home: string, mf: Manifest): string | null {
  const actual: Entry[] = [];
  for (const f of mf.files) {
    const rel = normalize(f.path);
    if (isAbsolute(rel) || rel.startsWith("..")) return `${f.path}: path leaves the home`;
    const full = join(home, rel);
    let bytes: Uint8Array;
    let exec: boolean;
    try {
      bytes = readFileSync(full);
      exec = (statSync(full).mode & 0o111) !== 0;
    } catch {
      return `${f.path}: missing`;
    }
    const entry = { path: f.path, sha256: sha256Hex(bytes), mode: exec ? "x" : "-" };
    if (entry.sha256 !== f.sha256) return `${f.path}: content differs from the bundle`;
    if (entry.mode !== f.mode) return `${f.path}: mode differs from the bundle`;
    actual.push(entry);
  }
  if (bundleTreeHash(mf.stage, mf.mode, actual) !== mf.hash) return "the file list does not match the recorded hash";
  return null;
}

export type ReadOpts = { home?: string; env?: Record<string, string | undefined> };

/**
 * Read the build info for `home`. With SLAUDE_BUNDLE_VERIFY=enforce a bundle
 * whose files no longer match throws, so the process refuses to boot.
 */
export function readBuildInfo(opts: ReadOpts = {}): BuildInfo {
  const home = opts.home ?? SLAUDE_HOME;
  const env = opts.env ?? process.env;
  const mode = verifyMode(env);
  const info: BuildInfo = {
    version: pkg.version,
    image: (env.SLAUDE_RUNTIME_IMAGE ?? "").trim() || null,
    stage: null,
    bundle: null,
    bundle_verified: null,
    source: null,
    commit: null,
    lock: null,
    revision: null,
  };
  const lockFile = join(home, "slaude.lock");
  if (existsSync(lockFile)) {
    try {
      info.lock = "sha256:" + sha256Hex(readFileSync(lockFile));
    } catch {
      /* unreadable lock reports as absent */
    }
  }
  const manifestFile = join(home, ".bundle.json");
  if (!existsSync(manifestFile)) return info;
  const mf = readManifest(manifestFile);
  if (!mf) {
    if (mode === "enforce") throw new Error(`${manifestFile} is not a readable bundle manifest (SLAUDE_BUNDLE_VERIFY=enforce)`);
    return info;
  }
  info.stage = mf.stage;
  info.bundle = mf.hash;
  info.source = mf.source;
  info.commit = mf.commit;
  if (mode === "off") return info;
  const problem = verifyBundle(home, mf);
  info.bundle_verified = problem === null;
  if (problem !== null && mode === "enforce") {
    throw new Error(`bundle does not match ${manifestFile}: ${problem} (SLAUDE_BUNDLE_VERIFY=enforce)`);
  }
  return info;
}

let cached: BuildInfo | null = null;

/** Test seam: forget the cached report. */
export function __resetBuildInfoForTests(): void {
  cached = null;
}

/** The report taken at boot, or a fresh read when boot has not run (tests, tools). */
export function getBuildInfo(): BuildInfo {
  return (cached ??= readBuildInfo());
}

const short = (h: string | null) => (h ? h.replace(/^sha256:/, "").slice(0, 12) : "none");

/**
 * Take the report once at boot, export `slaude_build_info`, and warn when a
 * managed tenant (personas in the database) carries a bundle: the bundle's
 * personas are not read there.
 */
export function initBuildInfo(
  opts: ReadOpts & { managed?: boolean; warn?: (msg: string) => void } = {},
): BuildInfo {
  const info = readBuildInfo(opts);
  cached = info;
  m.buildInfo.set(1, { version: info.version, bundle: short(info.bundle), lock: short(info.lock) });
  if (opts.managed && info.bundle) {
    (opts.warn ?? console.warn)(
      "[build] $SLAUDE_HOME/.bundle.json is present but this tenant's personas are managed in the database; the bundle's personas are not read",
    );
  }
  return info;
}
