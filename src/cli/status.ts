// slaude status [<repo>] [--stage <s>] (--url <base> | --home <dir>) [--strict] [--json]
// Exit codes: 0 everything equal, 1 a mismatch or plugin drift, 2 usage or no stage lock,
// 3 the process is unreachable or did not answer with a build report.
import { parseArgs } from "node:util";
import {
  compareBuild,
  fetchLiveBuild,
  fieldText,
  type FetchFn,
  type LiveBuild,
  liveBuildFromHome,
  mismatchLines,
  type PluginResult,
  pluginDrift,
  StatusUnreachable,
} from "../gitops/status";
import { readStageLock } from "../gitops/stage-lock";

const USAGE = "usage: slaude status [<repo>] [--stage <s>] (--url <base> | --home <dir>) [--strict] [--json]";

export interface StatusDeps {
  fetch?: FetchFn;
  out?: (s: string) => void;
  err?: (s: string) => void;
}

export async function main(argv: string[], deps: StatusDeps = {}): Promise<number> {
  const out = deps.out ?? ((s: string) => console.log(s));
  const err = deps.err ?? ((s: string) => console.error(s));
  let parsed: { values: { url?: string; home?: string; stage?: string; strict?: boolean; json?: boolean }; positionals: string[] };
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { url: { type: "string" }, home: { type: "string" }, stage: { type: "string" }, strict: { type: "boolean" }, json: { type: "boolean" } },
    });
  } catch (e) {
    err(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    return 2;
  }
  const { url, home, stage: stageArg, strict, json } = parsed.values;
  const [repo = ".", ...extra] = parsed.positionals;
  if (extra.length || (!url && !home)) {
    err(USAGE);
    return 2;
  }

  let live: LiveBuild;
  try {
    live = url ? await fetchLiveBuild(url, deps.fetch) : liveBuildFromHome(home as string);
  } catch (e) {
    err(`status: ${e instanceof Error ? e.message : String(e)}`);
    return e instanceof StatusUnreachable ? 3 : 2;
  }
  const stage = stageArg ?? live.stage;
  if (!stage) {
    err("status: the stage is not known (the process reports none); pass --stage <s>");
    return 2;
  }

  let lock;
  try {
    lock = readStageLock(repo, stage);
  } catch (e) {
    err(`status: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  if (!lock) {
    err(`status: stages/${stage}.lock does not exist in ${repo}; run slaude bundle --stage ${stage} --record first`);
    return 2;
  }

  const fields = compareBuild(lock, live, { strict: strict === true });
  let plugins: PluginResult[] | undefined;
  if (home) {
    try {
      plugins = pluginDrift(home);
    } catch (e) {
      err(`status: ${e instanceof Error ? e.message : String(e)}`);
      return 2;
    }
  }
  const ok = fields.every((f) => f.ok) && (plugins ?? []).every((p) => p.status === "ok");

  if (json) {
    out(JSON.stringify({ stage, ok, fields, ...(plugins ? { plugins: plugins.map(({ id, status }) => ({ id, status })) } : {}) }, null, 2));
  } else {
    out(`stage ${stage}: ${ok ? "matches" : "DIFFERS from"} stages/${stage}.lock`);
    for (const f of fields) out(`  ${f.ok ? "ok      " : "MISMATCH"} ${f.name}: live ${fieldText(f.live)}, lock ${fieldText(f.expected)}`);
    for (const p of plugins ?? []) out(`  ${p.status === "ok" ? "ok      " : p.status.toUpperCase().padEnd(8)} ${p.kind} ${p.id}`);
    if (!ok) for (const l of mismatchLines(fields)) err(l);
  }
  return ok ? 0 : 1;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
