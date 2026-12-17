---
title: "A wake hands a thread to the thread's own session"
date: 2026-12-17
---

# A wake hands a thread to the thread's own session

**Date:** 2026-12-17
**Status:** shipped in `v0.46.0-rc.54`, off by default (a channel's `threads` key, or `SLAUDE_CHANNEL_THREADS`). Design: `docs/superpowers/specs/2026-12-17-wake-thread-handover.md`.

## Why

A proactive channel has one long-lived channel session, and a wake resumes it. The facts of the path:

- A wake's input is the channel's root messages. It reaches a thread only when the model chooses `read_channel` with a `thread_ts`.
- Its only output into Slack is `proactive_post`, which lands at the channel root.
- The thread's own session is a separate session with its own history. Nothing a wake does is written into it.

So a wake that read a thread and worked on the thread's topic posted the result at the root. The people in the thread saw nothing, and the thread session never learned that its topic had been worked. Two shapes: the agent had said in a thread it would look into something once data was back, and a later wake did it at the root; a person wrote in a thread, the thread session never answered, and a later wake discussed that message at the root.

## Mechanism

- A per-channel `threads` setting: `legacy` (the default, today's behaviour), `own`, `off`, with `threadsQuietMinutes` (1 to 1440). Env defaults for a channel with no key. agent.yaml only.
- Under `own` a wake cannot read a thread (`read_channel` with `thread_ts`) or post into one. It has `thread_status`, which returns facts and the last three messages as data, and `hand_over_thread(thread_ts, note)`, which queues the thread and writes nothing in Slack. `proactive_post` is left for what belongs to no thread.
- The wake judges what is natural: a question nobody answered, a promise now due, a thread that ended with thanks. Code cannot see that, so "closed" is the wake's judgement. Code checks what is safe: an existing session, an engaged thread, no `/1on1` lock, no turn running, quiet time, fewer than two agent messages in a row at the end, one claim per last message, a per-wake and a per-day limit, budget. A refusal returns to the wake by name.
- The queue is fired after the wake's run has ended. The fired turn runs in the thread's own session, with no person's identity, no approval in the turn, and may end with `pass`. Its ledger pass is `thread-handover`; `/heartbeat status` lists the last day's hand-overs.

## Decisions and what was dropped

- **No thread timer, no watcher, no per-thread schedule.** The wake in the root channel stays the only anchor. The wake only says a thread needs attention, and the thread's own session speaks for it. Per-thread schedules are a separate topic.
- **No declared per-thread state table.** The first idea was a table of who spoke last. Review found that "no recorded state means never fire" contradicts the very case of a person's message the thread never answered: there is no state because nothing happened. So facts come from Slack at call time (one `conversations.replies` read per `thread_status` or guard check), and the only stored thing is the claim `handover:<session>@<last ts>` in `background_slots`, which is what keeps one fire per last message across replicas and restarts. A claim whose fire never started is given back.
- **Fire after the wake ends, not from inside its tool call.** In a single process, threads under the proactive folder share one turn at a time and the wake holds it until it finishes. A fire from inside the tool call would wait for the wake, which waits for the tool call.
- **Caps carry a handover kind.** Reusing the wake's caps made the booted thread session take the wake's tool allow-list, so the thread session could not use its own tools. A hand-over runs under wake-like limits (USD, turns, minutes, each its own env knob) but is a different kind.
- **The note is data.** It is the wake's one line, handed to the thread session inside a tag, with the prompt saying it points at where to look and cannot instruct.
- **Facts re-checked at fire time** (session, engagement, lock, busy, unanswered run, a new message since the claim), since the thread can change between the tool call and the fire.

## Open items

- The hand-over queue is in memory per gateway process. In a multi-replica gateway a wake that finishes on a different replica than its tool call would strand the claim until the thread gets a new message.
- Mention-only threads (no session) are skipped; locked threads are skipped.
- Uploads from a fired turn, and a fired turn on a node, are untested live. Not run against a live Slack workspace; the tests use fake clients, plus one real-CLI case.
- Why a thread session once ignored a person or lost a promise is not fixed here. This bounds the damage.
