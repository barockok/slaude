/**
 * Text that `slaude init` writes. String constants and small builders, so the
 * released tarball needs no extra asset files.
 */
import { STARTER_AGENT_YAML } from "../persona/disk-check";

export type InitMode = "disk" | "sync";
export type InitCi = "github" | "bitbucket" | "none";

export const GITHUB_WORKFLOW_FILE = ".github/workflows/agents.yml";
export const BITBUCKET_FILE = "bitbucket-pipelines.yml";
export const GITIGNORE_LINE = ".slaude/out/";
export const GATEWAY_DEPLOY_PATH = "/deploy/v1/tenants/default/personas";

/** Every path whose change can change a bundle (or how it is checked), so a pipeline must run for it. */
export const BUNDLE_PATHS = ["slaude.yaml", "personas/**", "fragments/**", "machines/**", "stages/**", "guardrails/**", "environments/**", "boxes/**"];

export function layoutYaml(mode: InitMode, stages: string[]): string {
  const entries = stages.map((name, i) => {
    const keys = [`name: ${name}`, `mode: ${mode}`];
    if (mode === "disk") keys.push("machine: main", "defaultPersona: default");
    if (i > 0) keys.push(`promotesFrom: ${stages[i - 1]}`);
    return `  - { ${keys.join(", ")} }`;
  });
  return ["version: 1", "stages:", ...entries].join("\n") + "\n";
}

/** The starter persona, including the shared conduct fragment. */
export const STARTER_PERSONA_YAML = STARTER_AGENT_YAML.replace("name: default\n", "name: default\nsoulInclude: [conduct]\n");

export const CONDUCT_FRAGMENT = `## Conduct

- Answer in the language of the question.
- Say plainly when you do not know.
- Ask before any action that cannot be undone.
`;

export const MANIFEST_JSON = `{ "plugins": [], "skills": [], "knowledge": [] }\n`;
/** `slaude lock` output for MANIFEST_JSON (nothing to pin), so a fresh disk scaffold satisfies `slaude check`. */
export const MACHINE_LOCK = `{
  "knowledge": {},
  "manifest_sha256": "4f3fc5e4054be2d657d8b8c275849b1c0e4b1b50c18583888d245bd6c0e47d12",
  "marketplaces": {},
  "skills": {},
  "version": 2
}
`;
export const MCP_JSON = `{ "mcpServers": {} }\n`;

export function stagesReadme(mode: InitMode, stages: string[]): string {
  const first = stages[0]!;
  const lines = [
    "# stages/",
    "",
    "One `<stage>.lock` file per stage lives here. Slaude writes them (`bundle --record`, `promote`); do not edit them by hand.",
    "",
    "## First steps",
    "",
    "1. Open `personas/default/agent.yaml` and fill in `access.manager`, `access.approvers` and `mandate` (the commented block shows the shape). `slaude check` refuses a persona without a manager and a mandate; the scaffold does not invent either.",
    "2. `slaude check .` must exit 0 (exit 1 means a check failed, exit 2 means usage or an unreadable input).",
  ];
  if (mode === "disk") lines.push("   `machines/main/slaude.lock` is already written for the empty manifest; run `slaude lock .` again after you add a plugin or skill to `machines/main/slaude.json`.");
  lines.push(
    `3. Record the first stage's lock once, from the commit you want to run: \`slaude bundle . --stage ${first} --record --commit <40-character sha> [--runtime <image@sha256:...>]\`. Commit \`stages/${first}.lock\`.`,
    "4. From then on the pipeline runs `slaude bundle . --stage <s> --out .slaude/out/<s> --verify-lock`, which exits 1 when a stage's tree no longer matches its lock.",
  );
  if (stages.length > 1) {
    lines.push(
      `5. Later stages take their lock from the stage before: \`slaude promote ${first} ${stages[1]} . --verify <url of the live ${first}>\` (exit 1 means refused, exit 3 means the url is unreachable). \`--dry-run\` writes nothing.`,
    );
  }
  lines.push(
    `6. After a rollout, \`slaude status . --stage <s> --url <base url of the live process>\` compares what runs with the stage lock (exit 1 mismatch, exit 2 no lock, exit 3 unreachable).`,
    "7. To roll back, revert the commit that changed the lock, then deliver again.",
  );
  if (mode === "disk") lines.push("", "A disk stage's bundle is a complete `$SLAUDE_HOME`; bake it into the image or copy it to the host that runs the stage.");
  else lines.push("", "A sync stage is delivered to a gateway as `payload.json`. This needs a slaude release that has the sync-stage bundle (`slaude bundle --commit` and `--committed-at` for a sync stage); until then `bundle` answers exit 2 for a sync stage.");
  return lines.join("\n") + "\n";
}

/** Adds the ignore line for bundle output to an existing .gitignore text (or starts one). */
export function gitignoreText(existing: string): string {
  if (existing.split("\n").some((l) => l.trim() === GITIGNORE_LINE)) return existing;
  const base = existing === "" || existing.endsWith("\n") ? existing : existing + "\n";
  return `${base}${GITIGNORE_LINE}\n`;
}

const bundleCmd = (stage: string): string => `slaude bundle . --stage ${stage} --out .slaude/out/${stage} --verify-lock`;
const upper = (stage: string): string => stage.toUpperCase().replace(/-/g, "_");
const SYNC_NOTE = "# Sync-stage delivery needs a slaude release that has the sync-stage bundle (--commit, --committed-at, payload.json in --out).";

function syncCurl(stage: string, tokenVar: string, urlVar: string): string[] {
  return [
    `curl --fail-with-body -sS -X POST "${urlVar}${GATEWAY_DEPLOY_PATH}" \\`,
    `  -H "Authorization: Bearer ${tokenVar}" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  --data @.slaude/out/${stage}/payload.json`,
  ];
}

/** Check, bundle (verify against the lock), deliver, status gate; a manual promote job per later stage. */
export function githubWorkflow(mode: InitMode, stages: string[], image: string): string {
  const paths = [...BUNDLE_PATHS, GITHUB_WORKFLOW_FILE];
  const list = paths.map((p) => `      - "${p}"`).join("\n");
  const lines: string[] = [
    "# Generated by `slaude init`. Pin the image below to the digest you have tested.",
    "# Set these repository variables: STAGE_URL_<STAGE> (the base url of each live stage" + (mode === "sync" ? ", also GATEWAY_URL_<STAGE>" : "") + ").",
  ];
  if (mode === "sync") lines.push("# Secrets per environment: DEPLOY_TOKEN_<STAGE>.", SYNC_NOTE);
  lines.push(
    "name: agents",
    "on:",
    "  pull_request:",
    "    paths:",
    list,
    "  push:",
    "    branches: [main]",
    "    paths:",
    list,
    "  workflow_dispatch:",
    "    inputs:",
    "      promote:",
    "        description: Stage to promote into (leave empty to only check)",
    "        required: false",
    "        default: ''",
    "",
    "jobs:",
    "  check:",
    "    runs-on: ubuntu-latest",
    `    container: ${image}`,
    "    steps:",
    "      - uses: actions/checkout@v4",
    "      - name: Check",
    "        run: slaude check .",
    "      - name: Bundle every stage and verify its lock",
    "        run: |",
    ...stages.map((s) => `          ${bundleCmd(s)}`),
  );
  for (const stage of stages) {
    const sv = upper(stage);
    lines.push(
      "",
      `  deliver-${stage}:`,
      "    needs: check",
      "    if: github.event_name == 'push' && github.ref == 'refs/heads/main'",
      "    runs-on: ubuntu-latest",
      `    container: ${image}`,
      `    environment: ${stage}`,
      "    steps:",
      "      - uses: actions/checkout@v4",
    );
    if (mode === "disk") {
      lines.push(
        "      - name: Bundle",
        `        run: ${bundleCmd(stage)}`,
        "      - name: Publish the bundle",
        "        uses: actions/upload-artifact@v4",
        "        with:",
        `          name: bundle-${stage}`,
        `          path: .slaude/out/${stage}`,
        "          include-hidden-files: true",
      );
    } else {
      lines.push(
        "      - name: Bundle",
        `        run: ${bundleCmd(stage)} --commit "\${{ github.sha }}" --committed-at "$(git log -1 --format=%cI)"`,
        "      - name: Deliver to the gateway",
        "        run: |",
        ...syncCurl(stage, `\${{ secrets.DEPLOY_TOKEN_${sv} }}`, `\${{ vars.GATEWAY_URL_${sv} }}`).map((l) => `          ${l}`),
      );
    }
    lines.push(
      "      - name: Drift gate (run after the stage has been rolled out)",
      `        run: slaude status . --stage ${stage} --url "\${{ vars.STAGE_URL_${sv} }}"`,
    );
  }
  stages.forEach((stage, i) => {
    if (i === 0) return;
    const from = stages[i - 1]!;
    lines.push(
      "",
      `  promote-${stage}:`,
      `    if: github.event_name == 'workflow_dispatch' && inputs.promote == '${stage}'`,
      "    runs-on: ubuntu-latest",
      `    container: ${image}`,
      "    permissions:",
      "      contents: write",
      "    steps:",
      "      - uses: actions/checkout@v4",
      `      - name: Promote ${from} to ${stage}`,
      `        run: slaude promote ${from} ${stage} . --verify "\${{ vars.STAGE_URL_${upper(from)} }}"`,
      "      - name: Commit the lock",
      "        # A push made with GITHUB_TOKEN does not start this workflow; use a pull request or a deploy token to deliver it.",
      "        run: |",
      '          git config --global --add safe.directory "$GITHUB_WORKSPACE"',
      '          git config user.name "agents-pipeline"',
      '          git config user.email "agents-pipeline@users.noreply.github.com"',
      `          git add stages/${stage}.lock`,
      `          git commit -m "Promote ${from} to ${stage}"`,
      "          git push",
    );
  });
  return lines.join("\n") + "\n";
}

export function bitbucketPipelines(mode: InitMode, stages: string[], image: string): string {
  const paths = [...BUNDLE_PATHS, BITBUCKET_FILE];
  const condition = ["        condition:", "          changesets:", "            includePaths:", ...paths.map((p) => `              - "${p}"`)];
  const checkStep = [
    "    - step:",
    "        name: Check and bundle",
    ...condition,
    "        script:",
    "          - slaude check .",
    ...stages.map((s) => `          - ${bundleCmd(s)}`),
  ];
  const deployStep = (stage: string): string[] => {
    const out = ["    - step:", `        name: Deliver ${stage}`, `        deployment: ${stage}`, ...condition, "        script:"];
    if (mode === "disk") {
      out.push(`          - ${bundleCmd(stage)}`);
    } else {
      out.push(`          - ${bundleCmd(stage)} --commit "$BITBUCKET_COMMIT" --committed-at "$(git log -1 --format=%cI)"`);
      out.push("          - |", ...syncCurl(stage, "$DEPLOY_TOKEN", "$GATEWAY_URL").map((l) => `            ${l}`));
    }
    out.push(`          - slaude status . --stage ${stage} --url "$STAGE_URL"`);
    if (mode === "disk") out.push("        artifacts:", `          - .slaude/out/${stage}/**`, `          - .slaude/out/${stage}/.bundle.json`);
    return out;
  };
  const promoteStep = (stage: string, from: string): string[] => [
    `    promote-${stage}:`,
    "      - step:",
    `          name: Promote ${from} to ${stage}`,
    "          script:",
    `            - slaude promote ${from} ${stage} . --verify "$STAGE_URL_${upper(from)}"`,
    "            # The push needs write access for the pipeline (a repository access key or an app password).",
    `            - git add stages/${stage}.lock`,
    `            - git commit -m "Promote ${from} to ${stage}"`,
    "            - git push",
  ];
  const lines = [
    "# Generated by `slaude init`. Pin the image below to the digest you have tested.",
    `# Variables of each deployment: STAGE_URL (the base url of the live stage)${mode === "sync" ? ", DEPLOY_TOKEN (secured) and GATEWAY_URL" : ""}.`,
    "# Variables of the repository: STAGE_URL_<STAGE> for the promote pipelines.",
  ];
  if (mode === "sync") lines.push(SYNC_NOTE);
  lines.push(
    `image: ${image}`,
    "",
    "pipelines:",
    "  pull-requests:",
    "    '**':",
    ...checkStep,
    "  branches:",
    "    main:",
    ...checkStep,
    ...stages.flatMap(deployStep),
  );
  if (stages.length > 1) lines.push("  custom:", ...stages.flatMap((s, i) => (i === 0 ? [] : promoteStep(s, stages[i - 1]!))));
  return lines.join("\n") + "\n";
}
