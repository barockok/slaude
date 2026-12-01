// slaude init <dir> [--mode disk|sync] [--stages uat,prod] [--ci github|bitbucket|none]
//
// Scaffolds an agents repository: slaude.yaml, a starter persona, a shared
// conduct fragment, a machine (disk mode), stages/, .gitignore and a CI file.
// Refuses a directory that already has a slaude.yaml, and any other file the
// scaffold would overwrite; it never overwrites anything.
// Exit codes: 0 ok, 2 usage or a refused directory.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import pkg from "../../package.json";
import { LAYOUT_FILE, STAGE_NAME_RE } from "../gitops/layout";
import {
  BITBUCKET_FILE,
  CONDUCT_FRAGMENT,
  GITHUB_WORKFLOW_FILE,
  MACHINE_LOCK,
  MANIFEST_JSON,
  MCP_JSON,
  STARTER_PERSONA_YAML,
  bitbucketPipelines,
  githubWorkflow,
  gitignoreText,
  layoutYaml,
  stagesReadme,
  type InitCi,
  type InitMode,
} from "./init-templates";

const USAGE = "usage: slaude init <dir> [--mode disk|sync] [--stages uat,prod] [--ci github|bitbucket|none]";

export interface InitDeps {
  log?: (m: string) => void;
  error?: (m: string) => void;
  /** The pinned slaude image the CI files run from. */
  image?: string;
}

interface Parsed {
  dir: string;
  mode: InitMode;
  stages: string[];
  ci: InitCi;
}

function parseArgs(argv: string[]): Parsed | string {
  let dir: string | undefined;
  let mode: InitMode = "disk";
  let stages = ["uat", "prod"];
  let ci: InitCi = "github";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--mode") {
      const v = argv[++i];
      if (v !== "disk" && v !== "sync") return "--mode must be disk or sync";
      mode = v;
    } else if (a === "--ci") {
      const v = argv[++i];
      if (v !== "github" && v !== "bitbucket" && v !== "none") return "--ci must be github, bitbucket or none";
      ci = v;
    } else if (a === "--stages" || a === "--stage") {
      const v = argv[++i];
      if (!v || v.startsWith("--")) return `${a} needs a comma-separated list of stage names`;
      stages = v.split(",");
    } else if (a.startsWith("--")) return `unknown option ${a}`;
    else if (!dir) dir = a;
    else return `unexpected argument ${a}`;
  }
  if (!dir) return "a directory is required";
  for (const [i, s] of stages.entries()) {
    if (!STAGE_NAME_RE.test(s)) return `stage name '${s}' must match ${STAGE_NAME_RE.source}`;
    if (stages.indexOf(s) !== i) return `duplicate stage '${s}'`;
  }
  return { dir, mode, stages, ci };
}

export async function main(argv: string[], deps: InitDeps = {}): Promise<number> {
  const log = deps.log ?? ((m: string) => console.log(m));
  const error = deps.error ?? ((m: string) => console.error(m));
  const args = parseArgs(argv);
  if (typeof args === "string") {
    error(`[init] ${args}\n${USAGE}`);
    return 2;
  }
  const dir = resolve(args.dir);
  if (existsSync(dir) && !statSync(dir).isDirectory()) {
    error(`[init] ${args.dir} is not a directory`);
    return 2;
  }
  const image = deps.image ?? `ghcr.io/barockok/slaude:v${pkg.version}`;
  const files: Record<string, string> = {
    [LAYOUT_FILE]: layoutYaml(args.mode, args.stages),
    "personas/default/agent.yaml": STARTER_PERSONA_YAML,
    "fragments/conduct.md": CONDUCT_FRAGMENT,
    "stages/README.md": stagesReadme(args.mode, args.stages),
  };
  if (args.mode === "disk") {
    files["machines/main/slaude.json"] = MANIFEST_JSON;
    files["machines/main/mcp.json"] = MCP_JSON;
    files["machines/main/slaude.lock"] = MACHINE_LOCK;
  }
  if (args.ci === "github") files[GITHUB_WORKFLOW_FILE] = githubWorkflow(args.mode, args.stages, image);
  if (args.ci === "bitbucket") files[BITBUCKET_FILE] = bitbucketPipelines(args.mode, args.stages, image);

  if (existsSync(join(dir, LAYOUT_FILE))) {
    error(`[init] ${LAYOUT_FILE} already exists in ${args.dir}; this is already an agents repository`);
    return 2;
  }
  const clash = Object.keys(files).filter((f) => existsSync(join(dir, f)));
  if (clash.length > 0) {
    error(`[init] would overwrite ${clash.join(", ")}; move or remove ${clash.length === 1 ? "it" : "them"} first`);
    return 2;
  }

  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text, "utf8");
  }
  const ignore = join(dir, ".gitignore");
  const before = existsSync(ignore) ? readFileSync(ignore, "utf8") : "";
  writeFileSync(ignore, gitignoreText(before), "utf8");

  log(`[init] wrote ${[...Object.keys(files), ".gitignore"].join(", ")}`);
  log(`[init] next: fill in personas/default/agent.yaml (who manages it), then run \`slaude check ${args.dir}\``);
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
