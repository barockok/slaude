/**
 * Mono boot: the bundle's guardrails folder becomes the stored `file` set.
 *
 * Runs only when `$SLAUDE_HOME/.bundle.json` and a `guardrails/` folder both
 * exist. The bundle is the whole set: a `file` guardrail it lacks (a removed
 * folder, or one imported by hand) is pruned; `git` and console guardrails are
 * never touched. `SLAUDE_BUNDLE_GUARDRAILS=off` skips the import. A failure
 * throws and stops the boot (fail closed): the import validates every folder
 * first and applies in one transaction, so nothing is left half applied.
 * An unchanged set writes nothing, so the manifest version does not move.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { env } from "../config/env";
import { paths } from "../config/home";
import { readBundleManifest } from "../gitops/bundle-manifest";
import { importGuardrails, type ImportReport } from "./import";

export interface BootImportOpts {
  home?: string;
  log?: (line: string) => void;
  /** TEST SEAM. */
  importer?: typeof importGuardrails;
}

/** The report, or null when the import did not apply (no bundle, no folder, or switched off). */
export async function bootImportGuardrails(opts: BootImportOpts = {}): Promise<ImportReport | null> {
  const home = opts.home ?? paths.home;
  const log = opts.log ?? ((l: string) => console.log(l));
  const manifest = readBundleManifest(home);
  const dir = join(home, "guardrails");
  if (!manifest || !existsSync(dir)) return null;
  if (!env.bundleGuardrails()) {
    log("[guardrails] SLAUDE_BUNDLE_GUARDRAILS=off: not importing the bundle's guardrails");
    return null;
  }
  const by = `bundle:${manifest.hash.slice("sha256:".length, "sha256:".length + 12)}`;
  const started = performance.now();
  try {
    const r = await (opts.importer ?? importGuardrails)(dir, { by, prune: true });
    log(
      `[guardrails] imported ${dir} as ${by}: ${r.created.length} created, ${r.updated.length} updated, ${r.unchanged.length} unchanged, ${r.removed.length} removed (version ${r.version}) in ${Math.round(performance.now() - started)} ms`,
    );
    return r;
  } catch (e) {
    throw new Error(`refusing to boot: the bundle's guardrails in ${dir} could not be imported: ${e instanceof Error ? e.message : String(e)}`);
  }
}
