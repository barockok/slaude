// slaude bundle <repo> --stage <s> [--out <dir>] [--commit <sha>] [--json]
// Exit codes: 0 ok, 1 a check failed, 2 usage or unreadable input.
import { parseArgs } from "node:util";
import { BundleCheckError, BundleUsageError, buildBundle, type BundleResult } from "../gitops/bundle";
import { checkRecordable, recordStageLock, verifyStageLock } from "../gitops/promote";

const USAGE = "usage: slaude bundle <repo> --stage <s> [--out <dir>] [--commit <sha>] [--json] [--record [--runtime <image@sha256:...>] | --verify-lock]";

export interface BundleDeps {
  build?: (opts: Parameters<typeof buildBundle>[0]) => BundleResult;
  out?: (s: string) => void;
  err?: (s: string) => void;
}

export async function main(argv: string[], deps: BundleDeps = {}): Promise<number> {
  const out = deps.out ?? ((s: string) => console.log(s));
  const err = deps.err ?? ((s: string) => console.error(s));
  let parsed: { values: { stage?: string; out?: string; commit?: string; json?: boolean; record?: boolean; runtime?: string; "verify-lock"?: boolean }; positionals: string[] };
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { stage: { type: "string" }, out: { type: "string" }, commit: { type: "string" }, json: { type: "boolean" }, record: { type: "boolean" }, runtime: { type: "string" }, "verify-lock": { type: "boolean" } } });
  } catch (e) {
    err(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    return 2;
  }
  const [repo, ...extra] = parsed.positionals;
  const { stage, commit } = parsed.values;
  if (!repo || extra.length || !stage) {
    err(USAGE);
    return 2;
  }
  if (commit !== undefined && !/^[0-9a-f]{40}$/.test(commit)) {
    err("bundle: --commit must be a 40 character lower-case hex SHA");
    return 2;
  }
  const record = parsed.values.record === true;
  const verifyLock = parsed.values["verify-lock"] === true;
  if ((record && verifyLock) || (parsed.values.runtime !== undefined && !record) || (record && !commit)) {
    err(`bundle: --record needs --commit; --runtime needs --record; --record and --verify-lock exclude each other\n${USAGE}`);
    return 2;
  }
  try {
    if (record) checkRecordable(repo, stage, parsed.values.runtime);
    const r = (deps.build ?? buildBundle)({ repo, stage, ...(parsed.values.out ? { out: parsed.values.out } : {}), commit: commit ?? null });
    for (const w of r.warnings) err(`warning: ${w}`);
    if (record) recordStageLock({ repo, stage, commit: commit ?? null, ...(parsed.values.runtime ? { runtime: parsed.values.runtime } : {}), manifest: r.manifest });
    if (verifyLock) {
      const problems = verifyStageLock(repo, stage, r.manifest.hash);
      if (problems.length) throw new BundleCheckError(problems);
    }
    if (parsed.values.json) out(JSON.stringify({ ok: true, stage, out: r.out, hash: r.manifest.hash, source: r.manifest.source, files: r.manifest.files.length, warnings: r.warnings }, null, 2));
    else out(`bundle ${stage}: ${r.manifest.hash}\n  ${r.manifest.files.length} files in ${r.out}`);
    return 0;
  } catch (e) {
    if (e instanceof BundleCheckError) {
      if (parsed.values.json) out(JSON.stringify({ ok: false, stage, errors: e.problems }, null, 2));
      for (const p of e.problems) err(`bundle: ${p}`);
      return 1;
    }
    err(`bundle: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
