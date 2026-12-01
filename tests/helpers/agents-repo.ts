/**
 * Helpers for tests of an agents repository (`src/gitops/`).
 *
 * The committed fixtures under tests/fixtures/ are valid; a test that needs a
 * broken one copies a fixture to a temp directory and mutates the copy, so a
 * broken variant is never committed.
 */
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FIXTURES = join(import.meta.dir, "..", "fixtures");
const LAUNCHER = join(import.meta.dir, "..", "..", "bin", "slaude.ts");
const copies: string[] = [];

/** A temp copy of tests/fixtures/<name> that a test may change. Removed by `cleanupFixtureCopies`. */
export function copyFixture(name: "agents-repo" | "agents-repo-sync"): string {
  const dir = mkdtempSync(join(tmpdir(), "slaude-agents-repo-"));
  copies.push(dir);
  cpSync(join(FIXTURES, name), dir, { recursive: true });
  return dir;
}

export function cleanupFixtureCopies(): void {
  for (const dir of copies.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Spawns `bun bin/slaude.ts <args>` with only PATH and HOME from this process, plus `env`. */
export async function runSlaude(args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}): Promise<RunResult> {
  const proc = Bun.spawn(["bun", LAUNCHER, ...args], {
    cwd: opts.cwd,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...opts.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr };
}
