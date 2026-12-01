# Agents as code: one repository tree, two delivery modes

Status: design, agreed with the owner in a brainstorm on 2026-12-01. Not implemented.

## Goal

Give any team one opinionated way to manage its agents from git: the agent definitions, the plugins and skills a
machine runs, guardrails, shared and per-stage differences, the runtime version, and the pipeline that moves a change
from one stage to the next. The same tree works for a single mono process today and for a gateway later.

## Why

`deploy/personas-as-code.md` already defines `personas/`, `guardrails/`, `environments/` and `boxes/` for a gateway that
takes a sync. It leaves a mono agent with no git-driven path (`/deploy` answers 409 on sqlite). A first adopter that runs
nine mono agents showed the same gaps as a list of symptoms:

- git does not say what is running (the deployed tag is a pipeline parameter);
- nothing checks an agent definition before a pod boots, and a bad file stops the boot;
- nothing makes prod take only what the earlier stage ran;
- `install --frozen` only checks that a lock entry exists and never verifies the locked commit, so plugin code can
  change on any restart;
- shared conduct text is copied into each agent and drifts;
- a definition that is valid on a gateway (`model`, `mcp`, `runsOn`) is refused on disk, so one file cannot serve both
  modes.

## Decisions

1. **The unit of delivery is one hashed bundle.** `slaude bundle <repo> --stage <s>` resolves fragments and stage patches,
   validates, and emits a deterministic output with a content hash. Mono consumes it as a `$SLAUDE_HOME` overlay (baked
   into an image or mounted; slaude does not care). The gateway consumes the same content as its `/deploy` payload.
2. **Shared text and stage differences are resolved at bundle time only.** The runtime, the gateway and the console see
   one flat `agent.yaml`, so the reviewed, validated and signed text is exactly what runs.
3. **Plugins and skills bind to the machine.** A mono process is one machine. This matches `deploy/plugins.md`
   (installed at image build under a root-owned plugin root; boot only checks).
4. **What runs is recorded in git per stage, as a digest, not a tag.** `stages/<stage>.lock` holds the runtime digest, the
   bundle hash and the source commit. A tag is an adopter's packaging detail and does not exist in sync mode. A promote
   is a commit that copies one stage lock to the next; a prod promote is refused unless the earlier stage lock holds the
   same values and the live earlier stage reports them.
5. **Plugin pins are commit SHAs in `slaude.lock`, enforced at install.** Knowledge sources are content, not code: each
   gets an explicit `track: <ref>` that is recorded but not frozen.
6. **Vocabulary:** "environment" already means an ssh machine, so a deployment tier is a **stage**.
7. **When a stage enables boxes, `boxes/` is maintained in the same tree and goes through the same gate.** A box is part
   of what runs, so its definition, its image build and its digest are reviewed, validated, promoted and recorded like an
   agent definition. A stage that does not enable boxes carries none (see "Boxes" below).

## Layout

```
slaude.yaml                              layout version, stage list, delivery mode per stage
personas/<name>/agent.yaml               authored (exists)
personas/<name>/stages/<stage>.yaml      authored: a strict merge patch over agent.yaml (new)
fragments/<name>.md                      authored: shared soul text, included with soulInclude (new)
guardrails/<slug>/GUARDRAIL.md           authored (exists)
environments/<name>.yaml                 authored: ssh machines (exists, gateway only)
boxes/<name>/box.yaml                    authored (exists, gateway mode only)
boxes/<name>/Dockerfile                  authored, when the box uses image.build
boxes/<name>/stages/<stage>.yaml         authored: a strict merge patch over box.yaml (new)
machines/<label>/slaude.json             authored: plugins, skills, knowledge sources
machines/<label>/mcp.json                authored: stdio MCP servers of that machine
machines/<label>/slaude.lock             generated, committed
stages/<stage>.lock                      generated, committed (runtime digest, bundle hash, commit, every box digest)
.slaude/out/                             generated, never committed
```

Authored means a person reviews it. Generated and committed files are written only by a slaude command. Never in git:
secret values (references only: `${PERSONA_*}`, `env://`, `vault://`), runtime state, guardrail signing keys, memory,
agent-written skills.

A stage patch may touch only `channels`, `access`, `mcp`, `model` and `mandate.scoped`, and the result is validated after
the merge. Shared environments are a gateway feature: `bundle` refuses them for a disk-mode stage with a clear message
instead of dropping them.

## Boxes

A box is defined in `boxes/<name>/box.yaml` (and a `Dockerfile` when the image is built from the repository). Boxes are
stored and signed by the gateway and run on nodes, so they belong to gateway-mode stages (whether a mono process can run
a box at all is not verified: dispatch goes to "a node that offers a sandbox"). `slaude.yaml` says per stage whether boxes
are enabled; the layout then requires and checks them:

- **Enabled stage:** `check` runs `slaude box check` on every box and `personas render --no-push`, and refuses a persona
  that names a box that does not exist, a box whose `tier` is weaker than the stage's node tier allows, and a `box.yaml`
  with a secret-shaped value (the existing sync rules). The merge builds and pushes an image only when the build context
  changed (`SLAUDE_BOX_REGISTRY`), as `deploy/boxes.md` describes.
- **Digests are pinned, never tags.** `stages/<stage>.lock` records the digest of every box image, so promotion carries
  the same image from one stage to the next; a prod promote is refused unless UAT ran those digests. A stage-only
  `boxes/<name>/stages/<stage>.yaml` patch may change `egress`, `env`, `resources` and `refresh`, never the image.
- **Refresh is a reviewed change.** `refresh.force` and its note are authored in `box.yaml`, so moving running sessions to
  a new image is a commit, not a console action.
- **Disabled stage:** `bundle` refuses a persona that names a box, with a clear message, instead of dropping the key.

## What slaude must change so mono is first class

1. Accept `model` and `mcp` in an on-disk `agent.yaml` (resolved as `SLAUDE_MODEL` and `mcp.json` are today); accept and
   ignore `runsOn`; keep refusing `provider` and `userToken` values but accept references.
2. Allow a named default persona on disk (`personas/<name>/agent.yaml` plus `SLAUDE_DEFAULT_PERSONA`), so the directory
   name and the persona name agree in both modes.
3. `soulInclude` fragments and stage patches, resolved by `bundle` (decision 2).
4. `install --frozen` checks out and verifies locked SHAs; add `slaude lock`.
5. Mono guardrails: import `guardrails/` from the bundle at boot, and keep runtime state (signing key, high-water mark)
   outside the source folder. On sqlite these sit in `$SLAUDE_HOME/guardrails` today, which collides with a read-only or
   baked home. Document `SLAUDE_MASTER_KEY` as the mono default.
6. Report what is running: a `slaude_build_info{version,bundle,lock}` metric and the same fields on `/healthz`.

## Toolchain

| Command | State |
|---|---|
| `personas render`, `personas export`, `personas migrate`, `guardrails import`, `box check`, `install --check`, `/deploy?dryRun=1` | exists |
| `validate` (home only, `bun run` script), `install --frozen` (does not pin), CI example (GitHub only) | exists, incomplete |
| `slaude check <repo>`: one offline gate (schema, compile, fragments, stages, `box check` and the box rules above, guardrail parse, lock satisfaction, secret-shape scan) | new |
| `slaude bundle`, `slaude lock`, `slaude promote <from> <to> [--verify <url>]`, `slaude status [--url]`, `slaude init` | new |
| `personas`, `install`, `validate` as `slaude` subcommands runnable from the released image | new |
| CI templates for GitHub Actions and Bitbucket Pipelines: `check`, `bundle`, deliver | new |

## Promotion, drift, rollback

- **Promotion:** `slaude promote uat prod` writes `stages/prod.lock` from `stages/uat.lock`; with `--verify` it refuses
  unless the live UAT reports that bundle hash and runtime.
- **Drift:** `slaude status` compares a live process's reported build info with the stage lock and exits non-zero on a
  mismatch. For mono it also compares installed plugins with `slaude.lock`. For a box stage it also compares the digests
  the gateway holds (`slaude box digests --in-use` already lists them) with the box digests in the stage lock.
- **Rollback:** revert the commit that changed the stage lock, then deliver. In sync mode the gateway must accept an older
  revision when the stage lock names it; today it answers 409 for a stale revision (the exact rule is to be read).

## Roadmap

Items marked P are prerequisites for a first adopter.

1. P: `slaude check <repo>` in the binary. M.
2. P: `install --frozen` verifies locked SHAs; `slaude lock`. M.
3. P: `slaude bundle` for disk mode with `.bundle.json`. M.
4. P: `soulInclude` fragments. S.
5. P: stage patches. M.
6. P: build info on `/healthz` and `/metrics`; `slaude status`. S.
7. P: `stages/<stage>.lock` and `slaude promote`. S.
8. Disk parity for `model`, `mcp`, `runsOn`. M.
9. Named default persona on disk. S.
10. Mono guardrails: import at boot, state outside the source folder. M.
11. `personas`, `install`, `validate` as `slaude` subcommands. S.
12. `slaude init` and CI templates. S.
13. Sync accepts a pinned older revision (rollback). M.
14. Rewrite `deploy/personas-as-code.md` as "Agents as code", both modes, stage vocabulary. S.
15. Plugin drift report for mono. S.
16. Boxes under the same gate: `check` covers `box check` and the tier rule, box stage patches, box digests in the stage
    lock and in `promote --verify`, and box digests in `status`. M. Prerequisite for any adopter that enables boxes.

Sizes are estimates.

## Adopting it

A deploy repository restructures to the tree (an adopter that enables boxes keeps its `boxes/` folder, now covered by the
same gate), converts any SOUL.md-only agent with `personas migrate`, replaces copied
conduct text with `soulInclude`, runs `slaude lock`, and moves its pipeline to `check`, `bundle`, build, `promote`. It
stops: copying conduct text, tags that exist only as pipeline parameters, `main` refs for plugin code, installing
unpinned tools at image build, stage-specific URLs in a shared `mcp.json`, and running forks without an exit date.

## Not verified

The gateway's stale-revision rule and whether it can roll back; whether `validate` runs clean with no environment; whether
a merge patch over `access` is safe for approver lists; how mono on Postgres behaves with panel-managed personas; the
boot-time cost of guardrail import; whether shared environments work in mono at all.

## Out of scope

Moving a mono agent to the gateway (issue 265 and the sqlite question), console editing of a repository-managed agent,
and auto-promotion.
