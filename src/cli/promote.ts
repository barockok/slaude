// slaude promote <from> <to> [<repo>] [--dry-run]
// Exit codes: 0 ok, 1 refused (no lock, tree differs, tree fails its checks), 2 usage or unreadable input.
import { parseArgs } from "node:util";
import { BundleCheckError } from "../gitops/bundle";
import { PromoteRefusal, promoteStage, type PromoteResult } from "../gitops/promote";

const USAGE = "usage: slaude promote <from> <to> [<repo>] [--dry-run]";

export interface PromoteDeps {
  promote?: (opts: Parameters<typeof promoteStage>[0]) => PromoteResult;
  out?: (s: string) => void;
  err?: (s: string) => void;
}

export async function main(argv: string[], deps: PromoteDeps = {}): Promise<number> {
  const out = deps.out ?? ((s: string) => console.log(s));
  const err = deps.err ?? ((s: string) => console.error(s));
  let parsed: { values: { "dry-run"?: boolean }; positionals: string[] };
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { "dry-run": { type: "boolean" } } });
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
    const r = (deps.promote ?? promoteStage)({ repo, from, to, dryRun: parsed.values["dry-run"] === true });
    if (r.written) out(`promoted ${from} to ${to}: bundle ${r.lock.bundle}\n  wrote stages/${to}.lock\n  git add stages/${to}.lock`);
    else out(`dry run: would write stages/${to}.lock (bundle ${r.lock.bundle}, source ${r.lock.source}); nothing written`);
    return 0;
  } catch (e) {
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
