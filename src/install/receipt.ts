// $SLAUDE_HOME/.slaude-installed.json: what the last install put on disk, per
// plugin and skill, as the commit it came from and a hash of the directory
// as it was written. A later check can tell an edited directory from a pinned one.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "./resolve";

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

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function walk(root: string, rel: string, out: string[]): void {
  for (const name of readdirSync(join(root, rel))) {
    if (name === ".git" && rel === "") continue;
    const r = rel ? `${rel}/${name}` : name;
    if (lstatSync(join(root, r)).isDirectory()) walk(root, r, out);
    else out.push(r);
  }
}

/**
 * `sha256:` plus the hash of one line per file, `<sha256> <mode> <path>`, sorted
 * by path. Mode is `x` (executable), `-` (plain) or `l` (a symlink, hashed by
 * its target). Dot files count, except the top-level `.git`.
 */
export function installedTreeHash(dir: string): string {
  const files: string[] = [];
  walk(dir, "", files);
  files.sort();
  const lines = files.map((f) => {
    const full = join(dir, f);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) return `${sha256(readlinkSync(full))} l ${f}\n`;
    return `${sha256(readFileSync(full))} ${st.mode & 0o111 ? "x" : "-"} ${f}\n`;
  });
  return "sha256:" + sha256("slaude-installed/1\n" + lines.join(""));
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
