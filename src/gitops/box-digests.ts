/**
 * Box image digests in the stage lock (item 16, second half). `compileStageBoxes`
 * resolves every box of a stage with `boxes: true` to `<repository>@sha256:...`
 * the way `slaude personas render` does (`compileBoxes`, stage patches applied);
 * the comparison helpers check a lock's digests against another stage's lock or
 * against the output of `slaude box digests --in-use` on a gateway host.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOX_IMAGE_REF_RE, isStandInImage } from "../box/definition";
import { BOX_REGISTRY_ENV, type ImageResolver, compileBoxes } from "../cli/box";
import { materializeBoxes, resolveBoxes } from "./box-patch";
import type { Layout } from "./layout";

/** Exit 2: the digest file is not what `slaude box digests --in-use` prints. */
export class BoxDigestsFormatError extends Error {}

/** Exit 1: a box resolved to a stand-in digest, so there is no real image to record or promote. */
export class StandInDigestError extends Error {}

export interface CompileStageBoxesOpts {
  resolver?: ImageResolver;
  registry?: string;
  /** `check` looks images up and builds without pushing; `push` pushes what the registry lacks. */
  mode?: "push" | "check";
}

/** Box name to `repository@sha256:...` for one stage. A stage without `boxes: true` has none. */
export async function compileStageBoxes(repo: string, layout: Layout, stageName: string, opts: CompileStageBoxesOpts = {}): Promise<Record<string, string>> {
  const stage = layout.stages.find((s) => s.name === stageName);
  if (!stage?.boxes) return {};
  const boxes = resolveBoxes(repo, layout.stages.map((s) => s.name), stageName);
  if (boxes.length === 0) return {};
  const tmp = mkdtempSync(join(tmpdir(), "slaude-boxes-"));
  try {
    materializeBoxes(repo, boxes, join(tmp, "boxes"));
    const compiled = await compileBoxes(join(tmp, "boxes"), {
      mode: opts.mode ?? "check",
      registry: opts.registry ?? process.env[BOX_REGISTRY_ENV],
      ...(opts.resolver ? { resolver: opts.resolver } : {}),
    });
    const out: Record<string, string> = {};
    for (const b of compiled.boxes) out[b.name] = b.image;
    return assertRealDigests(out);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** A stand-in digest (a build that was not pushed) names no image, so it is never recorded or promoted. */
export function assertRealDigests(boxes: Record<string, string>): Record<string, string> {
  for (const [name, image] of Object.entries(boxes)) {
    if (isStandInImage(image)) {
      throw new StandInDigestError(`box '${name}': the image digest is a stand-in for an image that was never pushed; push the image to the registry first (slaude personas render without --no-push), then run this again`);
    }
  }
  return boxes;
}

/** The refusal lines when `to`'s compiled digests are not the digests `from` ran (equal, same names). Empty when they match. */
export function boxPromoteProblems(from: string, to: string, locked: Record<string, string>, compiled: Record<string, string>): string[] {
  const out: string[] = [];
  for (const name of Object.keys(locked).sort()) {
    if (!(name in compiled)) out.push(`box '${name}' is in stages/${from}.lock but stage '${to}' compiles no such box`);
    else if (compiled[name] !== locked[name]) out.push(`box '${name}': stage '${to}' compiles to ${compiled[name]}, stages/${from}.lock has ${locked[name]}`);
  }
  for (const name of Object.keys(compiled).sort()) if (!(name in locked)) out.push(`box '${name}' compiles for stage '${to}' but stages/${from}.lock has no digest for it`);
  return out;
}

/** Parses the output of `slaude box digests --in-use`: one `<repository>@sha256:<digest>` per line, blank lines ignored. Messages name the line, never its text. */
export function parseBoxDigestsFile(text: string, label: string): string[] {
  const out = new Set<string>();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    if (!BOX_IMAGE_REF_RE.test(line)) throw new BoxDigestsFormatError(`${label}: line ${i + 1} is not <repository>@sha256:<64 hex digits>`);
    if (isStandInImage(line)) throw new BoxDigestsFormatError(`${label}: line ${i + 1} is a stand-in digest, not a pushed image`);
    out.add(line);
  }
  return [...out].sort();
}

export interface BoxDigestComparison {
  /** Locked digests the gateway does not hold: drift. */
  missing: { box: string; image: string }[];
  /** Digests the gateway holds that the lock lacks. Reported; an older version still pinned by a session is expected, so it fails only under `strict`. */
  extra: string[];
  ok: boolean;
}

export function compareBoxDigests(locked: Record<string, string>, held: readonly string[], strict = false): BoxDigestComparison {
  const heldSet = new Set(held);
  const lockedSet = new Set(Object.values(locked));
  const missing = Object.entries(locked)
    .filter(([, image]) => !heldSet.has(image))
    .map(([box, image]) => ({ box, image }))
    .sort((a, b) => (a.box < b.box ? -1 : 1));
  const extra = held.filter((h) => !lockedSet.has(h)).sort();
  return { missing, extra, ok: missing.length === 0 && (!strict || extra.length === 0) };
}

/** Reads `--box-digests <file|->`. An unreadable file is a BoxDigestsFormatError (exit 2); an empty file means the gateway holds no box image. */
export async function loadBoxDigests(path: string, readStdin: () => Promise<string> = () => Bun.stdin.text()): Promise<string[]> {
  let text: string;
  try {
    text = path === "-" ? await readStdin() : readFileSync(path, "utf8");
  } catch (e) {
    throw new BoxDigestsFormatError(`cannot read ${path === "-" ? "standard input" : path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return parseBoxDigestsFile(text, path === "-" ? "standard input" : path);
}
