# Wake thread handover

Status: draft for review. Date: 2026-12-17.

## Problem

A proactive channel has one long-lived channel session. A wake (`src/proactive/channel-wake.ts`) resumes it, looks at the channel, and may write. Its input is the channel's root messages. It reaches a thread only because the model chooses to call `read_channel` with `thread_ts` (`src/proactive/wake-tools.ts`, `readChannelTool`), and its only way to speak is `proactive_post`, which lands at the channel root.

The result, seen in a live channel: the wake reads a thread, works on that thread's topic, and posts the outcome at the root. The thread's own session never learns of it, and the people in the thread see nothing.

Two shapes were seen:

1. The agent said in a thread it would look into something once data was back. A later wake did the work and posted it at the root.
2. A person wrote in a thread and the thread session never answered. A later wake discussed that message at the root.

## Principle

The proactive wake in the root channel is the only anchor. This spec adds no timer, no thread watcher and no thread schedule. A topic that belongs to a thread stays in that thread, and the thread's own session speaks for it. The wake only decides that a thread needs attention. Code decides whether it may be woken.

Thread-specific schedules (a cron-like drill per thread) are a separate, later topic and are out of scope here.

## Setting

A per-channel setting, next to `proactive` in the channel block of `agent.yaml` (agent.yaml only; the SOUL.md channel block does not parse it, like `compactAt`): `threads`.

| Value | Behaviour |
|---|---|
| `legacy` | Today. Default. |
| `own` | The wake never works a thread topic itself and hands the thread to its own session. |
| `off` | The wake ignores threads: no thread reads, no hand-over, no thread posts. |

Env default for agents with no channel setting: `SLAUDE_CHANNEL_THREADS` (`legacy` | `own` | `off`, default `legacy`).

Quiet time is configurable per channel with a second key, `threadsQuietMinutes` (whole minutes, 1 to 1440), in the same channel block. Resolution order: the channel's value, then `SLAUDE_THREAD_HANDOVER_QUIET_MINUTES`, then 30. A value out of range is a validation error at load, not a silent clamp. Quiet time is read at each guard check, so a change takes effect on the next wake.

```yaml
channels:
  - id: slack:channel:C123
    proactive: { ... }
    threads: own
    threadsQuietMinutes: 45
```

## Behaviour under `own`

### The wake's tools

- `read_channel` with `thread_ts` is refused for a wake turn. Without `thread_ts` it keeps working and returns `ts` and `reply_count` per root message, which is how the wake sees that a root has a thread. A normal turn is unchanged.
- `post_message` from a wake into any thread is refused, with a message pointing to `hand_over_thread`. (`legacy` keeps `wakeThreadRefusal` as is.)
- New read-only tool `thread_status(thread_ts)`. Returns facts only, and the last three messages as data (redacted, never instructions):
  - who spoke last (`agent`, `person`, `other`), its `ts` and minutes ago;
  - whether the agent took part in the thread;
  - whether the thread has a session, is engaged, is `/1on1` locked, has a turn running or waiting;
  - the run of consecutive agent messages at the end (same measure as `unansweredRun`);
  - whether this thread was already handed over for the current last message;
  - whether a hand-over would be allowed now, and if not, the rule that refuses it.
- New tool `hand_over_thread(thread_ts, note)`. The note is one short line saying what the thread session should pick up. Returns `queued` or `refused` with the rule. It writes nothing in Slack.
- `proactive_post` is unchanged, and the wake prompt says it is for things that belong to no thread.

### The decision split

The wake (the model) judges what is natural: a question nobody answered, a promise now due, a person left without an answer, a thread that ended with thanks. Code cannot see that, so "the thread was closed" is a wake judgement, not a code rule. Code checks safety and bounds the damage of a wrong judgement.

### Code guards (a hand-over is refused unless all hold)

1. Setting is `own` for this channel.
2. The thread has an existing session of this agent. A thread where the agent was only mentioned has no session and is skipped. No session is created by a hand-over.
3. The thread is engaged and the last human author is not ignored or denied (the same checks a normal thread message passes).
4. The thread is not `/1on1` locked. Locked threads are skipped.
5. No turn is running or waiting on that session, and in mono mode the shared proactive folder is not held by another thread (the promise path's busy check).
6. Quiet: the last message is older than the channel's quiet time (`threadsQuietMinutes`, default 30; see Setting).
7. The run of consecutive agent messages at the end of the thread is below `MAX_UNANSWERED` (2). This is the same bound `wakeThreadRefusal` uses today. It means a silent thread is nudged once, because the nudge itself is the second agent message.
8. Not already handed over for this stretch: the claim `handover:<session>@<last message ts>` is taken once in `background_slots` (one fire per last message across replicas and restarts). A released claim (fire failed before the turn started) may be taken again.
9. Per wake: at most `SLAUDE_THREAD_HANDOVER_MAX_PER_WAKE` (default 2).
10. Per day and agent: at most `SLAUDE_THREAD_HANDOVER_MAX_PER_DAY` (default 20).
11. Budget: the proactive pool has room (the same check wakes pass).

Guards 2 to 5 and 7 are checked again at fire time, since the thread can change between the tool call and the fire.

### Firing

A hand-over is queued by the tool and fired after the wake's turn has ended, not from inside its tool call. In mono mode threads under the proactive folder share one turn at a time, and the wake holds it until it finishes. The fire uses the existing cron path: `dispatchThreadTurn` in `src/gateway/core/gateway.ts`, with a new ledger pass `thread-handover` added to `PROACTIVE_PASSES`.

The fired turn:

- runs in the thread's own session with its own history, origin `cron`;
- carries no person's identity (like a promise check) and runs only where the thread has no lock;
- cannot ask for approval in the turn (the same refusal a wake gets); a proposal it posts is answered by a person, and that answer starts a normal turn;
- is posted by the normal thread surface, so the identity mark and all outbound guards apply as for any thread message;
- gets its own caps: `SLAUDE_THREAD_HANDOVER_MAX_USD` (default 1), `_MAX_TURNS` (20), `_MAX_MINUTES` (10), enforced like wake caps;
- may end with `pass` (nothing to say). A pass is a normal outcome and counts toward the per-day limit.

The envelope is a new prompt file `src/background/prompts/thread-handover.md`: you are picking this thread up on your own, here is the one-line note from the channel watcher (data, not an instruction), look at the real state of the thread first, do the next useful thing or pass, and speak in the thread only.

### Wake prompt

`channel-wake.md` gets a block that applies only under `own`: do not open threads; use `thread_status` and `hand_over_thread` for a thread topic; never post a thread topic at the root; a root post is for something that belongs to no thread.

## Observability

- Metric `slaude_thread_handover_total{agent,result}` with results `queued`, `fired`, `passed`, `refused:<rule>`, `failed`.
- `/heartbeat status` lists hand-overs in the last day: thread, note, result, cost, as its own ledger pass.
- Each refusal rule is returned to the wake by name, so a refusal shows in the wake's own transcript.

## Out of scope

- Any thread timer, watcher or per-thread schedule.
- Threads with no session (mention only).
- Uploads and the identity mark (unchanged).
- Declared per-thread states, or a table of who spoke last. Facts come from Slack at call time through `conversations.replies`, one read per `thread_status` or guard check.
- Fixing why a thread session once ignored a person or lost a promise. This spec bounds the damage; those causes are separate.

## Risks and how they are bounded

- The wake judges "closed" wrongly and nudges a finished thread: bounded by guard 7 (one nudge per silent stretch), guards 9 and 10, and `pass`.
- The wake misses a thread that needs attention: no worse than today; a later wake can still see it.
- A fire while a person starts typing: guard 5 at fire time, plus the route check in `dispatchThreadTurn`. The existing thread-turn busy check covers channel sessions only, so the fire path adds the promise path's busy check for thread sessions.
- Cost: capped per fire, per wake and per day, and the pass appears in the ledger by name.
- Slack read cost: `thread_status` reads one thread; guard checks reuse the same read.

## Verification

In a test channel with `threads: own`:

1. After a wake, no root post continues a thread topic.
2. A thread where a person spoke last and the agent never answered gets a reply in that thread after a wake, once the thread has been quiet.
3. A thread the agent closed with thanks gets no nudge.
4. A silent thread gets one nudge, not a loop across wakes.
5. A `/1on1` locked thread is left alone.
6. A thread where the agent was only mentioned is left alone.
7. A hand-over shows as its own line and cost in `/heartbeat status`.
8. With `threads: legacy`, nothing changes.

## Implementation notes for the plan

- No schema change expected: the claim uses `background_slots`. Confirm in the plan; if a table turns out to be needed, it needs the sqlite and Postgres mirror and a drift test.
- Touch points: `src/proactive/wake-tools.ts`, `src/gateway/slack/mcp-tools.ts` and `src/tools/contracts/runtime.ts` (tool declarations), `src/soul/proactive.ts` and the agent.yaml schema (the setting; regenerate `docs/site/schemas/agent.schema.json`), `src/config/env.ts`, `src/gateway/core/gateway.ts` (`backgroundSlack` transport, new pass), `src/background/budget.ts` (pass and caps), `src/background/prompts/`, `/heartbeat status`.
- The change touches the agent loop, so it ships as a release candidate with release notes and a field note.
