// slaude promote <from> <to> [<repo>] [--verify <url>] [--dry-run]
// Exit codes: 0 ok, 1 refused (no lock, tree differs, tree fails its checks, live stage differs), 2 usage or unreadable input,
// 3 the --verify url is unreachable.
import { parseArgs } from "node:util";
import { BundleCheckError } from "../gitops/bundle";
import { fetchLiveBuild, type FetchFn, StatusUnreachable } from "../gitops/status";
import { PromoteRefusal, promoteStage, type PromoteResult } from "../gitops/promote";

const USAGE = "usage: slaude promote <from> <to> [<repo>] [--verify <url>] [--dry-run]";

export interface PromoteDeps {
  promote?: (opts: Parameters<typeof promoteStage>[0]) => PromoteResult;
  fetch?: FetchFn;
  out?: (s: string) => void;
  err?: (s: string) => void;
}

export async function main(argv: string[], deps: PromoteDeps = {}): Promise<number> {
  const out = deps.out ?? ((s: string) => console.log(s));
  const err = deps.err ?? ((s: string) => console.error(s));
  let parsed: { values: { "dry-run"?: boolean; verify?: string }; positionals: string[] };
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { "dry-run": { type: "boolean" }, verify: { type: "string" } } });
  } catch (e) {
    err(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    return 2;
  }
  const [from, to, repo = ".", ...extra] = parsed.positionals;
  if (!from || !to || extra.length) {
    err(USAGE);
    return 2;
  }
  try {
    // Fetched before the tree checks, so an unreachable process is exit 3 whatever the tree says.
    const live = parsed.values.verify ? await fetchLiveBuild(parsed.values.verify, deps.fetch) : undefined;
    const r = (deps.promote ?? promoteStage)({ repo, from, to, dryRun: parsed.values["dry-run"] === true, ...(live ? { live } : {}) });
    if (r.written) out(`promoted ${from} to ${to}: bundle ${r.lock.bundle}\n  wrote stages/${to}.lock\n  git add stages/${to}.lock`);
    else out(`dry run: would write stages/${to}.lock (bundle ${r.lock.bundle}, source ${r.lock.source}); nothing written`);
    return 0;
  } catch (e) {
    if (e instanceof StatusUnreachable) {
      err(`promote: ${e.message}`);
      return 3;
    }
    if (e instanceof PromoteRefusal) {
      err(e.message);
      return 1;
    }
    if (e instanceof BundleCheckError) {
      for (const p of e.problems) err(`promote: ${p}`);
      return 1;
    }
    const msg = e instanceof Error ? e.message : String(e);
    err(msg.startsWith("promote:") ? msg : `promote: ${msg}`);
    return 2;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
