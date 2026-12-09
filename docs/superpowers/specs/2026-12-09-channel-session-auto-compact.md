# Channel session auto-compaction

**Date:** 2026-12-09
**Status:** design. Nothing built. Section 8 holds what was measured on 2026-12-09 and what is still open.

## 1. Problem

A channel session (spec 2026-11-10) records every root message of its channel. A message that
does not start a turn is delivered through the suppress path: the `UserPromptSubmit` hook returns
`continue: false`, so the entry lands in the transcript and no model runs.

A disengaged thread uses the same path and has never been a problem. Three things differ:

| | Thread | Proactive channel |
|---|---|---|
| Lifetime | hours or days | never ends, until `/new` |
| Recorded | one topic, after the agent joined | every root message, every topic |
| Who reads the backlog | a person's turn, no per-run cap, once | a wake, on a schedule, under a per-run cap, every time |

Each wake starts its own process and resumes the whole transcript. Wakes are far apart, so the
prompt cache is most likely cold. The cost of a wake is therefore the size of the transcript, and
the transcript only grows. In a busy channel a wake spends its cap (`SLAUDE_WAKE_MAX_USD`) reading
history, ends as `stopped-budget`, backs off, and after three failures the manager is told to run
`/new` (`src/proactive/channel-wake.ts`). The runtime knows the cause and asks a person to fix it.

## 2. Goal

- A wake's input size has an upper bound that does not depend on how busy the channel is.
- The recording mechanism does not change. Threads and channels keep one principle.
- Tidying is never paid from a wake's own cap, and its cost is recorded and visible.
- When the agent is engaged, most of its input is a prompt-cache read. The session's prefix stays
  the same from one call to the next and from one boot to the next (section 6a).

Not goals: making thread replies visible to a wake, replacing the transcript with a ledger, a
code-built brief. Section 9 keeps those as a later phase.

## 3. Design in one paragraph

The gateway keeps an estimate of each channel session's context size. When the estimate crosses a
threshold, at any time, it starts a compaction run: its own ledger pass (`channel-compact`), with
its own cap, that sends `/compact` with fixed instructions to the session and records what it
cost. A wake that is due while the session is over the threshold waits for the compaction first.

## 4. Size estimate

The exact size is known only after a model call: `TokenBudget.snapshot().totalInput`, from the
result message. A recording adds tokens with no model call, so between calls the size is estimated.

- `exact`: `totalInput` of the session's last result, with its time.
- `recorded`: characters of every recording delivered since then, divided by the session's ratio.
- `estimate = exact + recorded`.

The ratio is characters per token, measured for the session: the characters recorded between two
results divided by the growth of `exact` between them. Until one is measured it is 2.5. Channel
text is dense in ids and tags: the experiment's fixture measured 2.25, not the usual 4.

State lives beside the wake state, one row per agent and channel (`channel_wake_state`, new
columns): `ctx_tokens_exact`, `ctx_recorded_chars`, `ctx_measured_at`. The gateway updates
`ctx_recorded_chars` where it delivers a recording, and resets it when a result arrives for the
session (the event follower already carries the usage snapshot in the gateway role). A session
with no result yet has `exact = 0`.

The estimate may be wrong by a wide margin (attachments, envelope text, non-Latin text). That is
acceptable: it decides when to tidy, never what to keep. The run's own result corrects it.

## 5. Trigger

Checked in three places, all on the gateway:

1. after a recording is delivered;
2. after any result on a channel session (a root turn or a wake);
3. before a wake starts (`startChannelWake`).

There are two thresholds. Compaction reads the whole context once, and right after a result that
read is a cache read, so the soft one waits for a warm cache:

- **soft:** at point 2 only (a result just arrived, the cache is warm);
- **hard:** at any of the three points, warm or cold.

Compaction starts when all of these hold:

- `estimate >= soft` at point 2, or `estimate >= hard` at any point;
- no turn and no wake is running on the session, and no compaction run is open for it;
- the last compaction of this channel started more than the minimum gap ago;
- the budget pool has room (section 7).

At point 3, a session over the hard threshold makes the wake return `busy` after the compaction is
started: the channel stays due and the wake runs on the next scheduler tick, on the smaller
transcript. A compaction that cannot start for budget does not block the wake.

Configuration:

| Setting | Default | Meaning |
|---|---|---|
| `SLAUDE_CHANNEL_COMPACT` | `off` | `off`, `shadow` (count what would run, run nothing), `on` |
| `SLAUDE_CHANNEL_COMPACT_TOKENS` | `60000` | soft threshold on the estimate |
| `SLAUDE_CHANNEL_COMPACT_HARD_TOKENS` | `120000` | hard threshold |
| `SLAUDE_CHANNEL_COMPACT_MIN_GAP_MINUTES` | `30` | least time between two compactions of one channel |
| `SLAUDE_CHANNEL_COMPACT_MAX_MINUTES` | `5` | time limit of one compaction run |

A channel may override the soft threshold in agent.yaml: `channels.<ref>.compactAt: <tokens>`
(the hard one is twice it). `0` switches compaction off for that channel. The SDK's own auto-compaction stays as it is; it is
the backstop near the window's limit, and this threshold is meant to sit far below it.

## 6. The compaction run

- A new pass name, `channel-compact`, opened with `startSkillCheck` and closed with
  `finishSkillCheck`, scope `channel-compact:<channel>`. One open run per session.
- It goes through the path a person's `/compact` already uses: `triggerCommand` on a live
  session, or a dispatch of `/compact` that boots one (gateway role: `queueDispatch`). The
  difference is the origin: no person, no route, nothing posted, no reaction. It follows the rules
  of a recording at idle (spec 2026-11-10, "A recording cannot merge with a mention").
- A person's message that arrives during the run waits for it, as it waits for a wake. A wake
  waits too. The run never starts while either is in flight.
- The command carries fixed instructions, written once in `src/background/prompts/`:

  Keep, word for word where it is short: open questions to the agent and who asked; who is waiting
  on the agent and since when; promises the agent made; decisions and approvals with the `user_id`
  that gave them; the last `finish_round` text; names, ids, links and numbers still in use. Drop:
  greetings, chatter, resolved topics, repeated alerts (keep one line with the count).

  An approval is kept only as a fact about the past ("approved by <id> at <time>"). The wake
  prompt already says an approval counts only from a message's own envelope, so a summary line can
  never grant one. A test must hold this.

- The run ends on the session's next result or compact boundary. Its cost and usage come from that
  result. On success the estimate is replaced by the measured size.
- Outcomes: `ok`, `stopped-budget`, `error`, `noop` (the session was already small). After two
  failures in a row for one channel the manager gets one private notice, and compaction for that
  channel pauses for a day. The existing "run `/new`" notice stays for that case only.

## 6a. Prompt cache

The cache matches a prefix: the tool list, then the system prompt, then the messages. It expires
after minutes without use, and a read costs about a tenth of a fresh read. A recording only
appends, so it never breaks the prefix. Three things probably do today. They are read from the
code, not measured (section 8):

- `<memory-context>` is in the system prompt and is fetched at each boot (`src/agent/manager.ts`,
  `#buildSystemAppend`). If it differs between two boots, the whole transcript is read at full
  price.
- A wake is its own boot, and a session restarts when the kind of the next turn differs. A
  person's message seconds after a wake starts a new process.
- A wake boot and a normal boot pass different `disallowedTools`. If that changes the tool list
  the model is sent, the prefix differs.

Rules:

1. **Nothing that changes between boots sits before the messages.** The memory block, the time and
   any per-turn note move into the turn's own message. The system prompt of a channel session is a
   function of the persona and the channel only.
2. **One tool list for both boot kinds of a session.** A wake's limits are enforced at call time,
   where they are enforced already. If the SDK cannot keep the list the same, the measured cost
   of the difference decides whether a wake keeps its own boot.
3. **Compaction is the one planned miss.** It rewrites the prefix, so the next call writes a new,
   small cache. The minimum gap keeps it rare, and the soft threshold places it where its own
   read is warm.
4. **No keep-warm calls.** A call that only refreshes the cache costs a tenth of the context each
   time, which passes the cost of one miss within about an hour. For wakes hours apart the context
   is cold, and the threshold is what bounds the cost. A longer cache lifetime, if the provider and
   the CLI offer one, is an operator setting and not part of this design.

Rules 1 and 2 change the agent loop for every session of a persona, not only channel sessions.
They ship behind the same flag first and are measured on a channel session before they apply
elsewhere.

## 7. Cost tracking

- **Ledger:** every run is a `background_runs` row with pass `channel-compact`, its cost and
  usage. It counts against the proactive pool when the pools are split
  (`SLAUDE_PROACTIVE_BUDGET_USD`), since it is a cost of being proactive in that channel.
  `PASS_FLOOR` gets an entry so the first run has an estimate.
- **Not the wake's cap:** the run has its own query. A wake's `SLAUDE_WAKE_MAX_USD` is never
  spent on it.
- **No dollar cap on a run:** `maxBudgetUsd` does not stop a compaction (section 8). What bounds a
  run's cost is the size it reads, so the hard threshold is the cap, with a time limit
  (`SLAUDE_CHANNEL_COMPACT_MAX_MINUTES`) for a run that hangs. The pool check before the start
  uses the run's expected cost from the estimate and the model's price.
- **Where the numbers are:** a compaction's result has zero in `usage`. Cost and tokens are read
  from `modelUsage` and `total_cost_usd`. The size after comes from the `compact_boundary`
  message's `post_tokens`; its `pre_tokens` is wrong on a cold session and is not used.
- **Metrics:**
  - `slaude_channel_compact_total{agent, result}` (`ok`, `noop`, `stopped-budget`, `error`,
    `skipped-budget`, `skipped-gap`, `shadow`);
  - `slaude_channel_compact_cost_usd{agent}` histogram;
  - `slaude_channel_compact_tokens{agent, when}` histogram, `when` is `before` or `after`;
  - `slaude_channel_session_estimate_tokens{agent}` histogram, observed at each check.
  - `slaude_channel_session_input_tokens_total{agent, call, kind}`: `call` is `wake`, `turn` or
    `compact`; `kind` is `fresh`, `cache_read` or `cache_write`. The cache-read share per call
    kind is the number this design is judged by.
  No channel label, as with the wake metrics.
- **Per channel:** `channel_wake_state` gains `compactions`, `compact_cost_usd` (running sum) and
  `last_compact_at`. `/heartbeat status` at a channel's root shows them, with the current estimate
  and the cache-read share of the last day.
- **Log:** one line per run: channel, tokens before and after, cost, duration.

## 8. Measured, and still open

Measured on 2026-12-09 against the real CLI through the SDK, one model, a synthetic transcript of
recorded messages (60.7k tokens, and 149.3k in brackets). Costs are the CLI's own estimate. The
runs did not go through slaude's gateway or a node.

| Call | Cost USD | Cache-read share |
|---|---|---|
| Cold read of the backlog (a wake today) | 0.275 (0.615) | 0 |
| Second boot seconds later, same options | 0.019 | 0.95 |
| Second boot, one changing line in the system prompt | 0.246 | 0 |
| The same changing text at the end of the user message | 0.007 | 1.00 |
| A boot with a different `disallowedTools` set | a full miss | 0 |
| `/compact` warm | 0.062 (0.049) | 0.97 |
| `/compact` cold | 0.190 (0.329) | 0 |
| Cold read after compaction | 0.017 (0.016) | |

- `/compact <instructions>` works on a resumed headless session. A result arrives with its cost,
  and a `compact_boundary` message with the sizes. The context went from 60k to about 1.3k tokens.
- Recorded entries reach the summary: an unanswered question with who asked, a decision, a number
  and a false approval line all survived, the last one as a statement by its author and not as an
  approval.
- `UserPromptSubmit` does not fire for `/compact` sent as a prompt.
- `maxBudgetUsd` does not stop a compaction: a 0.02 cap let a 0.16 run finish. The session was
  intact and compacted afterwards.
- A warm compaction at 150k costs less than a tenth of one cold wake on the same session.

Still open:

1. `/compact` pushed into a live streaming session (`triggerCommand`), and whether the suppress
   matcher sees it there.
2. A wake boot followed by a normal boot inside slaude: what differs in the prefix today.
3. Real cache expiry over time, and the cache behaviour of other providers behind
   `ANTHROPIC_BASE_URL`.
4. The same runs through the gateway role and a node.

If compaction fails on a provider, the fallback is a restart on a seed: archive the transcript as
`/new` does and start the next session with the last `finish_round` text and the checklist page.

## 9. Later, only if the numbers ask for it

- Compaction still reads every message once, so its cost follows the channel's volume. If that is
  too much in the busiest channels: stop recording unmentioned root messages into the transcript,
  keep them in a gateway ledger, and give a wake a code-built brief of fixed size.
- A wake does not see thread replies. A ledger would fix that too.
- Skip a wake when nothing was recorded since the last one and nothing is due.

## 10. Rollout

Release candidate (schema, agent loop). Migration: the new columns on `channel_wake_state`, on both
schemas. `shadow` first on one persona: compare the estimate with the measured size at each
result, and count how often a run would start. Then `on` for that persona's busiest channel.
Rollback is `SLAUDE_CHANNEL_COMPACT=off`; a compacted transcript stays compacted.

## 11. Tests

- The estimate: recordings add, a result resets, a session with no result starts at zero.
- The trigger at each of the three points; not while a turn, a wake or another compaction runs;
  the minimum gap; no room in the pool.
- The soft threshold starts a run only after a result; the hard one at any point.
- Two boots of one channel session build the same system prompt and the same tool list (a
  byte comparison), for a normal boot after a wake and the reverse.
- A wake due over the hard threshold starts the compaction and stays due.
- A person's message during a compaction waits and then gets its own route.
- The run posts nothing and reacts to nothing.
- Ledger row, pool accounting and the per-channel sums after `ok`, `stopped-budget`, `error`.
- A summary line that claims an approval grants nothing.
- Gateway role: the same cases through `queueDispatch` in the HA harness.
