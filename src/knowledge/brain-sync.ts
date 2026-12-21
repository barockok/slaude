import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { brainAdminCall, embeddingActive } from "./brain";
import { brainClosing } from "./brain-work";
import { loadKbs } from "./loader";
import { kbSourceId } from "./scope";
import { GIT_LOCAL_ARGS, localGitEnv } from "../config/safe-git";

export interface KbSyncResult {
  label: string;
  ok: boolean;
  error?: string;
}

/**
 * gbrain's sync requires a git repo (commit-based checkpoints), but installed
 * KBs often ship content-only (image bake / `slaude install` copy drops .git).
 * Self-init a local checkpoint repo — never pushed anywhere, purely so sync
 * can diff between runs. Re-runs commit any drift since the last sync.
 */
export function ensureGitRepo(repo: string): void {
  // The KB sits on the shared, node-writable volume and this runs in the
  // gateway: no hook, fsmonitor or sshCommand from the repository runs, and
  // git gets a minimal environment (src/config/safe-git.ts).
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...GIT_LOCAL_ARGS, "-c", "user.email=slaude@local", "-c", "user.name=slaude", ...args], {
      stdio: "pipe",
      env: localGitEnv(),
    });
  if (!existsSync(join(repo, ".git"))) git("init", "-q");
  try {
    git("add", "-A");
    git("commit", "-q", "-m", "slaude brain sync checkpoint");
  } catch {
    // clean tree (nothing to commit) or transient index issue — sync proceeds
    // off the existing HEAD either way
  }
}

/**
 * Import one KB's wiki/ into its kb-<label> brain source. The target is pinned
 * through GBRAIN_SOURCE for the duration of the call, so callers must run these
 * one at a time (never in parallel).
 */
export async function syncKbWiki(kb: { label: string; path: string }): Promise<void> {
  const wikiDir = join(kb.path, "wiki");
  const repo = existsSync(wikiDir) ? wikiDir : kb.path;
  const sourceId = kbSourceId(kb.label);
  const prev = process.env.GBRAIN_SOURCE;
  process.env.GBRAIN_SOURCE = sourceId;
  try {
    ensureGitRepo(repo);
    await brainAdminCall("sync_brain", { repo, no_pull: true, no_embed: !embeddingActive() }, sourceId);
  } finally {
    if (prev === undefined) delete process.env.GBRAIN_SOURCE;
    else process.env.GBRAIN_SOURCE = prev;
  }
}

/**
 * Import each installed KB's wiki/ into its kb-<label> brain source, with no
 * fetch. Sequential: the import pins GBRAIN_SOURCE per call.
 */
export async function syncKbWikis(): Promise<KbSyncResult[]> {
  const out: KbSyncResult[] = [];
  for (const kb of loadKbs()) {
    // A close is waiting on this run: stop between KBs, not mid-import.
    if (brainClosing()) break;
    try {
      await syncKbWiki(kb);
      out.push({ label: kb.label, ok: true });
    } catch (e) {
      out.push({ label: kb.label, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}
