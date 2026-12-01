// Git for the installer. Every call is argv-based (execFileSync): a manifest
// value is data, never shell text. A value that git could read as an option
// is refused before it reaches git.
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";

export function isSha(ref: string): boolean {
  return /^[0-9a-f]{40}$/.test(ref);
}

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

function run(args: string[], cwd?: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** A url or ref that starts with "-" would be parsed as an option. */
function assertPlainArg(what: string, value: string): void {
  if (!value || value.startsWith("-") || /[\0\n\r]/.test(value)) {
    throw new Error(`refusing ${what} "${value.replace(/[\0\n\r]/g, "?")}": not a plain value`);
  }
}

export function headSha(dir: string): string {
  return run(["rev-parse", "HEAD"], dir).trim();
}

/** Clone `ref` (a branch, a tag or a full SHA) into `dir`; returns the commit now checked out. */
export function gitClone(url: string, ref: string, dir: string): string {
  assertPlainArg("git url", url);
  assertPlainArg("git ref", ref);
  mkdirSync(dir, { recursive: true });
  if (isSha(ref)) {
    run(["clone", "--filter=tree:0", "--no-checkout", "--", url, dir]);
    run(["checkout", ref], dir);
  } else {
    run(["clone", "--depth", "1", "--branch", ref, "--", url, dir]);
  }
  return headSha(dir);
}

/** The commit a ref points at now, without cloning. A full SHA is returned as it is. */
export function resolveRef(url: string, ref: string): string {
  assertPlainArg("git url", url);
  assertPlainArg("git ref", ref);
  if (isSha(ref)) return ref;
  const out = run(["ls-remote", "--", url, `refs/heads/${ref}`, `refs/tags/${ref}`, `refs/tags/${ref}^{}`]);
  const found = new Map<string, string>();
  for (const line of out.split("\n")) {
    const [sha, name] = line.split("\t");
    if (sha && name) found.set(name, sha);
  }
  // A peeled tag is the commit; a branch wins over a lightweight tag of the same name.
  const sha = found.get(`refs/tags/${ref}^{}`) ?? found.get(`refs/heads/${ref}`) ?? found.get(`refs/tags/${ref}`);
  if (!sha) throw new Error(`ref "${ref}" not found in ${url}`);
  return sha;
}
