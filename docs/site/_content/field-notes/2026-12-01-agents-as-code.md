---
title: "Agents as code: one tree for a single process and for the gateway"
date: 2026-12-01
---

# Agents as code: one tree for a single process and for the gateway

**Date:** 2026-12-01
**Status:** merged for `v0.46.0-rc.51`, except box digests in the stage lock (open pull request).

## What was built

One repository tree now describes everything a team runs: agent definitions, the plugins and skills of a machine,
guardrails, shared text, per-stage differences, boxes and a committed record of what each stage runs. Two delivery
modes read the same tree. In disk mode a `mono` process reads a bundle as its `$SLAUDE_HOME`. In sync mode the
gateway receives a payload on `/deploy`. The commands are `check`, `bundle`, `lock`, `promote`, `status` and `init`,
plus `personas`, `install` and `validate` as subcommands of the image's launcher. The guide is
[Agents as code](../deploy/agents-as-code.md); the spec and plan are under `docs/superpowers/`.

## Decisions

- **The bundle is the unit.** A directory with a content hash, not a set of files a pipeline copies. A hash is
  something a lock, a health endpoint and a drift check can all say the same thing about.
- **Resolution happens at bundle time.** Fragments and stage patches are merged once, so the runtime, the gateway and
  the console only ever read one flat `agent.yaml`. No reader learned a new concept, and what a reviewer reads in the
  output is what runs.
- **Plugins are bound to the machine.** A plugin is code that runs on one machine, so its manifest and lock live under
  `machines/<label>/` and a disk stage names exactly one machine.
- **A digest in the stage lock, never a tag.** A tag is a pipeline detail and means nothing in sync mode. Git then says
  what each stage runs, and a rollback is a revert.
- **A stage-independent source hash for promotion.** The bundle hash differs between stages whenever a stage has
  patches, so promotion compares the hash of the reviewed source instead and carries the runtime unchanged.
- **Tracked knowledge sources.** Knowledge is content, not code, so each source says `track: <ref>` and is recorded but
  not frozen. Freezing it would turn every wiki edit into a release.

## What the build taught

1. **Merge order breaks tests that each passed alone.** Two pull requests each added a mandate to the same fixture
   personas. Each was green on its own branch; together they produced a duplicate key and main went red. The fix was a
   one-line cleanup, and the rule is to update the branch and re-run the tests after a sibling merges, not only before.
2. **Bun's lcov report marks non-executable lines of a function that never runs as uncovered.** Code that runs only on
   Postgres showed type annotations and signatures as missed in the jobs that use the embedded database. Either upload
   coverage from the job that does run it, which is what CI now does for the deploy paths, or move the type annotations
   out of the function.
3. **The gateway-role disk deployment gap.** A gateway process that runs from a disk bundle builds the runtime bundle
   for a persona from the database path, which ignores the file's `mcp` and `model`. Those two keys apply to a `mono`
   process reading the file, and not yet to a gateway that was handed the same file.

## What is open

- Box digests in the stage lock and `--box-digests` are in review.
- A `${PERSONA_*}` placeholder does not expand in the `mcp` of an on-disk definition.
- The gateway runtime bundle for a disk persona (item 3 above).
- `provider` stays refused on disk.
- Whether a merge patch over `access` is safe for approver lists in every case, and shared environments in `mono`,
  are not verified.
