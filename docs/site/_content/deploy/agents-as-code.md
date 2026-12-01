---
title: Agents as code
description: Manage agents from one git repository tree, delivered to a single process (disk mode) or to a gateway (sync mode): the bundle, stages, fragments, stage patches, machines and locks, guardrails, boxes, promotion, drift, rollback and adoption.
---

# Agents as code

One repository tree holds everything a team needs to run its agents: the agent definitions, the plugins and skills a machine runs, guardrails, shared text, the differences between stages, the boxes a stage enables, and a record of what each stage runs. The same tree is delivered in one of two ways:

- **Disk mode.** A single `mono` process reads a **bundle**, a directory the build step produces, as its `$SLAUDE_HOME`. Nothing is synced: the files are baked into an image or mounted, and slaude does not care which.
- **Sync mode.** A **gateway** takes the content on `/deploy` and stores it in Postgres. This is the older [personas as code](personas-as-code.md) flow, and it stays the reference for the endpoint itself.

Either way, what a person reviews is what runs. Shared text and stage differences are resolved once, at bundle time, so the runtime, the gateway and the console only ever see one flat `agent.yaml`.

> **Status of the commands on this page.** Each command carries a status note.
> *Available* means it is on `main` and behaves as written. *In review* means
> the pull request is open and not merged, so the command does not exist in a
> release yet. *Planned* means nothing is built yet. Do not script against a
> command that is not marked available.
>
> | Command or feature | Status |
> |---|---|
> | `slaude personas`, `slaude install`, `slaude validate`, `slaude lock`, `install --frozen` | Available |
> | `soulInclude` fragments, stage patches (library, run by `slaude bundle`) | Available |
> | Build info on `/healthz` and `slaude_build_info`, `SLAUDE_DEFAULT_PERSONA`, `SLAUDE_GUARDRAIL_STATE_DIR`, boot guardrail import | Available |
> | `model`, `mcp`, `runsOn` and a `userToken` placeholder in an on-disk `agent.yaml` | Available |
> | `slaude check` | Available |
> | `slaude bundle` | Available (`--record` and `--verify-lock`: in review, #285) |
> | `slaude promote`, `slaude status`, `slaude init`, CI templates | Planned |
> | Sync-mode bundle, rollback to an older revision, box rules in `check`, box digests in the stage lock, plugin drift in `status` | Planned |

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
boxes/<name>/stages/<stage>.yaml         authored: a strict merge patch over box.yaml (planned)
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

The file's JSON Schema is published at `https://barockok.github.io/slaude/schemas/layout.schema.json`. A repository without `slaude.yaml` is refused with `no slaude.yaml in <repo>; run slaude init`. `slaude init` is planned (see the status table), so until it lands you write the file by hand.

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

Status: the resolver is available on `main` and runs when `slaude bundle` runs. `slaude bundle` is available.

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

Status: the patch resolver is available on `main` and runs when `slaude bundle` runs.

## Machines and locks

A mono process is one machine. `machines/<label>/slaude.json` declares the plugins, skills and knowledge sources that machine runs, and `machines/<label>/mcp.json` its stdio MCP servers. This matches [Plugins on nodes](plugins.md): plugins are installed when the image is built, and boot only checks.

`slaude lock <repo> [--machine <label>] [--update [<id>]] [--check]` resolves each plugin and skill ref to a commit SHA and writes `machines/<label>/slaude.lock` (version 2). It installs nothing. Without `--update` an entry the lock already pins is kept, and `--check` writes nothing and exits 1 when the lock does not satisfy the manifest. `slaude install --frozen` then checks out each locked commit, verifies `git rev-parse HEAD` and exits 3 on any difference. A version 1 lock keeps the old behaviour with a warning. Knowledge sources are content, not code: each carries an explicit `track: <ref>` that is recorded but not frozen. The full text is in [Plugins on nodes](plugins.md). Status: available.

## Guardrails

`guardrails/<slug>/GUARDRAIL.md` folders are authored in the tree and copied into the bundle as written. In disk mode a mono boot imports the bundle's `guardrails/` folder when `$SLAUDE_HOME/.bundle.json` and the folder both exist. The bundle is the whole set: a `file` guardrail it lacks, such as one imported by hand, is pruned, and `git` and console guardrails are never touched. A failure stops the boot, and an unchanged set writes nothing. `SLAUDE_BUNDLE_GUARDRAILS=off` skips the import.

Runtime state (the signing key and the high-water mark) must stay outside the source folder, because a baked or read-only home cannot hold it. Set `SLAUDE_GUARDRAIL_STATE_DIR` to a writable directory on the state volume, or set `SLAUDE_MASTER_KEY`, which writes no key file at all and is the simplest default for a single process. See [Guardrails](../reference/guardrails.md) for the details. Status: available.

## Boxes in the tree

Boxes belong to sync-mode stages: the gateway stores and signs them and nodes run them. `slaude.yaml` says per stage whether boxes are enabled (`boxes: true`). The rules the gate will apply to such a stage are:

- `check` runs `slaude box check` on every box and `personas render --no-push`, and refuses a persona that names a box that does not exist, a box whose `tier` is weaker than the stage's `minBoxTier`, and a `box.yaml` with a secret-shaped value.
- Digests are pinned, never tags. The stage lock records the digest of every box image, so a promotion carries the same image from one stage to the next.
- A stage-only patch `boxes/<name>/stages/<stage>.yaml` may change `egress`, `env`, `resources` and `refresh`, never the image.
- `refresh.force` and its note are authored in `box.yaml`, so moving running sessions to a new image is a commit, not a console action.
- A stage that does not enable boxes carries none: `bundle` refuses a persona that names a box, with a clear message.

Status: planned. Today `slaude box check <dir>` and `slaude personas render . --no-push` exist and are how you gate boxes in CI, as [Boxes](boxes.md#the-gitops-flow) describes. The box rules in `check`, box stage patches and box digests in the stage lock are not built yet.

## The toolchain

| Command | What it does | Status |
|---|---|---|
| `slaude personas render`, `export`, `migrate` | Render the sync payload, export a deployment, convert a SOUL.md persona | Available |
| `slaude install [--update] [--frozen] [--check]` | Install the dependencies a machine declares | Available |
| `slaude lock <repo>` | Pin plugin and skill refs to commit SHAs | Available |
| `slaude validate` | Check every `agent.yaml` under `$SLAUDE_HOME` | Available |
| `slaude guardrails import`, `slaude box check` | Store guardrails, validate boxes | Available |
| `slaude check <repo>` | One offline gate over the whole tree: schema, compile, fragments, stage patches, guardrail parse, lock satisfaction and a secret-shape scan | Available |
| `slaude bundle <repo> --stage <s>` | Resolve fragments and stage patches, validate, and write the hashed output to `.slaude/out/<stage>/` | Available |
| `slaude promote <from> <to> [--verify <url>]` | Write the next stage's lock from the earlier one | Planned |
| `slaude status [--url <base>]` | Compare a live process with its stage lock | Planned |
| `slaude init` | Scaffold `slaude.yaml` and a first stage | Planned |
| CI templates for GitHub Actions and Bitbucket Pipelines | `check`, `bundle`, deliver | Planned |

`slaude personas`, `install` and `validate` are subcommands of the `slaude` launcher in the released image, so a pipeline runs them without a source checkout. Exit codes follow one convention across the new commands: 0 ok, 1 a check failed or a mismatch was found, 2 usage or unreadable input, 3 network or git failure.

## The bundle

Status: available on `main` for disk stages. Sync stages and boxes are planned. This section describes the design the command implements.

`slaude bundle <repo> --stage <s>` resolves the tree for one stage and writes a deterministic directory with a content hash. In disk mode the output (`.slaude/out/<stage>/`) is a `$SLAUDE_HOME` overlay:

```
.bundle.json
agent.yaml                         personas/default, when the stage sets no defaultPersona
personas/<name>/agent.yaml         every other persona
guardrails/<slug>/GUARDRAIL.md     copied as written
slaude.json  slaude.lock           from machines/<machine>/
.mcp.json                          from machines/<machine>/mcp.json
```

Each generated `agent.yaml` begins with a comment saying which source and stage it came from and not to edit it. `.bundle.json` records the stage, the mode, the bundle `hash`, a stage-independent `source` hash, the commit, the slaude version, the machine, the lock hash and the file list. Two hashes matter:

- `hash` says what runs: it covers every output file except `.bundle.json`.
- `source` says what was reviewed and is the same for every stage: it covers `slaude.yaml`, `personas/`, `fragments/`, `guardrails/`, `environments/`, `boxes/` and `machines/`. Generated `stages/*.lock` files are not in it.

The output is reproducible: no timestamp, canonical JSON and a byte-order file sort, so the same tree and stage give the same hash on any machine.

### What a running process reports

This part is available on `main`. `/healthz` keeps its three keys and gains a `build` object with `version`, `image` (from `SLAUDE_RUNTIME_IMAGE`, which the pipeline sets), `stage`, `bundle`, `bundle_verified`, `source`, `commit`, `lock` and `revision`. Every field except `version` is null when the thing it names is absent, so a home never built by `slaude bundle` reports only the version. `/metrics` gains the gauge `slaude_build_info{version,bundle,lock} 1` with the first 12 hex characters of each hash, or `none`. `SLAUDE_BUNDLE_VERIFY` is `report` (default), `enforce` or `off`: at boot the listed files are recomputed against `.bundle.json`, and `enforce` refuses to start on a mismatch.

## The stage lock

Status: written by `slaude bundle --record` and `slaude promote` (in review, #285). The file format below is the design.

`stages/<stage>.lock` records what a stage runs, as a digest and not a tag. A tag is a packaging detail of your pipeline and does not exist in sync mode.

```json
{ "version": 1, "stage": "uat", "mode": "disk", "commit": "<40 hex>",
  "source": "sha256:...", "bundle": "sha256:...", "lock": "sha256:... or null",
  "runtime": { "version": "0.46.0", "image": "registry.example/slaude@sha256:... or null" },
  "boxes": { "ruby-dev": "registry.example/boxes/ruby-dev@sha256:..." },
  "promotedFrom": null }
```

Because git holds the lock, git says what is running per stage, and reverting a commit that changed a lock is a complete record of a rollback.

## Promotion

Status: planned. `slaude promote` is not built yet; this describes the design.

`slaude promote uat prod` writes `stages/prod.lock` from `stages/uat.lock` and prints the `git add` line (it does not run git). It refuses unless the stage `prod` declares `promotesFrom: uat`, unless `stages/uat.lock` exists, and unless the working tree's `source` hash equals the one UAT ran, so prod can take only what an earlier stage ran. Equality is on `source`, the runtime, the box digests and, when both stages use the same machine, the plugin lock. It is not on the bundle hash, because a stage with patches legitimately has a different one. With `--verify <url>` it also asks the live earlier stage on `/healthz` and refuses unless the reported bundle, version and lock equal that stage's own lock.

## Drift

Status: planned. `slaude status` is not built yet. What exists today is the report it will read.

`slaude status` compares a live process's reported build info with its stage lock and exits non-zero on a mismatch. For a mono process it also compares the installed plugins and skills with `slaude.lock`, reporting each as ok, missing, modified or unlocked. For a box stage it compares the digests the gateway holds with those in the lock; `slaude box digests --in-use` already lists them. Today you can read `/healthz` yourself and compare `build.bundle` and `build.version` with the stage lock by hand.

## Rollback

- **Disk mode:** revert the commit that changed the stage lock, rebuild the bundle and image, and deliver again. Status: this follows from the design and needs `slaude bundle` (in review).
- **Sync mode:** the gateway refuses a sync whose `committedAt` is older than the live revision (409). Accepting a pinned older revision is planned: an explicit switch on the gateway, a flag on the request and an audit row. Until then, make a new commit that restores the older content and sync that. Status: planned.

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

## Adopting it in an existing deploy repository

1. **Restructure to the tree.** Add `slaude.yaml`, move agents to `personas/<name>/agent.yaml`, guardrails to `guardrails/`, plugin manifests to `machines/<label>/`. An adopter that already has `boxes/` keeps it.
2. **Convert any SOUL.md-only agent.** Run `slaude personas migrate <name|default>` against a copy (use `--out <dir>` to write into the repository). It turns a SOUL.md persona into an `agent.yaml`, writes inherited access into the file, and compares the compiled result before writing. Details are under [An agent.yaml on disk](#an-agentyaml-on-disk).
3. **Replace copied conduct text** with a fragment in `fragments/` and a `soulInclude` entry, so it stops drifting between agents.
4. **Pin plugins.** Run `slaude lock <repo>` for each machine and commit the version 2 lock. Add `track: <ref>` to knowledge sources.
5. **Move the pipeline** to `check`, `bundle`, build, `promote`. Until `check` and `bundle` are merged, keep `personas render --check`, `slaude box check` and your current build.
6. **Stop the habits this replaces:** copying conduct text between agents, tags that exist only as pipeline parameters, `main` refs for plugin code, installing unpinned tools at image build, stage-specific URLs in a shared `mcp.json`, and running forks without an exit date.

## Not verified

The gateway's stale-revision rule and whether it can roll back to an older revision, whether a merge patch over `access` is safe for approver lists in every case, how a mono process on Postgres behaves with panel-managed personas next to a bundle (a bundle in the home of a managed tenant is not read for personas), and whether shared environments work in mono at all (the gate refuses them for a disk stage, so nothing depends on it).
