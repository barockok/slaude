# Channel session auto-compaction: implementation plan

**Goal:** bound the size of a channel session's transcript by compacting it automatically, record what that costs, and keep the session's prompt prefix stable so engaged calls are cache reads.

**Spec:** `docs/superpowers/specs/2026-12-09-channel-session-auto-compact.md`. Read it first. Where this plan and the spec differ, this plan is newer.

**Stack:** Bun, TypeScript, `bun test`, `bun run typecheck`. Postgres migrations in `src/db/migrations/`, sqlite DDL inline in `src/db/drivers/sqlite.ts` (a drift test compares them).

Three pull requests, in order. Each is behind `SLAUDE_CHANNEL_COMPACT` (default `off`) and changes nothing with it off. TDD: a failing test first for every behaviour. Granular commits. No AI trailer. Public repo: no real names, channel ids or company names anywhere.

## Facts from the code that shape the build

- `tokenUsage` (`AgentEvent`, `src/agent/manager.ts`) is emitted before `done` at a result. In the gateway role the event follower re-emits it on the gateway's own manager, so `agent.on("event")` in `src/gateway/core/gateway.ts` sees it in both roles. Today that listener has no `tokenUsage` case and returns early for a route with `wakeHold`. The new handler must run before that early return.
- A suppressed (recorded) input still produces a result with zero `usage`. A snapshot whose `totalInput` is 0 must be ignored.
- A compaction's result has zero `usage`; the numbers are in `modelUsage`. `turnModelTokens` (`src/background/skill-check.ts`) returns `{}` in that case, so a ledger run would record cost 0. `compact_boundary` system messages are not handled in `#fanout` at all.
- `maxBudgetUsd` does not stop a compaction (measured).
- A wake boot and a normal boot pass different `disallowedTools`, and the memory block is in the system prompt and fetched per boot. Both break the prompt cache (measured). PR 3 fixes them; until then a compaction right after a wake is a cold read.
- A recording is delivered in `runDispatch` inside `handleMessageInOrder` (`gateway.ts`): `queueDispatch.dispatch(...)` in the gateway role, `agent.sendMessage(...)` in mono. `envelope.length`, `session`, `channelId`, `teamId` are in scope; the ledger agent id comes from `backgroundAgentId(persona)`.
- The wake transport (`backgroundSlack.wake`, `dispatchThreadTurn`, `holdRouteForChannelWake`, `endChannelWake`, `channelTurnRunning`) already gives a silent route that a person's message waits behind. The compaction run reuses it.

## PR 1: size estimate and shadow decisions

Nothing runs a compaction. The gateway learns each channel session's size and counts what it would do.

1. **Settings** (`src/config/env.ts`, under one `channelCompact` group):
   `mode()` from `SLAUDE_CHANNEL_COMPACT` (`off` | `shadow` | `on`, default `off`), `softTokens()` from `SLAUDE_CHANNEL_COMPACT_TOKENS` (60000), `hardTokens()` from `SLAUDE_CHANNEL_COMPACT_HARD_TOKENS` (120000), `minGapMinutes()` (30), `maxMinutes()` (5). Document them in `docs/site/_content/reference/configuration.md`.
2. **agent.yaml** (`src/persona/agent-schema.ts` `channelEntry`): `compactAt`, a non-negative integer, with a `.describe()` text. Compile it as `engage` is compiled (`src/persona/agent-def.ts`, into the soul data), and add a reader `compactAtFor(personaId, channelId): number | undefined`. `0` means off for that channel; a set value is the soft threshold and the hard one is twice it. Regenerate the JSON schema (`bun run schema:agent`).
3. **Schema:** migration `0059_channel_wake_compact.sql` (with `SET LOCAL lock_timeout = '2s'`, `ADD COLUMN IF NOT EXISTS`) and the matching sqlite `ALTER` block. Columns on `channel_wake_state`: `ctx_tokens_exact BIGINT`, `ctx_recorded_chars BIGINT NOT NULL DEFAULT 0`, `ctx_measured_at BIGINT`, `ctx_chars_per_token DOUBLE PRECISION`, `compactions INTEGER NOT NULL DEFAULT 0`, `compact_cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0`, `last_compact_at BIGINT`, `compact_failures INTEGER NOT NULL DEFAULT 0`, `compact_run_id TEXT`. Follow the types the table already uses on each dialect.
4. **Repository** (`src/db/channel-wake-state.ts`): the new fields on the state type; `noteRecorded(agentId, channelId, chars, now, teamId?)` (upsert, adds to `ctx_recorded_chars`); `noteMeasured(agentId, channelId, totalInput, now, teamId?)` (sets `ctx_tokens_exact`, resets `ctx_recorded_chars` to 0, updates the ratio). The ratio update is in a pure function: when the previous exact size is known, the new one is larger and at least 2000 characters were recorded, `ratio = recorded / (new - previous)`, clamped to 1.5..6, blended half and half with the stored one. Existing upserts must not reset the new columns.
5. **Pure decision module** `src/proactive/channel-compact.ts`:
   - `estimateTokens(state, defaultRatio = 2.5): number`
   - `thresholds(personaId, channelId): { soft: number; hard: number } | null` (null when off for the channel)
   - `decide(input): { act: "none" | "compact"; reason: "under" | "soft" | "hard" | "gap" | "busy" | "open-run" | "paused" | "off" }` where input holds the estimate, thresholds, the point (`"recording" | "result" | "before-wake"`), `lastCompactAt`, `compactFailures`, the gap, whether a turn is running, whether a run is open, and now. Soft acts only at `result`; hard at any point. Two failures in a row pause the channel for 24 hours.
6. **Hooks in the gateway** (all no-ops when mode is `off`; only for a session whose key is a channel session key and whose channel has proactive on):
   - after a recording is delivered: `noteRecorded`, then `decide` at `recording`;
   - on `tokenUsage` with `totalInput > 0`, before the `wakeHold` early return: `noteMeasured`, then `decide` at `result`;
   - in `startChannelWake`, after `busy` and before the run opens: `decide` at `before-wake`.
   Each decision goes through one function, `considerCompaction(...)`, that in this PR only counts.
7. **Metrics** (`src/metrics.ts`): `slaude_channel_compact_total{agent,result}` and `slaude_channel_session_estimate_tokens{agent}` (histogram, buckets 5k to 400k). In this PR results are `shadow-soft`, `shadow-hard` and the skip reasons.
8. **Tests:** the pure module in full (table tests); the repository on both dialects as `tests/db/channel-wake-state.test.ts` does; the three hooks through the harness of `tests/proactive/wake-dispatch.test.ts` and `tests/proactive/channel-wake.test.ts`; the schema drift and agent schema tests stay green.

## PR 2: the compaction run, with its cost

1. **Pass:** `channel-compact` in `PassName`, `PASS_FLOOR` (0.1), `PROACTIVE_PASSES`, `TurnPass`, `CARRIED_TURN_PASSES`. Review every site that switches on `heartbeat-wake` and decide for each whether the new pass belongs (the stale sweep does; the wake settle does not).
2. **Usage of a compaction:** `turnModelTokens` gains the case "turn usage is zero but `modelUsage` grew since the previous result": return the per-model delta. In `#fanout` add a `system` case for `subtype: "compact_boundary"`: emit a new `AgentEvent` `{ type: "compacted"; sessionId; trigger; preTokens; postTokens }` and set the token budget's snapshot to `postTokens`. The node already forwards agent events.
3. **Prompt:** `src/background/prompts/channel-compact.md` holds the keep and drop instructions from spec section 6. The run's input is `/compact ` plus that text on one line.
4. **Start** (`startChannelCompaction` in `src/proactive/channel-compact-run.ts`): refuse when `channelTurnRunning`; `startSkillCheck({ pass: "channel-compact", scope: "channel-compact:<channel>" })`; claim the channel with a compare-and-set on `compact_run_id` (as `noteStart` does for a wake); dispatch through `dispatchThreadTurn` as a channel-session turn with a silent held route, no `wake` caps (so it boots as the session's normal kind) and the hold timer set to `maxMinutes()`. On `WakeTargetBusyError` undo the claim and close the run with empty usage.
5. **Settle:** when the run's ledger row is finished (`finishSkillCheck` for this pass), and from the stale sweep: `noteCompactSettled` adds the cost to `compact_cost_usd`, increments `compactions`, sets `last_compact_at`, resets or increments `compact_failures`, clears `compact_run_id`. On `compacted`, `noteMeasured` with `postTokens`. The hold ends on `done` or `error` (check whether a `/compact` emits `turnStart`; if it does not, end the hold on `done` for this pass without it).
6. **`considerCompaction` acts** when mode is `on`. At `before-wake` with a hard decision, the wake returns `busy` after the compaction is started. After two failures: one private notice to the manager (`tellManagerOnce`), and the existing "run `/new`" text stays only for that case.
7. **Metrics and status:** `slaude_channel_compact_cost_usd{agent}`, `slaude_channel_compact_tokens{agent,when}`; `/heartbeat status` shows per channel the estimate, the number of compactions, their total cost and the last one's time; a 7 day line for compactions as wakes have. One log line per run.
8. **Tests:** start and settle against the ledger; busy and claim races; a person's message during the run waits and then gets its own route; nothing is posted and no reaction is set; the zero-usage `modelUsage` delta; the `compact_boundary` event; the pool accounting; the wake that defers. One case in `tests/integration/channel-session.test.ts` (real CLI against the mock model): a recorded backlog, a compaction run, the ledger row has a cost and the next turn resumes.

## PR 3: a stable prefix

1. The memory block leaves the system prompt for a channel session and is carried in the turn's message (the gateway already has `turnMemoryBlock` for the per-turn part; check what the boot-time `<memory-context>` adds beyond it, and move only what is not already there).
2. One tool list for both boot kinds of a channel session: `disallowedTools` is the union-free common set, and the wake's limits hold at call time (the permission resolver in mono, `wakeFor` on a node, and the `/v1` tool plane already refuse). Confirm with the guardrails agreement test what must change in the registry.
3. A test builds the SDK options for a wake boot and a normal boot of one channel session and compares the system prompt and the tool options byte for byte.
4. `slaude_channel_session_input_tokens_total{agent,call,kind}` and the cache-read share in `/heartbeat status`.
5. Its own release candidate, since it touches every boot.

## Release

PR 1 and PR 2 ship together as one release candidate (schema plus agent loop). Notes go in `docs/site/_content/releases/v0.46.0.md`, with a field note for the measured numbers and the index line in `CLAUDE.md`.
