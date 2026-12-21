// slaude install — dependency manifest installer.
// Usage: bun src/cli/install.ts [--update] [--frozen] [--check] [--skip-knowledge] [--plugin-root <dir>]
//
// --skip-knowledge installs plugins and skills but clones and updates no KB.
// Knowledge bases are then fetched by the nightly cycle, by `/kb refresh`, or
// at boot when one is declared but missing on disk (src/knowledge/kb-refresh.ts).
//
// --plugin-root (or SLAUDE_PLUGIN_ROOT) installs plugins under that directory
// instead of $SLAUDE_HOME/.claude: the image-owned location a node reads, baked
// at build time. Skills, knowledge and the lockfile stay under $SLAUDE_HOME.
// --frozen with a version 2 lock (written by `slaude lock`) installs each plugin
// and skill at its locked commit and exits 3 on any difference.
// Exit codes: 0 = ok, 1 = --check found drift, 2 = schema error or usage,
// 3 = git/net error or --frozen mismatch, 4 = marketplace error
import { resolve } from "node:path";
import { SLAUDE_HOME } from "../config/home";
import { runInstall } from "../install/apply";

export async function main(
  argv: string[],
  deps: { home?: string; env?: Record<string, string | undefined>; error?: (m: string) => void } = {},
): Promise<number> {
  const env = deps.env ?? process.env;
  const home = deps.home ?? SLAUDE_HOME;
  let pluginConfig: string;
  const i = argv.indexOf("--plugin-root");
  if (i >= 0) {
    const dir = argv[i + 1];
    if (!dir || dir.startsWith("--")) {
      (deps.error ?? console.error)("[install] --plugin-root needs a directory");
      return 2;
    }
    pluginConfig = resolve(dir);
  } else {
    const fromEnv = env.SLAUDE_PLUGIN_ROOT?.trim();
    pluginConfig = fromEnv ? resolve(fromEnv) : resolve(home, ".claude");
  }
  return runInstall({
    home,
    pluginConfig,
    update: argv.includes("--update"),
    frozen: argv.includes("--frozen"),
    check: argv.includes("--check"),
    skipKnowledge: argv.includes("--skip-knowledge"),
  });
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
