/**
 * `bundle --record` and `slaude promote`: write `stages/<stage>.lock` (section 2b
 * of the agents-as-code plan). Equality across stages is on the stage-independent
 * `source` hash plus runtime and box digests, never on the bundle hash, because a
 * stage with patches bundles differently from the stage it promotes from.
 * `promote --verify` checks a live process against the earlier stage's own lock.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../../package.json";
import { BundleUsageError, buildBundle, sourceHash } from "./bundle";
import { boxPromoteProblems, compareBoxDigests } from "./box-digests";
import { type Layout, readLayout } from "./layout";
import { compareBuild, type LiveBuild, mismatchLines } from "./status";
import { readStageLock, type StageLock, stageLockPath, writeStageLock } from "./stage-lock";

/** `repository@sha256:...` as `--runtime` takes it. */
export const RUNTIME_IMAGE_RE = /^[^\s@]+@sha256:[0-9a-f]{64}$/;

function findStage(layout: Layout, name: string): Layout["stages"][number] {
  const stage = layout.stages.find((s) => s.name === name);
  if (!stage) throw new BundleUsageError(`stage '${name}' is not in slaude.yaml (stages: ${layout.stages.map((s) => s.name).join(", ")})`);
  return stage;
}

/** `--record` is for a stage nothing promotes into: its lock comes from a build, not from another lock. */
export function checkRecordable(repo: string, stageName: string, runtime?: string): void {
  if (runtime !== undefined && !RUNTIME_IMAGE_RE.test(runtime)) throw new BundleUsageError("--runtime must look like <image>@sha256:<64 hex>");
  const stage = findStage(readLayout(repo), stageName);
  if (stage.promotesFrom) throw new BundleUsageError(`stage '${stage.name}' promotes from '${stage.promotesFrom}'; use slaude promote ${stage.promotesFrom} ${stage.name} instead of --record`);
}

export interface RecordInput {
  repo: string;
  stage: string;
  commit: string | null;
  runtime?: string;
  /** Box name to `repository@sha256:...` (compileStageBoxes); empty for a stage without boxes. */
  boxes?: Record<string, string>;
  manifest: { hash: string; source: string; lock: string | null; mode: "disk" | "sync" };
}

/** Writes `stages/<stage>.lock` from a finished bundle. */
export function recordStageLock(input: RecordInput): StageLock {
  checkRecordable(input.repo, input.stage, input.runtime);
  if (!input.commit) throw new BundleUsageError("--record needs --commit <40 hex sha>");
  const lock = {
    version: 1,
    stage: input.stage,
    mode: input.manifest.mode,
    commit: input.commit,
    source: input.manifest.source,
    bundle: input.manifest.hash,
    lock: input.manifest.lock,
    runtime: { version: pkg.version, image: input.runtime ?? null },
    boxes: { ...(input.boxes ?? {}) },
    promotedFrom: null,
  } as StageLock;
  writeStageLock(input.repo, lock);
  return lock;
}

export interface PromoteOptions {
  repo: string;
  from: string;
  to: string;
  dryRun?: boolean;
  /** The live `<from>` process's build report: it must equal `stages/<from>.lock` before anything is written. */
  live?: LiveBuild;
  /** What `<to>` compiles to (compileStageBoxes). Must equal the `<from>` lock's boxes. Default none. */
  boxes?: Record<string, string>;
  /** With `live`: the digests the live gateway holds (parseBoxDigestsFile); every locked digest must be among them. */
  heldBoxDigests?: readonly string[];
}

export interface PromoteResult {
  lock: StageLock;
  file: string;
  written: boolean;
}

/** Exit 1: the earlier stage has no lock, or the tree is not what it ran. */
export class PromoteRefusal extends Error {}

export function promoteStage(opts: PromoteOptions): PromoteResult {
  const layout = readLayout(opts.repo);
  const to = findStage(layout, opts.to);
  findStage(layout, opts.from);
  if (to.promotesFrom !== opts.from) throw new BundleUsageError(`promote: stage '${to.name}' does not promote from '${opts.from}' (slaude.yaml says ${to.promotesFrom ?? "nothing"})`);
  const fromLock = readStageLock(opts.repo, opts.from);
  if (!fromLock) throw new PromoteRefusal(`promote: stages/${opts.from}.lock does not exist; run slaude bundle --stage ${opts.from} --record first`);
  const source = sourceHash(opts.repo);
  if (source !== fromLock.source) {
    throw new PromoteRefusal(`promote: the tree differs from what ${opts.from} ran (source ${source}, ${opts.from}.lock has ${fromLock.source}); check out commit ${fromLock.commit} or deliver this tree to ${opts.from} first`);
  }

  if (opts.live) {
    const lines = mismatchLines(compareBuild(fromLock, opts.live));
    if (lines.length) throw new PromoteRefusal(`promote: the live ${opts.from} process differs from stages/${opts.from}.lock:\n${lines.join("\n")}`);
  }

  const boxProblems = boxPromoteProblems(opts.from, opts.to, fromLock.boxes, opts.boxes ?? {});
  if (boxProblems.length) throw new PromoteRefusal(boxProblems.map((l) => `promote: ${l}`).join("\n"));
  if (opts.heldBoxDigests) {
    const cmp = compareBoxDigests(fromLock.boxes, opts.heldBoxDigests);
    if (cmp.missing.length) throw new PromoteRefusal(cmp.missing.map((m) => `promote: the live ${opts.from} gateway does not hold box '${m.box}' ${m.image} (stages/${opts.from}.lock)`).join("\n"));
  }

  const tmp = mkdtempSync(join(tmpdir(), "slaude-promote-"));
  try {
    const built = buildBundle({ repo: opts.repo, stage: to.name, out: join(tmp, "out"), commit: fromLock.commit });
    const lock = {
      version: 1,
      stage: to.name,
      mode: to.mode,
      commit: fromLock.commit,
      source: fromLock.source,
      bundle: built.manifest.hash,
      lock: built.manifest.lock,
      runtime: { ...fromLock.runtime },
      boxes: { ...fromLock.boxes },
      promotedFrom: { stage: opts.from, bundle: fromLock.bundle },
    } as StageLock;
    if (!opts.dryRun) writeStageLock(opts.repo, lock);
    return { lock, file: stageLockPath(opts.repo, to.name), written: !opts.dryRun };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** `bundle --verify-lock`: the problems (none when the computed hash equals the lock's `bundle`). */
export function verifyStageLock(repo: string, stage: string, computed: string): string[] {
  const lock = readStageLock(repo, stage);
  if (!lock) return [`stages/${stage}.lock does not exist`];
  if (lock.bundle !== computed) return [`bundle ${computed} differs from stages/${stage}.lock (${lock.bundle})`];
  return [];
}
