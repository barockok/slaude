// $SLAUDE_HOME/.slaude-installed.json: what the last install put on disk, per
// plugin and skill, as the commit it came from and a hash of the directory
// as it was written. A later check can tell an edited directory from a pinned one.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, sha256Hex, treeHash, type TreeEntry } from "../gitops/canonical";

export interface ReceiptEntry {
  sha: string;
  treeHash: string;
  path: string;
}
export interface Receipt {
  version: 1;
  plugins: Record<string, ReceiptEntry>;
  skills: Record<string, ReceiptEntry>;
}

export const RECEIPT_FILE = ".slaude-installed.json";

function walk(root: string, rel: string, out: TreeEntry[]): void {
  for (const name of readdirSync(join(root, rel))) {
    if (name === ".git" && rel === "") continue;
    const r = rel ? `${rel}/${name}` : name;
    const full = join(root, r);
    const st = lstatSync(full);
    if (st.isDirectory()) walk(root, r, out);
    else if (st.isSymbolicLink()) out.push({ path: r, sha256: sha256Hex(`symlink:${readlinkSync(full)}`), mode: "-" });
    else out.push({ path: r, sha256: sha256Hex(readFileSync(full)), mode: st.mode & 0o111 ? "x" : "-" });
  }
}

/**
 * The tree hash of an installed directory (prefix `slaude-installed/1`). This
 * keeps its own walker: `listFiles` skips dot files and refuses symlinks, but a
 * plugin's `.mcp.json` is a dot file and an installed tree may link. A symlink
 * is hashed by its target. The top-level `.git` is skipped.
 */
export function installedTreeHash(dir: string): string {
  const entries: TreeEntry[] = [];
  walk(dir, "", entries);
  return treeHash("slaude-installed/1", entries);
}

export function readReceipt(home: string): Receipt {
  const empty: Receipt = { version: 1, plugins: {}, skills: {} };
  const p = join(home, RECEIPT_FILE);
  if (!existsSync(p)) return empty;
  try {
    const r = JSON.parse(readFileSync(p, "utf8"));
    if (r?.version === 1) return { version: 1, plugins: r.plugins ?? {}, skills: r.skills ?? {} };
  } catch {
    /* unreadable: start over */
  }
  return empty;
}

/** Merge this run's entries over the receipt already there and write it atomically. */
export function writeReceipt(
  home: string,
  update: { plugins: Record<string, ReceiptEntry>; skills: Record<string, ReceiptEntry> },
): void {
  const prior = readReceipt(home);
  const next: Receipt = {
    version: 1,
    plugins: { ...prior.plugins, ...update.plugins },
    skills: { ...prior.skills, ...update.skills },
  };
  mkdirSync(home, { recursive: true });
  const p = join(home, RECEIPT_FILE);
  writeFileSync(p + ".tmp", canonicalJson(next), "utf8");
  renameSync(p + ".tmp", p);
}
