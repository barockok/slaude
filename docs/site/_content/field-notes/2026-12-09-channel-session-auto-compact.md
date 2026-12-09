---
title: "Channel session auto-compaction: a wake paid for the whole channel, every time"
date: 2026-12-09
---

# Channel session auto-compaction

**Date:** 2026-12-09
**Status:** shipped in `v0.46.0-rc.51`, off by default. Spec:
`docs/superpowers/specs/2026-12-09-channel-session-auto-compact.md`. Guide:
[Channel sessions](../guides/channel-sessions.md).

## Problem

A channel session records every root message of its channel. A message that starts no turn goes
through the suppress path: it lands in the transcript and no model runs. A disengaged thread uses
the same path and was never a problem, because a thread ends. A proactive channel does not. Each
wake is a new process that resumes the whole transcript under a per-run cap, so in a busy channel
wakes ended as `stopped-budget`, backed off, and the manager was told to run `/new`.

## What was measured

Against the real CLI, one model, a synthetic transcript of recorded messages (60.7k tokens, and
149.3k in brackets). Costs are the CLI's own estimate.

| Call | Cost USD | Cache-read share |
|---|---|---|
| Cold read of the backlog (a wake before this change) | 0.275 (0.615) | 0 |
| Second boot seconds later, same options | 0.019 | 0.95 |
| Second boot, one changing line in the system prompt | 0.246 | 0 |
| The same changing text at the end of the user message | 0.007 | 1.00 |
| `/compact` warm | 0.062 (0.049) | 0.97 |
| `/compact` cold | 0.190 (0.329) | 0 |
| Cold read after compaction | 0.017 (0.016) | |

- `/compact <instructions>` works on a resumed headless session, and recorded entries reach the
  summary: an unanswered question with who asked, a decision, a number, and a false approval line,
  kept as a statement by its author and not as an approval.
- A compaction's result reports zero `usage`. Its numbers are only in `modelUsage`, which is
  cumulative per process. A ledger run priced from `usage` would have recorded cost 0.
- `maxBudgetUsd` does not stop a compaction: a 0.02 cap let a 0.16 run finish. What bounds a run's
  cost is the size it reads, so the hard threshold is the cap, with a time limit for a run that hangs.
- The fixture measured 2.25 characters per token, not 4. Channel text is dense in ids and tags, so
  the size estimate learns a ratio per session.
- The CLI's own `pre_tokens` is wrong on a cold session (about half the real size).

## What differed between boots

Four boots of one channel session (normal, wake, normal, wake), the first request of each recorded
by a proxy in front of the mock model:

- **Tools: identical.** A wake and a normal boot pass different `disallowedTools`, but only MCP
  tool ids differ, and the CLI keeps a disallowed in-process MCP tool in the request (the
  2026-11-10 note saw the same). A different set of built-in tools does change the request.
- **System prompt: different at every boot, from one cause.** `<memory-context>`, the session's
  own recent turns, fetched at each boot. It sits inside the cached part, so a boot whose block
  has changed is a full cache miss, whatever the time since the last one. The block changes
  whenever a turn was recorded since the last boot. In a fast test sequence it is sometimes
  still empty at the next boot, so the integration case asserts the difference only with a fake
  memory provider.
- **Messages:** the recorded transcript is a strict prefix of the next boot's first request.

## What shipped

- **An estimate** per channel session: the last exact input size plus the characters recorded
  since, over a learned ratio. Checked after a recording, after a result, and before a wake.
- **Two thresholds.** Soft (60k by default) acts only right after a result, when the compaction's
  own read is a cache read. Hard (120k) acts at any point, and a wake that is due waits for it.
- **The run** is a turn in the channel's own session whose input is `/compact` plus fixed keep and
  drop instructions, on a silent held route as a wake has. Its own ledger pass, `channel-compact`,
  in the proactive pool, never paid from a wake's cap.
- **Cost** per run in the ledger, per channel as a running sum and a count, in metrics, and in
  `/heartbeat status`.
- **A stable prefix** (`SLAUDE_CHANNEL_STABLE_PREFIX`): a resumed channel session leaves the
  boot-time memory block out of the system prompt. Its transcript already holds those turns.

## Mistakes and surprises

- The plan had a soft decision start the compaction at the result. At that moment the result's own
  turn still counts as running, so every start would have been refused as busy. The start now
  waits up to a minute for the turn to end.
- The first design replaced the recording with a gateway ledger and a code-built brief. The
  recording was not the problem; the missing bound was. A thread has one by ending.
- The plan expected to unify the tool list of the two boot kinds. The measurement showed nothing
  to unify. Measure the request before changing what builds it.
- A coverage check read 18% on a fully tested change: the Postgres-only coverage step imports the
  new modules without calling them, and Bun's lcov lists an uncalled function's continuation lines
  as missed, lines the main report does not list at all. The new modules' tests now run in that
  step too.

## Open

- Not run through a gateway with nodes, and not against a real brain memory provider.
- A compaction still reads every message once, so its cost follows the channel's volume. If that
  is too much: keep unmentioned root messages out of the transcript and give a wake a brief of
  fixed size (spec section 9).
- A wake does not see thread replies.
- A run that outlives its time limit releases the route, but its ledger run is closed only by the
  stale sweep after an hour, and no new compaction starts for that channel until then.
- Cache behaviour of other providers behind `ANTHROPIC_BASE_URL` is not measured.
