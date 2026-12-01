/**
 * Canonical bytes and hashes for an agents repository.
 *
 * Everything that is compared across machines or across time (a bundle hash, a
 * source hash, a stage lock) goes through here, so the same tree gives the same
 * hash whatever the checkout's mtimes, file order or locale. A file's identity is
 * its bytes and whether it is executable; nothing else.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** JSON with keys sorted at every level, two-space indent and a trailing newline. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value), null, 2) + "\n";
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort(byteOrder)) out[key] = sortKeys((value as Record<string, unknown>)[key]);
    return out;
  }
  return value;
}

export function sha256Hex(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** UTF-8 byte order, which does not depend on the locale (and differs from UTF-16 order above U+FFFF). */
function byteOrder(a: string, b: string): number {
  return Buffer.from(a).compare(Buffer.from(b));
}

export interface TreeEntry {
  /** POSIX path relative to the listed root. */
  path: string;
  sha256: string;
  /** `x` when any execute bit is set, `-` otherwise. */
  mode: "x" | "-";
}

/**
 * The regular files under `root`, sorted by path in byte order. A name that starts
 * with `.` is skipped (a file or a whole directory), except a file whose root-relative
 * path is in `opts.dotFiles` (a bundle carries `.mcp.json` and nothing else with a dot).
 * A symlink anywhere is an error: what a checkout links to is not part of the tree.
 * A missing root is an empty list.
 */
export function listFiles(root: string, opts: { dotFiles?: readonly string[] } = {}): TreeEntry[] {
  const dotFiles = new Set(opts.dotFiles ?? []);
  const out: TreeEntry[] = [];
  const walk = (rel: string): void => {
    for (const entry of readdirSync(join(root, rel))) {
      const path = rel ? `${rel}/${entry}` : entry;
      if (entry.startsWith(".") && !dotFiles.has(path)) continue;
      const abs = join(root, path);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) throw new Error(`${path}: symlinks are not allowed in an agents repository`);
      if (st.isDirectory()) walk(path);
      else if (st.isFile()) out.push({ path, sha256: sha256Hex(readFileSync(abs)), mode: (st.mode & 0o111) !== 0 ? "x" : "-" });
    }
  };
  if (existsSync(root)) walk("");
  return out.sort((a, b) => byteOrder(a.path, b.path));
}

/** `sha256:` plus the SHA-256 of `prefix`, a newline, then one `<sha256> <mode> <path>` line per entry in path order. */
export function treeHash(prefix: string, entries: readonly TreeEntry[]): string {
  const lines = [...entries]
    .sort((a, b) => byteOrder(a.path, b.path))
    .map((e) => `${e.sha256} ${e.mode} ${e.path}\n`)
    .join("");
  return `sha256:${sha256Hex(`${prefix}\n${lines}`)}`;
}
