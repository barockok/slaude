// slaude check <repo> [--stage <s>] [--json]
//
// Offline checks of an agents repository for every stage (or one): layout, fragments
// and stage patches, the agent schema, guardrails, the machine manifest and lock, MCP
// files and secret shapes. See src/gitops/check.ts.
// Exit codes: 0 ok, 1 a check failed, 2 usage or unreadable input.
import { resolve } from "node:path";
import { checkRepo, formatReport } from "../gitops/check";

const USAGE = "usage: slaude check <repo> [--stage <s>] [--json]";

export interface CheckDeps {
  log?: (m: string) => void;
  error?: (m: string) => void;
}

export async function main(argv: string[], deps: CheckDeps = {}): Promise<number> {
  const log = deps.log ?? ((m: string) => console.log(m));
  const error = deps.error ?? ((m: string) => console.error(m));
  let repo: string | undefined;
  let stage: string | undefined;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    let bad: string | undefined;
    if (a === "--json") json = true;
    else if (a === "--stage") {
      stage = argv[++i];
      if (!stage || stage.startsWith("--")) bad = "--stage needs a name";
    } else if (a.startsWith("--")) bad = `unknown option ${a}`;
    else if (!repo) repo = a;
    else bad = `unexpected argument ${a}`;
    if (bad) {
      error(`[check] ${bad}\n${USAGE}`);
      return 2;
    }
  }
  if (!repo) {
    error(`[check] a repository directory is required\n${USAGE}`);
    return 2;
  }
  let report;
  try {
    report = checkRepo(resolve(repo), { stage });
  } catch (e) {
    error(`[check] ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  log(json ? JSON.stringify(report, null, 2) : formatReport(report));
  return report.ok ? 0 : 1;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
