/**
 * KB refresh: bring each declared knowledge base to the latest commit of its
 * ref, and re-import it into the brain only when something changed.
 *
 * Installed KBs are content-only copies (`install-deps` copies a path of a
 * shallow clone and drops .git), so there is no checkout to fetch into. The
 * check is cheap instead: `git ls-remote` for the ref, compared with the
 * commit recorded at the last refresh (or the lock's commit before the first
 * one). Only a changed ref is cloned, into a temp dir beside the KB, copied
 * into place, and imported. A failure at any step leaves the old copy where it
 * was.
 *
 * One refresh runs at a time per process (the import pins GBRAIN_SOURCE).
 * Callers: the nightly cycle, `/kb refresh`, and the gateway at boot for a KB
 * that is declared but missing on disk.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { anyLockfileSchema, manifestSchema, resolveGitUrl } from "../config/manifest-schema";
import { paths } from "../config/home";
import { copyDirContents, siblingTmpdir } from "../install/apply";
import { gitClone, resolveRef, shortSha } from "../install/git";
import { knowledgeFollows } from "../install/resolve";
import { m } from "../metrics";
import { redactSecrets } from "../redact";
import { syncKbWiki } from "./brain-sync";
import { brainClosing } from "./brain-work";
import { clearKbCache, loadKbs } from "./loader";

export type KbOutcome = "imported" | "unchanged" | "cloned" | "failed";

export interface KbRefreshResult {
  label: string;
  /** Commit before this run (full sha), or null when the KB was not on disk or no commit was recorded. */
  from: string | null;
  /** Commit after this run (full sha). On a failure, the commit still in place. */
  to: string | null;
  outcome: KbOutcome;
  error?: string;
}

export interface KbDeclaration {
  label: string;
  url: string;
  ref: string;
  /** Path inside the repository, as install-deps resolves it. */
  path: string;
}

export interface KbStateEntry {
  /** Epoch ms of the last refresh attempt. */
  at: number;
  /** Commit last imported into the brain (full sha). */
  commit: string | null;
  outcome: KbOutcome;
  error?: string;
}

export interface RefreshOptions {
  home?: string;
  /** Only these labels (all declared KBs when omitted). */
  labels?: string[];
  /** Only a KB that is not on disk (boot): everything else is left alone. */
  onlyMissing?: boolean;
  /** Re-import even when the commit did not change. */
  force?: boolean;
  /** Test seams. */
  /** KBs on disk (default: loadKbs). Those no manifest entry declares are imported without a fetch. */
  listOnDisk?: () => { label: string; path: string }[];
  importKb?: (kb: { label: string; path: string }) => Promise<void>;
  resolveRemote?: (url: string, ref: string) => string;
  clone?: (url: string, ref: string, dir: string) => string;
  log?: (line: string) => void;
  now?: () => number;
}

export type RefreshReport = { status: "ran"; results: KbRefreshResult[] } | { status: "already-running" };

let running = false;

export function kbRefreshRunning(): boolean {
  return running;
}

/** The git-backed KBs `slaude.json` declares, resolved the way install-deps resolves them. */
export function declaredKbs(home: string = paths.home): KbDeclaration[] {
  const file = join(home, "slaude.json");
  if (!existsSync(file)) return [];
  try {
    const manifest = manifestSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    return manifest.knowledge
      .filter((e) => !!e.git)
      .map((e) => ({ label: e.label, url: resolveGitUrl(e.git!), ref: knowledgeFollows(e), path: e.path ?? e.label }));
  } catch {
    return [];
  }
}

function stateFile(home: string): string {
  return join(home, "kb-refresh.json");
}

/** Last refresh per KB label. Missing or unreadable file reads as empty. */
export function readKbState(home: string = paths.home): Record<string, KbStateEntry> {
  try {
    const raw = JSON.parse(readFileSync(stateFile(home), "utf8")) as unknown;
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, KbStateEntry>) : {};
  } catch {
    return {};
  }
}

function writeKbState(home: string, state: Record<string, KbStateEntry>): void {
  mkdirSync(home, { recursive: true });
  const tmp = stateFile(home) + ".tmp";
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
  renameSync(tmp, stateFile(home));
}

/** Commit the lock recorded for a label at install time, if any. */
function lockedCommit(home: string, label: string): string | null {
  try {
    const lock = anyLockfileSchema.parse(JSON.parse(readFileSync(join(home, "slaude.lock"), "utf8")));
    return lock.knowledge[label]?.sha ?? null;
  } catch {
    return null;
  }
}

/** One line, no credentials in URLs, no secret shapes, bounded. */
export function safeGitError(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  const noCreds = raw.replace(/(:\/\/)[^@\s/]+@/g, "$1***@");
  return redactSecrets(noCreds).replace(/\s+/g, " ").trim().slice(0, 300);
}

function sha7(sha: string | null): string {
  return sha ? shortSha(sha) : "none";
}

/** Replace `target` with `src`'s content; the old copy comes back if the swap fails. */
function swapIn(knowledgeDir: string, src: string, target: string): void {
  const staged = mkdtempSync(join(siblingTmpdir(knowledgeDir), "slaude-kb-new-"));
  const old = join(siblingTmpdir(knowledgeDir), `slaude-kb-old-${process.pid}-${Date.now()}`);
  try {
    copyDirContents(src, staged);
    const hadOld = existsSync(target);
    if (hadOld) renameSync(target, old);
    try {
      renameSync(staged, target);
    } catch (e) {
      if (hadOld) renameSync(old, target);
      throw e;
    }
    rmSync(old, { recursive: true, force: true });
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}

export async function refreshKbs(opts: RefreshOptions = {}): Promise<RefreshReport> {
  if (running) return { status: "already-running" };
  running = true;
  try {
    return { status: "ran", results: await run(opts) };
  } finally {
    running = false;
  }
}

async function run(opts: RefreshOptions): Promise<KbRefreshResult[]> {
  const home = opts.home ?? paths.home;
  const log = opts.log ?? ((l: string) => console.log(l));
  const now = opts.now ?? Date.now;
  const importKb = opts.importKb ?? syncKbWiki;
  const remoteOf = opts.resolveRemote ?? resolveRef;
  const cloneOf = opts.clone ?? gitClone;
  const knowledgeDir = join(home, "knowledge");
  const wanted = opts.labels ? new Set(opts.labels) : null;
  const results: KbRefreshResult[] = [];
  clearKbCache();
  const declared = declaredKbs(home);

  for (const kb of declared) {
    if (wanted && !wanted.has(kb.label)) continue;
    const target = join(knowledgeDir, kb.label);
    const onDisk = existsSync(target);
    if (opts.onlyMissing && onDisk) continue;
    // A close is waiting on this run: stop between KBs, not mid-import.
    if (brainClosing()) break;

    const state = readKbState(home);
    const prior = state[kb.label];
    const from = onDisk ? (prior?.commit ?? lockedCommit(home, kb.label)) : null;
    let to: string | null = from;
    let outcome: KbOutcome;
    let error: string | undefined;
    try {
      // A KB this module never recorded has not been imported by it: import once.
      const neverRecorded = !prior;
      let changed = !onDisk;
      let cloneSha: string | null = null;
      if (onDisk) {
        const remote = remoteOf(kb.url, kb.ref);
        changed = from === null || remote !== from;
        if (changed) to = remote;
      }
      if (changed) {
        const dir = mkdtempSync(join(siblingTmpdir(knowledgeDir), "slaude-kb-clone-"));
        try {
          cloneSha = cloneOf(kb.url, kb.ref, dir);
          const src = join(dir, kb.path);
          if (!existsSync(src)) throw new Error(`path "${kb.path}" not found in repository`);
          swapIn(knowledgeDir, src, target);
          to = cloneSha;
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
        clearKbCache();
      }
      if (changed || neverRecorded || opts.force) {
        await importKb({ label: kb.label, path: target });
        outcome = onDisk ? "imported" : "cloned";
      } else {
        outcome = "unchanged";
      }
      state[kb.label] = { at: now(), commit: to, outcome };
    } catch (e) {
      outcome = "failed";
      error = safeGitError(e);
      // The commit still recorded (or the old copy's) stays: the next run tries again.
      state[kb.label] = { at: now(), commit: prior?.commit ?? from, outcome, error };
    }
    try {
      writeKbState(home, state);
    } catch {
      // The state file is a status aid: a write failure must not fail the refresh.
    }
    const result: KbRefreshResult = { label: kb.label, from, to, outcome, ...(error ? { error } : {}) };
    results.push(result);
    m.kbRefreshTotal.inc({ kb: kb.label, outcome });
    log(`[kb] kb=${kb.label} from=${sha7(from)} to=${sha7(to)} outcome=${outcome}${error ? ` error=${JSON.stringify(error)}` : ""}`);
  }

  // A KB the manifest does not declare as git-backed (local, hand-placed, or
  // written by /ingest) has nothing to fetch: import it as the old nightly did.
  if (!opts.onlyMissing) {
    const names = new Set(declared.map((d) => d.label));
    for (const kb of (opts.listOnDisk ?? loadKbs)()) {
      if (names.has(kb.label) || (wanted && !wanted.has(kb.label))) continue;
      if (brainClosing()) break;
      let error: string | undefined;
      try {
        await importKb({ label: kb.label, path: kb.path });
      } catch (e) {
        error = safeGitError(e);
      }
      const outcome: KbOutcome = error ? "failed" : "imported";
      try {
        const state = readKbState(home);
        state[kb.label] = { at: now(), commit: null, outcome, ...(error ? { error } : {}) };
        writeKbState(home, state);
      } catch {
        // status aid only
      }
      results.push({ label: kb.label, from: null, to: null, outcome, ...(error ? { error } : {}) });
      m.kbRefreshTotal.inc({ kb: kb.label, outcome });
      log(`[kb] kb=${kb.label} from=none to=none outcome=${outcome}${error ? ` error=${JSON.stringify(error)}` : ""}`);
    }
  }
  return results;
}
