#!/usr/bin/env bun
// slaude launcher — run from any cwd as a `slaude` command.
//
// SLAUDE_HOME (where SOUL.md / skills / mcp.json live) resolves as:
//   1. an explicit $SLAUDE_HOME, else
//   2. the current dir if it contains a SOUL.md (so `cd my-agent && slaude` just works), else
//   3. the built-in default (~/.slaude) — handled downstream in config/home.ts.
//
// import.meta.dir resolves through the symlink in ~/.bun/bin to the real file,
// so the repo root is found no matter where the command is invoked from.
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { existsSync } from "node:fs";

const root = dirname(import.meta.dir); // bin/ -> repo root
const argv = process.argv.slice(2);

// Self-management subcommands run in-process (no repo spawn).
if (argv[0] === "update" || argv[0] === "rollback" || argv[0] === "version") {
  const sub = argv[0];
  const { runUpdate, runRollback, runVersion } = await import("../src/cli/update");
  const code = sub === "rollback" ? runRollback()
    : sub === "version" ? await runVersion()
    : await runUpdate();
  process.exit(code);
}

const env: Record<string, string> = { ...process.env } as Record<string, string>;
if (!env.SLAUDE_HOME && existsSync(join(process.cwd(), "SOUL.md"))) {
  env.SLAUDE_HOME = process.cwd();
}

// Subcommand → entrypoint. Bare `slaude` (or `slaude start`) boots the Slack runtime.
const sub = argv[0];
let entry: string;
let rest: string[];
switch (sub) {
  case "sim":
    entry = "src/gateway/sim/cli.ts";
    rest = argv.slice(1);
    break;
  case "start":
    entry = "src/server.ts";
    rest = argv.slice(1);
    break;
  case "voice-loop":
    entry = "src/voice/loop-entry.ts";
    rest = argv.slice(1);
    break;
  case "brain-server":
    entry = "src/knowledge/server/brain-server-entry.ts";
    rest = argv.slice(1);
    break;
  case "brain":
    if (argv[1] === "connect") {
      entry = "src/cli/brain-connect.ts";
      rest = argv.slice(2);
      break;
    }
    if (argv[1] === "reembed") {
      entry = "src/cli/brain-reembed.ts";
      rest = argv.slice(2);
      break;
    }
    console.error("usage: slaude brain connect | slaude brain reembed (--model-mismatch | --adopt) [--apply]");
    process.exit(2);
    break;
  case "guardrails":
    entry = "src/cli/guardrails.ts";
    rest = argv.slice(1);
    break;
  case "box":
    entry = "src/cli/box.ts";
    rest = argv.slice(1);
    break;
  case "domain":
    entry = "src/cli/domain.ts";
    rest = argv.slice(1);
    break;
  case "memory-places":
    entry = "src/cli/memory-places.ts";
    rest = argv.slice(1);
    break;
  case "env":
    entry = "src/cli/env.ts";
    rest = argv.slice(1);
    break;
  case "personas":
    entry = "src/cli/personas.ts";
    rest = argv.slice(1);
    break;
  case "install":
    entry = "src/cli/install.ts";
    rest = argv.slice(1);
    break;
  case "validate":
    entry = "src/cli/validate.ts";
    rest = argv.slice(1);
    break;
  case "check":
    entry = "src/cli/check.ts";
    rest = argv.slice(1);
    break;
  case "lock":
    entry = "src/cli/lock.ts";
    rest = argv.slice(1);
    break;
  case "bundle":
    entry = "src/cli/bundle.ts";
    rest = argv.slice(1);
    break;
  case "promote":
    entry = "src/cli/promote.ts";
    rest = argv.slice(1);
    break;
  case "status":
    entry = "src/cli/status.ts";
    rest = argv.slice(1);
    break;
  case "init":
    entry = "src/cli/init.ts";
    rest = argv.slice(1);
    break;
  case "-h":
  case "--help":
    console.log(
      [
        "slaude — Slack-native Claude Code runtime",
        "",
        "Usage:",
        "  slaude [start]        boot the Slack runtime (uses $SLAUDE_HOME or ./SOUL.md dir)",
        "  slaude sim [args...]  run the simulation gateway / REPL",
        "  slaude brain-server   run the brain engine as a standalone OAuth'd MCP process",
        "  slaude voice-loop     (internal) realtime voice loop child for a call",
        "  slaude brain connect  OAuth-bootstrap the remote brain link (SLAUDE_BRAIN_URL)",
        "  slaude brain reembed --model-mismatch|--adopt [--apply]  repair embedding labels or the brain record (dry run by default)",
        "  slaude personas migrate|render|export ...  convert, render or export persona definitions (same as bun run personas)",
        "  slaude install [--update] [--frozen] [--check]  install the dependencies declared in slaude.json (same as bun run install-deps)",
        "  slaude validate       check every agent.yaml under $SLAUDE_HOME (same as bun run validate-soul)",
        "  slaude check <repo> [--stage <s>] [--json]  check an agents repository offline, every stage or one",
        "  slaude guardrails import <dir> [--prune] [--dry-run] [--repair]  store GUARDRAIL.md folders as owner guardrails",
        "  slaude box check <dir>  validate every boxes/<name>/box.yaml of a deploy repository",
        "  slaude domain reconcile [--dry-run] [--json]  backfill and repair users, bindings and boundaries",
        "  slaude env list [--tenant <id>] | unbind-shared (--tenant <id> | --all-tenants) (--dry-run | --apply)  shared environments: bound threads, and the rollback step to rc.21",
        "  slaude lock <repo> [--machine <label>] [--update [<id>]] [--check]  pin plugin and skill refs to commit SHAs in machines/<label>/slaude.lock",
        "  slaude bundle <repo> --stage <s> [--out <dir>] [--commit <sha>] [--json]  resolve one disk stage into a $SLAUDE_HOME overlay with .bundle.json",
        "  slaude promote <from> <to> [<repo>] [--verify <url>] [--dry-run]  write stages/<to>.lock from stages/<from>.lock when the tree is what <from> ran",
        "  slaude status [<repo>] [--stage <s>] (--url <base> | --home <dir>) [--strict] [--json]  compare a live process or a home with stages/<s>.lock, and report plugin drift",
        "  slaude init <dir> [--mode disk|sync] [--stages uat,prod] [--ci github|bitbucket|none]  scaffold an agents repository with a starter persona and CI files",
        "  slaude memory-places move [--apply] [--persona <name>]  copy the pages that belong to one memory place out of the persona's slice (dry run by default; originals are kept)",
        "  slaude domain slice-tombstone add|remove|list  revoke a user-slice name (or *) from the memory union",
        "",
        "SLAUDE_HOME resolves to $SLAUDE_HOME, else the cwd if it has SOUL.md, else ~/.slaude.",
      ].join("\n"),
    );
    process.exit(0);
  default:
    entry = "src/server.ts";
    rest = argv;
}

const r = spawnSync("bun", [join(root, entry), ...rest], { stdio: "inherit", env });
process.exit(r.status ?? 1);
