/**
 * `.bundle.json`: what a bundle is, written beside its files by `slaude bundle`
 * and read by the runtime's build info and by `slaude status`. Canonical JSON with
 * no timestamp, so the same inputs give the same bytes. Schema and file access only.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { canonicalJson } from "./canonical";

export const BUNDLE_FILE = ".bundle.json";

const hash = z.string().regex(/^sha256:[0-9a-f]{64}$/);

export const BundleManifestSchema = z
  .object({
    version: z.literal(1),
    stage: z.string().min(1),
    mode: z.enum(["disk", "sync"]),
    /** What runs: the bundle's files. */
    hash,
    /** What was reviewed: the source tree, the same for every stage. */
    source: hash,
    commit: z.string().regex(/^[0-9a-f]{40}$/).nullable(),
    slaude: z.string().min(1),
    machine: z.string().min(1).nullable(),
    defaultPersona: z.string().min(1).nullable(),
    /** The hash of machines/<machine>/slaude.lock, or null. */
    lock: hash.nullable(),
    personas: z.array(z.string()),
    guardrails: z.array(z.string()),
    files: z.array(z.object({ path: z.string().min(1), sha256: z.string().regex(/^[0-9a-f]{64}$/), mode: z.enum(["x", "-"]) }).strict()),
  })
  .strict();

export type BundleManifest = z.infer<typeof BundleManifestSchema>;

export function bundleManifestPath(dir: string): string {
  return join(dir, BUNDLE_FILE);
}

/** The manifest in `dir`, or null when there is none. Throws, naming the file, when it cannot be read. */
export function readBundleManifest(dir: string): BundleManifest | null {
  const file = bundleManifestPath(dir);
  if (!existsSync(file)) return null;
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(`${BUNDLE_FILE} is not valid JSON (${file})`);
  }
  const r = BundleManifestSchema.safeParse(doc);
  if (!r.success) throw new Error(r.error.issues.map((i) => `${BUNDLE_FILE}: ${i.path.join(".") || "(top level)"}: ${i.message}`).join("; "));
  return r.data;
}

export function writeBundleManifest(dir: string, manifest: BundleManifest): void {
  const r = BundleManifestSchema.safeParse(manifest);
  if (!r.success) throw new Error(r.error.issues.map((i) => `${BUNDLE_FILE}: ${i.path.join(".") || "(top level)"}: ${i.message}`).join("; "));
  writeFileSync(bundleManifestPath(dir), canonicalJson(r.data));
}
