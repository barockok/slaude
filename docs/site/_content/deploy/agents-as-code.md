---
title: Agents as code
description: Manage agents from one git repository tree, delivered to a single process (disk mode) or to a gateway (sync mode): the bundle, stages, fragments, stage patches, machines and locks, guardrails, boxes, promotion, drift, rollback and adoption.
---

# Agents as code

One repository tree holds everything a team needs to run its agents: the agent definitions, the plugins and skills a machine runs, guardrails, shared text, the differences between stages, the boxes a stage enables, and a record of what each stage runs. The same tree is delivered in one of two ways:

- **Disk mode.** A single `mono` process reads a **bundle**, a directory the build step produces, as its `$SLAUDE_HOME`. Nothing is synced: the files are baked into an image or mounted, and slaude does not care which.
- **Sync mode.** A **gateway** takes the content on `/deploy` and stores it in Postgres. This is the older [personas as code](personas-as-code.md) flow, and it stays the reference for the endpoint itself.

Either way, what a person reviews is what runs. Shared text and stage differences are resolved once, at bundle time, so the runtime, the gateway and the console only ever see one flat `agent.yaml`.

> **Status of the commands on this page.** Everything described here is on
> `main` and behaves as written.
>
> | Command or feature | Status |
> |---|---|
> | `slaude personas`, `install`, `validate`, `lock`, `install --frozen` | Available |
> | `slaude check`, `slaude bundle` (disk and sync stages, `--record`, `--verify-lock`), `slaude promote`, `slaude status`, `slaude init`, CI templates | Available |
> | `soulInclude` fragments and stage patches | Available |
> | Build info on `/healthz` and `slaude_build_info`, `SLAUDE_RUNTIME_IMAGE`, `SLAUDE_BUNDLE_VERIFY`, `SLAUDE_DEFAULT_PERSONA`, `SLAUDE_GUARDRAIL_STATE_DIR`, boot guardrail import | Available |
> | `model`, `mcp`, `runsOn` and a `userToken` placeholder in an on-disk `agent.yaml` | Available |
> | Box rules in `check`, box stage patches, plugin drift in `status` | Available |
> | Rollback to an older revision in sync mode (`SLAUDE_DEPLOY_ALLOW_OLDER`) | Available |
> | Box digests in the stage lock (`bundle --record`, `promote`, `status --box-digests`) | Available |

## Vocabulary

- **Stage.** A deployment tier, such as `uat` or `prod`. The word "environment" already means an ssh machine in slaude, so a tier is a stage.
- **Machine.** A label under `machines/`. Plugins, skills and stdio MCP servers bind to a machine, because they are code that runs on it. A disk stage names exactly one machine.
- **Bundle.** The deterministic, hashed output of resolving the tree for one stage.
- **Stage lock.** `stages/<stage>.lock`, a committed record of what a stage runs: the runtime, the bundle hash and the source commit.
- **Fragment.** A shared piece of soul text in `fragments/<name>.md`, included by name.
- **Stage patch.** A small file that changes an agent's definition for one stage only.

## The tree

```
slaude.yaml                              layout version, stage list, delivery mode per stage
personas/<name>/agent.yaml               authored
personas/<name>/stages/<stage>.yaml      authored: a strict merge patch over agent.yaml
fragments/<name>.md                      authored: shared soul text, included with soulInclude
guardrails/<slug>/GUARDRAIL.md           authored
environments/<name>.yaml                 authored: shared ssh machines (sync mode only)
boxes/<name>/box.yaml                    authored (sync mode, stages that enable boxes)
boxes/<name>/Dockerfile                  authored, when the box builds its image from the repository
boxes/<name>/stages/<stage>.yaml         authored: a strict merge patch over box.yaml
machines/<label>/slaude.json             authored: plugins, skills, knowledge sources
machines/<label>/mcp.json                authored: stdio MCP servers of that machine
machines/<label>/slaude.lock             generated, committed
stages/<stage>.lock                      generated, committed
.slaude/out/                             generated, never committed
```

Three rules say where each file belongs:

- **Authored** means a person reviews it in a pull request.
- **Generated and committed** files (`slaude.lock`, `stages/<stage>.lock`) are written only by a slaude command. A reviewer checks that the command, not a hand edit, produced them.
- **Never in git:** secret values (write references only: `${PERSONA_*}`, `env://`, `vault://`), runtime state, guardrail signing keys, memory and agent-written skills. The tree refuses symlinks.

### `slaude.yaml`

```yaml
version: 1
stages:
  - { name: uat, mode: disk, machine: main }
  - { name: prod, mode: disk, machine: main, promotesFrom: uat }
```

Stage keys:

| Key | Meaning |
|---|---|
| `name` | Lower-case letters, digits and `-`, at most 31 characters, unique in the file. |
| `mode` | `disk` or `sync`. |
| `machine` | Disk only, required there: a directory under `machines/`. |
| `defaultPersona` | Disk only, optional: the persona under `personas/` that is the default persona. |
| `boxes` | Sync only, boolean, default false: the stage enables boxes. |
| `minBoxTier` | `gvisor`, `bwrap` or `none`, only with `boxes: true`: the weakest sandbox tier a box of this stage may ask for. |
| `promotesFrom` | Another stage whose lock this stage takes in a promotion. A cycle is refused. |

The file's JSON Schema is published at `https://barockok.github.io/slaude/schemas/layout.schema.json`. A repository without `slaude.yaml` is refused with `no slaude.yaml in <repo>; run slaude init`; see [Starting a repository](#starting-a-repository-slaude-init).

## An agent definition

An agent is one `personas/<name>/agent.yaml`. The file's fields, references and editor schema are described in [Personas as code](personas-as-code.md#one-file-agentyaml); the same file works in both modes. Two things differ by mode:

- In disk mode a persona on disk may set `model`, `mcp`, `runsOn` and a `userToken` placeholder, described under [An agent.yaml on disk](#an-agentyaml-on-disk) below. `provider` is still refused on disk.
- A directory name and the persona's `name` must agree in both modes. For a disk stage, `SLAUDE_DEFAULT_PERSONA=<name>` (set by the stage's `defaultPersona`) makes `personas/<name>/agent.yaml` the default persona instead of a `$SLAUDE_HOME/agent.yaml`. The internal id of that persona stays `default`, so sessions and memory keep their keys.

### Shared text: `soulInclude`

Conduct text that every agent shares should live once. `soulInclude` is a top-level list in an authored `agent.yaml`:

```yaml
name: ana
soul: |
  You are Ana. Plain and direct.
soulInclude: [conduct, escalation]
```

Each name matches `^[a-z0-9][a-z0-9-]{0,40}$` and maps to `fragments/<name>.md`. At bundle time the resolved soul is the authored soul with trailing whitespace removed, then, for each name in the listed order, a blank line and the fragment. The `soulInclude` key is removed from the output, so what runs has no trace of it. A fragment is plain text: no nesting, at most 65,536 bytes, not empty, and it must not end inside an open code fence. A missing fragment, a name listed twice and an empty fragment are errors that name the persona and the fragment; a fragment no persona includes is a warning.

The resolver runs in `slaude check` and `slaude bundle`.

### Differences per stage: stage patches

`personas/<name>/stages/<stage>.yaml` changes an agent for one stage. It is a strict merge patch applied after fragments, and the result is validated like any `agent.yaml`. A patch may set only these keys:

| Key | Semantics |
|---|---|
| `model` | Replace. `null` removes the key. |
| `mcp.mcpServers.<name>` | The patch entry replaces the whole server entry, so a stage never inherits another stage's headers. `null` removes the server. |
| `mcp.privateServices` | Replaced whole. |
| `channels.<ref>` | The patch entry replaces the whole entry. `null` removes it. A bare id and `slack:channel:<id>` are the same channel. |
| `access.manager`, `access.backupManager`, `access.approvalTimeoutSeconds` | Replace. `null` removes, except `manager`, which cannot be removed. |
| `access.approvers`, `dm`, `blocked`, `redact`, `access.channels.public`, `access.channels.trusted` | Replaced whole, never merged by position, so a reviewer reads the complete stage list in one file. |
| `mandate.scoped` | Upsert by normalised boundary: the same boundary replaces the entry in place, a new boundary is appended. There is no removal. |

Any other key, including `mandate.global`, is an error that names the persona, the stage file and the key. A patch file that names no stage of `slaude.yaml` is refused. Shared environments are a gateway feature: a disk stage refuses them with a clear message instead of dropping them.

The patch resolver runs in `slaude check` and `slaude bundle`.

## Machines and locks

A mono process is one machine. `machines/<label>/slaude.json` declares the plugins, skills and knowledge sources that machine runs, and `machines/<label>/mcp.json` its stdio MCP servers. This matches [Plugins on nodes](plugins.md): plugins are installed when the image is built, and boot only checks.

`slaude lock <repo> [--machine <label>] [--update [<id>]] [--check]` resolves each plugin and skill ref to a commit SHA and writes `machines/<label>/slaude.lock` (version 2). It installs nothing. Without `--update` an entry the lock already pins is kept, and `--check` writes nothing and exits 1 when the lock does not satisfy the manifest. `slaude install --frozen` then checks out each locked commit, verifies `git rev-parse HEAD` and exits 3 on any difference. A version 1 lock keeps the old behaviour with a warning. Knowledge sources are content, not code: each carries an explicit `track: <ref>` that is recorded but not frozen. The full text is in [Plugins on nodes](plugins.md).

## Guardrails

`guardrails/<slug>/GUARDRAIL.md` folders are authored in the tree and copied into the bundle as written. In disk mode a mono boot imports the bundle's `guardrails/` folder when `$SLAUDE_HOME/.bundle.json` and the folder both exist. The bundle is the whole set: a `file` guardrail it lacks, such as one imported by hand, is pruned, and `git` and console guardrails are never touched. A failure stops the boot, and an unchanged set writes nothing. `SLAUDE_BUNDLE_GUARDRAILS=off` skips the import.

Runtime state (the signing key and the high-water mark) must stay outside the source folder, because a baked or read-only home cannot hold it. Set `SLAUDE_GUARDRAIL_STATE_DIR` to a writable directory on the state volume, or set `SLAUDE_MASTER_KEY`, which writes no key file at all and is the simplest default for a single process. See [Guardrails](../reference/guardrails.md) for the details.

## Boxes in the tree

Boxes belong to sync-mode stages: the gateway stores and signs them and nodes run them. `slaude.yaml` says per stage whether boxes are enabled (`boxes: true`). For such a stage `slaude check` applies these rules, each reported as an error that names the file:

- A persona that names a box must find it: `boxes/<name>/box.yaml` has to exist. The one exception is the box named `default`, which the gateway's image may carry; then it is a warning.
- A stage that does not enable boxes carries none: a persona that names a box is an error there, and a stage that enables boxes but has no `boxes/` folder is an error.
- Every box passes the same checks as `slaude box check` (schema and image rules, including the refusal of a secret-shaped value).
- With `minBoxTier` set, a box whose `tier` is weaker than that is an error (`box 'x': tier bwrap is weaker than stage 'prod' allows (minBoxTier gvisor)`).
- A box stage patch that names no stage of `slaude.yaml`, or that sets a key it may not, is an error.

A stage patch `boxes/<name>/stages/<stage>.yaml` is a strict merge patch over `box.yaml`. It may set only `egress`, `env`, `resources` and `refresh`, never what a box is (`image`, `tier`, `mcp`, `durable`). `env` merges by variable name (`null` removes one); the other three keys replace the whole value (`null` drops back to the default). The merged text goes through the normal box parser, so a patch cannot produce a box the gateway would refuse. `slaude bundle` writes each box as its stage runs it, with the patch applied and no `stages/` folder, so the payload carries the patched box. `refresh.force` and its note are authored in `box.yaml` or a patch, so moving running sessions to a new image is a commit and not a console action.

A sync bundle of a stage that enables boxes resolves image digests through the registry in `SLAUDE_BOX_REGISTRY`. `slaude bundle --check` reads box files only and touches no registry, `--no-push` builds missing images without pushing them (the payload then holds stand-in digests, is for a dry run and must not be deployed; bundle prints a warning), and the default builds and pushes what the registry lacks.

A stage that enables boxes records the digest of every box image in `stages/<stage>.lock`, so a promotion carries the same image from one stage to the next. `slaude bundle --record` on such a stage writes `boxes: { "<name>": "<repository>@sha256:..." }`, sorted by name and byte-stable (`{}` for a stage without boxes). A digest that is a stand-in (from `--check` or `--no-push`, or an image that was never pushed) is refused: exit 1 and no lock is written, so push the image first. `slaude promote` compiles the target stage's boxes, refuses when a box is missing on either side or a digest differs from the earlier lock, and otherwise carries the map unchanged. To compare the lock with what a gateway holds, see [Drift](#drift). [Boxes](boxes.md#the-gitops-flow) describes how to gate boxes in CI.

## The toolchain

Every command below is available. Exit codes follow one convention across the new commands: 0 ok, 1 a check failed or a mismatch was found, 2 usage or unreadable input, 3 network or git failure (commands that use neither never return 3).

| Command | What it does |
|---|---|
| `slaude personas render`, `export`, `migrate` | Render the sync payload, export a deployment, convert a SOUL.md persona. |
| `slaude install [--update] [--frozen] [--check]` | Install the dependencies a machine declares. `--frozen` checks out each commit of a version 2 lock, verifies it and exits 3 on any difference. |
| `slaude lock <repo> [--machine <label>] [--update [<id>]] [--check]` | Pin plugin and skill refs to commit SHAs (version 2 lock). Exit 3 on a git failure. |
| `slaude validate` | Check every `agent.yaml` under `$SLAUDE_HOME`. |
| `slaude guardrails import`, `slaude box check` | Store guardrails, validate boxes. |
| `slaude init <dir> [--mode disk\|sync] [--stages uat,prod] [--ci github\|bitbucket\|none]` | Scaffold an agents repository. Exit 2 on a bad argument or a directory that already holds a `slaude.yaml`. |
| `slaude check <repo> [--stage <s>] [--json]` | One offline gate over every stage (or one): layout, fragments, stage patches, the agent schema and soul fields, shared environments on a disk stage, box rules, guardrail parse, the machine manifest and its lock, MCP files and a secret-shape scan. Errors fail it (exit 1), warnings do not. It needs no secret, home or network. |
| `slaude bundle <repo> --stage <s> [--out <dir>] [--commit <sha>] [--json]` | Resolve the stage and write the hashed output (default `.slaude/out/<stage>/`). Exit 1 when a check fails. |
| `slaude bundle ... --record --commit <sha> [--runtime <image@sha256:...>]` | Also write `stages/<stage>.lock`. Refused (exit 2) for a stage that has `promotesFrom`, and without `--commit`. |
| `slaude bundle ... --verify-lock` | Exit 1 unless the computed bundle hash equals `stages/<stage>.lock`. Cannot be combined with `--record`. |
| `slaude bundle ... --check`, `--no-push`, `--committed-at <iso>` | Sync stages only (see [the bundle](#the-bundle)). |
| `slaude promote <from> <to> [<repo>] [--dry-run] [--verify <url> [--box-digests <file\|->]]` | Write the next stage's lock from the earlier one. `<repo>` defaults to `.`. Exit 1 when refused (including a box digest mismatch or a stand-in digest), 2 for a malformed `--box-digests` file or `--box-digests` without `--verify`, 3 when the `--verify` url cannot be read. |
| `slaude status [<repo>] [--stage <s>] (--url <base> \| --home <dir>) [--strict] [--box-digests <file\|->] [--json]` | Compare a live process with its stage lock. Exit 1 on a mismatch or plugin drift, 2 on usage or a missing lock, 3 when the process is unreachable or its answer is not a build report. |

CI templates for GitHub Actions and Bitbucket Pipelines are written by `slaude init` (see [Starting a repository](#starting-a-repository-slaude-init)).

`slaude personas`, `install` and `validate` are subcommands of the `slaude` launcher in the released image, so a pipeline runs them without a source checkout.

## The bundle

`slaude bundle <repo> --stage <s>` resolves the tree for one stage and writes a deterministic directory with a content hash. In disk mode the output (`.slaude/out/<stage>/`) is a `$SLAUDE_HOME` overlay:

```
.bundle.json
agent.yaml                         personas/default, when the stage sets no defaultPersona
personas/<name>/agent.yaml         every other persona
guardrails/<slug>/GUARDRAIL.md     copied as written
slaude.json  slaude.lock           from machines/<machine>/
.mcp.json                          from machines/<machine>/mcp.json
```

Each generated `agent.yaml` begins with a comment saying which source and stage it came from and not to edit it. Before it finishes, bundle reads its own output back the way the runtime would and fails if a persona misses a required field. `--out` refuses a non-empty directory that is not a bundle.

In sync mode the output holds `personas/<name>/agent.yaml`, `guardrails/`, `environments/` and, when the stage enables boxes, `boxes/` as the stage runs them, plus `payload.json`, the body of a `/deploy` request. The payload's `revision` is `--commit`, which a sync stage requires, and its `committedAt` is `--committed-at` (ISO 8601; default now). Give the commit's own time, because `committedAt` is what orders deploys. `payload.json` is not in the file list, because it carries the commit time and the resolved image digests, which are not part of what was reviewed. `--check` and `--no-push` cannot be combined, and all three flags are refused for a disk stage.

### `.bundle.json`

Canonical JSON, no timestamp, version 1. The fields are:

| Field | Meaning |
|---|---|
| `version` | Always `1`. |
| `stage`, `mode` | The stage name and `disk` or `sync`. |
| `hash` | What runs: `sha256:` plus a hash covering every output file except `.bundle.json`. |
| `source` | What was reviewed, the same for every stage: `slaude.yaml`, `personas/`, `fragments/`, `guardrails/`, `environments/`, `boxes/` and `machines/`. Generated `stages/*.lock` files are not in it. |
| `commit` | The 40 hex commit, or `null` when `--commit` was not given (disk only). |
| `slaude` | The slaude version that built it. |
| `machine` | The machine label, `null` for a sync stage. |
| `defaultPersona` | The persona that is the default, or `null`. |
| `lock` | Hash of `machines/<machine>/slaude.lock`, or `null`. |
| `personas`, `guardrails` | Sorted persona names and guardrail slugs. |
| `files` | One entry per file: `path`, `sha256` and `mode` (`x` for executable, `-` otherwise). |

The output is reproducible: canonical JSON and a byte-order file sort, so the same tree and stage give the same hash on any machine.

### What a running process reports

`/healthz` keeps its three keys and gains a `build` object with `version`, `image` (from `SLAUDE_RUNTIME_IMAGE`, which the pipeline sets), `stage`, `bundle`, `bundle_verified`, `source`, `commit`, `lock` and `revision`. Every field except `version` is null when the thing it names is absent, so a home never built by `slaude bundle` reports only the version. `/metrics` gains the gauge `slaude_build_info{version,bundle,lock} 1` with the first 12 hex characters of each hash, or `none`. `SLAUDE_BUNDLE_VERIFY` is `report` (default), `enforce` or `off`: at boot the listed files are recomputed against `.bundle.json`, and `enforce` refuses to start on a mismatch.

## The stage lock

`stages/<stage>.lock` records what a stage runs, as a digest and not a tag. A tag is a packaging detail of your pipeline and does not exist in sync mode. It is written only by `slaude bundle --record` (for a stage with no `promotesFrom`) and `slaude promote`. Canonical JSON, version 1:

```json
{ "version": 1, "stage": "uat", "mode": "disk", "commit": "<40 hex>",
  "source": "sha256:...", "bundle": "sha256:...", "lock": "sha256:... or null",
  "runtime": { "version": "0.46.0", "image": "registry.example/slaude@sha256:... or null" },
  "boxes": {},
  "promotedFrom": null }
```

| Field | Meaning |
|---|---|
| `stage`, `mode` | As in `.bundle.json`. |
| `commit` | The commit the stage was recorded from (required, 40 hex). |
| `source` | The stage-independent source hash. |
| `bundle` | The bundle hash (`.bundle.json` `hash`). |
| `lock` | Hash of the machine's `slaude.lock`, or `null`. |
| `runtime.version` | The slaude version that recorded it. |
| `runtime.image` | The `--runtime <image@sha256:...>` the pipeline passed, or `null`. |
| `boxes` | Box name to `repository@sha256:...`, sorted by name; `{}` for a stage without boxes. |
| `promotedFrom` | `null`, or `{ "stage": ..., "bundle": ... }` for the stage a promotion came from. |

Because git holds the lock, git says what is running per stage, and reverting a commit that changed a lock is a complete record of a rollback.

## Promotion

`slaude promote uat prod [<repo>]` writes `stages/prod.lock` from `stages/uat.lock` and prints the `git add` line (it does not run git). It refuses (exit 1) unless the stage `prod` declares `promotesFrom: uat` (a usage error, exit 2), unless `stages/uat.lock` exists, and unless the working tree's `source` hash equals the one UAT ran, so prod can take only what an earlier stage ran. The message names the commit to check out. It builds the target stage's bundle to compute its hash, and writes the earlier lock's `commit`, `source`, `runtime` and `boxes` unchanged with the new bundle hash and `promotedFrom`. Equality is on the stage-independent `source` (which covers the machine's plugin lock, so a different lock is a different source) and not on the bundle hash, because a stage with patches legitimately has a different one. `--dry-run` writes nothing and prints what it would record.

With `--verify <url>` it first asks the live earlier stage on `/healthz` and refuses unless that process equals the earlier stage's own lock (the same comparison as `slaude status`). An unreachable url is exit 3, whatever the tree says.

## Drift

`slaude status [<repo>] --stage <s> --url <base>` reads `<base>/healthz` and compares its `build` object with `stages/<s>.lock`; `--home <dir>` reads the home's `.bundle.json` and `slaude.lock` instead. The stage defaults to the one the process reports. It compares the version always, the image when both sides report one (`--strict` also fails when either is missing), the bundle hash (for a sync stage, the gateway's revision against the lock's commit), the plugin lock, and, for a disk stage, the source and commit when the process reports them. With `--home` it also checks each plugin and skill of the home's `slaude.lock` against the install receipt, reporting each as `ok`, `missing`, `modified` (another commit, or a directory that changed since install) or `unlocked` (installed but not in the lock). Any non-ok result is exit 1. `--json` prints the same result as JSON. A stage with no lock is exit 2, and the message says to run `bundle --record` first.

For a box stage, `--box-digests <file|->` compares the lock's `boxes` with a file (or standard input) holding the output of `slaude box digests --in-use` on the gateway host: one `<repository>@sha256:<digest>` per line. A locked digest the gateway does not hold is drift (exit 1). A digest the gateway holds that the lock lacks is printed as a note, because an older version that a session still pins is expected, and fails only with `--strict`. An empty file means the gateway holds nothing. A malformed line exits 2 and names the line number. `slaude promote <from> <to> --verify <url> --box-digests <file|->` applies the same comparison to the live earlier stage.

## Rollback

- **Disk mode:** revert the commit that changed `stages/<stage>.lock`, rebuild the bundle with `slaude bundle ... --verify-lock` (it fails unless the tree matches the reverted lock), build the image, and deliver again. `slaude status` then confirms the process runs what the lock says.
- **Sync mode:** a gateway refuses a sync whose `committedAt` is older than the live revision (409), which is the right default. To go back on purpose, build the older commit's payload (`slaude bundle <repo> --stage <s> --commit <older sha> --committed-at <that commit's time>`) and deliver it with two switches both on: `SLAUDE_DEPLOY_ALLOW_OLDER=on` on the gateway (default off) and `?allowOlder=1` on the request. With only one of them the refusal is unchanged. An accepted step back writes the audit row `persona.sync.rollback` (both revisions) in the same transaction as the change, and the live revision then reads as the older one. Turn the switch off again afterwards. The full procedure is in the [Rollback runbook](rollback.md#pinning-an-older-revision-in-sync-mode).

Image and release rollback are covered in the [Rollback runbook](rollback.md).

## An agent.yaml on disk

A deployment that keeps its personas in `$SLAUDE_HOME` (no sync), which is also what a disk-mode bundle produces, can use the same
file. `$SLAUDE_HOME/agent.yaml` defines the default persona and
`personas/<name>/agent.yaml` a named one. It compiles with the same parser as a
synced file, so nothing about the persona goes through extraction: access,
mandates, skills and proactive settings are read from the file as written.

```sh
SLAUDE_HOME=/path/to/home slaude personas migrate default
SLAUDE_HOME=/path/to/home slaude personas migrate sam --out ./migrated
```

`migrate` turns a SOUL.md persona into an agent.yaml beside it and moves SOUL.md
to `SOUL.md.pre-agent-yaml`, because the loader refuses both together. With
`--out <dir>` it writes a copy under `<dir>` and touches nothing else (use it to
migrate a copy that lives in a repository). `--keep-soul` leaves SOUL.md where it
is. It never overwrites an agent.yaml, and if SOUL.md cannot be moved it removes the file it wrote.

What it does so the persona behaves as before:

- A SOUL.md persona inherits the access fields it leaves out (managers,
  channel lists, approvers) from the default persona. An agent.yaml persona
  inherits nothing, so migration writes the inherited values into the file.
- The global `## Proactive` section becomes the `proactive` key (`read`,
  `watch`, `quietHours`, `maxPerDay`, `enabled`). `Wake`, `Highest` and `Cooldown`
  have no key, and dropping them would loosen the persona, so a soul that sets
  one is refused unless you pass `--allow-loss`.
- A named persona that lists its own trusted or public channels is warned: a
  SOUL.md persona's knowledge scope and trust classes came from the default
  persona's lists, an agent.yaml persona's come from its own. Access added at
  runtime with `/soul` is not in the file; only what the soul text says is written.
- Before writing, it compiles the file and compares access, mandates and
  proactive settings with what the soul read. A difference stops the migration
  with the field named, and nothing is written.
- It refuses a soul that holds a secret-shaped value. A persona's Slack user
  token stays in `config.json` (or a `${PERSONA_*}` placeholder in the file), which may sit beside the file along with `mcp.json` when the file sets no `mcp`.

A file on disk may set `model`, `mcp`, `runsOn` and `userToken`:

- `model` is the persona's default model (it wins over `SLAUDE_MODEL` for that
  persona). A file that omits it behaves as before.
- `mcp` (a `.mcp.json`-shaped object) is used in place of
  `personas/<name>/mcp.json`; setting both is refused. For the default persona it
  is merged with the machine-level `$SLAUDE_HOME/.mcp.json`, and a server name in
  both is refused. `${VAR}` placeholders expand as they do in `.mcp.json` (gateway-only variables, `PERSONA_*` included, stay as written).
- `runsOn` is accepted and ignored (a persona on disk has no node label); boot
  prints a warning.
- `userToken` must be a single `${PERSONA_*}` placeholder, read from the process
  environment at boot. A literal token is refused, an unset variable is named, and
  a token set in both `agent.yaml` and `config.json` is refused. The default
  persona does not post as a user, so it cannot set one.

`provider`, `memory.kbSources` and `memory.background` are still refused: the
process refuses to start and says where each one lives instead (the environment,
or the installed knowledge bases). The Slack id may stay in `config.json`.
A malformed file stops
the process at boot with the persona and key named, because skipping the persona
would let its name fall through to the default persona. A `SOUL.md` with no
`agent.yaml` beside it stops the gateway and mono at boot (a managed tenant is
unaffected: its personas come from the database), and the message names
`personas migrate`. A fresh home gets a starter `agent.yaml`.

## Starting a repository: `slaude init`

```sh
slaude init agents --mode disk --stages uat,prod --ci github
```

It writes `slaude.yaml`, a starter persona that includes a shared conduct fragment, `fragments/conduct.md`, a machine with its lock (disk mode only, `machines/main/`), `stages/README.md` with the first steps, a `.gitignore` line for bundle output and a CI file (`.github/workflows/agents.yml`, a Bitbucket Pipelines file, or none). It refuses a directory that already has a `slaude.yaml`, never overwrites a file, and takes `--mode disk` and `--stages uat,prod` as defaults. The starter persona leaves its manager and mandate for you, so `slaude check` fails until you fill them in. The CI file runs from a slaude image pinned to the release that wrote it (pin it to the digest you have tested): `check`, `bundle --verify-lock` for every stage, a deliver job per stage, a `status` drift gate after delivery and a manual `promote` job per later stage.

The first steps, as `stages/README.md` lists them: fill in the persona and run `slaude check`; record the first stage once with `slaude bundle . --stage uat --record --commit <sha>` and commit `stages/uat.lock`; from then on the pipeline verifies the lock; later stages take theirs with `slaude promote`.

## Adopting it in an existing deploy repository

1. **Restructure to the tree.** Add `slaude.yaml` (or start from `slaude init` in a scratch directory and copy it), move agents to `personas/<name>/agent.yaml`, guardrails to `guardrails/`, plugin manifests to `machines/<label>/`. An adopter that already has `boxes/` keeps it.
2. **Convert any SOUL.md-only agent.** Run `slaude personas migrate <name|default>` against a copy (use `--out <dir>` to write into the repository). It turns a SOUL.md persona into an `agent.yaml`, writes inherited access into the file, and compares the compiled result before writing. Details are under [An agent.yaml on disk](#an-agentyaml-on-disk).
3. **Replace copied conduct text** with a fragment in `fragments/` and a `soulInclude` entry, so it stops drifting between agents.
4. **Pin plugins.** Run `slaude lock <repo>` for each machine and commit the version 2 lock. Add `track: <ref>` to knowledge sources.
5. **Move the pipeline** to `check`, `bundle --verify-lock`, build, `promote`, `status`. Record each first stage once with `bundle --record`.
6. **Stop the habits this replaces:** copying conduct text between agents, tags that exist only as pipeline parameters, `main` refs for plugin code, installing unpinned tools at image build, stage-specific URLs in a shared `mcp.json`, and running forks without an exit date.

## Not verified

Whether a merge patch over `access` is safe for approver lists in every case (lists are replaced whole, so a stage that lists approvers lists all of them), how a mono process on Postgres behaves with panel-managed personas next to a bundle (a bundle in the home of a managed tenant is not read for personas), and whether shared environments work in mono at all (the gate refuses them for a disk stage, so nothing depends on it).

## Known limits

- A `${PERSONA_*}` placeholder does not expand in the `mcp` of an on-disk `agent.yaml`: it stays as written, because those variables belong to the gateway.
- The gateway runtime bundle for a persona that came from disk still ignores the file's `mcp` and `model`; they apply to a mono process reading the file.
- `provider` stays refused in an on-disk `agent.yaml`.
