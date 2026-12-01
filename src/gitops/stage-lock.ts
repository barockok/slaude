/**
 * `stages/<stage>.lock`: what one stage runs, recorded in git as digests (a bundle
 * hash, a source hash, a runtime, box image digests), never a tag. Written only by
 * a slaude command (`bundle --record`, `promote`). Schema and file access only.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { canonicalJson } from "./canonical";
import { STAGE_NAME_RE } from "./layout";

const hash = z.string().regex(/^sha256:[0-9a-f]{64}$/);

export const StageLockSchema = z
  .object({
    version: z.literal(1),
    stage: z.string().regex(STAGE_NAME_RE),
    mode: z.enum(["disk", "sync"]),
    commit: z.string().regex(/^[0-9a-f]{40}$/),
    source: hash,
    bundle: hash,
    lock: hash.nullable(),
    runtime: z.object({ version: z.string().min(1), image: z.string().min(1).nullable() }).strict(),
    /** Box name to `repository@sha256:...`. */
    boxes: z.record(z.string(), z.string().min(1)).default({}),
    promotedFrom: z.object({ stage: z.string().regex(STAGE_NAME_RE), bundle: hash }).strict().nullable(),
  })
  .strict();

export type StageLock = z.infer<typeof StageLockSchema>;

export function stageLockPath(repo: string, stage: string): string {
  if (!STAGE_NAME_RE.test(stage)) throw new Error(`stage name '${stage}' is not valid`);
  return join(repo, "stages", `${stage}.lock`);
}

/** The lock of `stage`, or null when there is none. Throws, naming the file, when it cannot be read. */
export function readStageLock(repo: string, stage: string): StageLock | null {
  const file = stageLockPath(repo, stage);
  const name = `stages/${stage}.lock`;
  if (!existsSync(file)) return null;
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(`${name} is not valid JSON`);
  }
  const r = StageLockSchema.safeParse(doc);
  if (!r.success) throw new Error(r.error.issues.map((i) => `${name}: ${i.path.join(".") || "(top level)"}: ${i.message}`).join("; "));
  return r.data;
}

export function writeStageLock(repo: string, lock: StageLock): void {
  const name = `stages/${lock.stage}.lock`;
  const r = StageLockSchema.safeParse(lock);
  if (!r.success) throw new Error(r.error.issues.map((i) => `${name}: ${i.path.join(".") || "(top level)"}: ${i.message}`).join("; "));
  const file = stageLockPath(repo, lock.stage);
  mkdirSync(join(repo, "stages"), { recursive: true });
  writeFileSync(file, canonicalJson(r.data));
}
