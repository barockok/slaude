---
title: "Identity footnote on the agent's Slack messages"
date: 2026-12-09
---

# Identity footnote on the agent's Slack messages

**Date:** 2026-12-09
**Status:** shipped in `v0.46.0-rc.52`, reshaped in `rc.53` into two forms (text with an emoji, or a reaction), off by default (`SLAUDE_SLACK_IDENTITY_FOOTNOTE`).

## Why

In a thread locked with `/1on1` the agent's tools run as the person who locked it (see the 2026-05-29 and 2026-06-08 notes), but nothing in the thread says so. A reader cannot tell whether a message came from the agent's own identity or from one acting for a person. A short line under each message answers that, and it has to be the runtime's, not the model's: a model could drop it, forge it, or be told to.

## Mechanism

- One module (`src/gateway/slack/identity-mark.ts`, `identity-footnote.ts` in rc.52) decides the mark of a message and builds the footnote text (`:robot_face: Agent identity`, or `:lock: 1on1 with <@user>`) and the `context` block (`block_id` `slaude_identity`, one `mrkdwn` element). `slackMessage` places it after the content.
- Which messages: the outbound `OutboundKind` profiles carry an `identity` flag (reply, edit, post_message) and a `reaction` flag (reply, post_message). A new chat path gets it by declaring the flag and passing its sent thread, not by remembering a call.
- Where it is added: at the point each path turns text into a Slack payload (the surface, the legacy Slack tools), after `outbound()` and `deliver()` have formatted, redacted and judged the agent's text. The reply rules, secret masking and the engage log never see it. The text handed to `noteAgentMessage` is the agent's.
- Forms: markdown blocks on and the text fits: `[markdown, context]`. Otherwise, if the mrkdwn text fits a `section` (3000 characters): `[section, context]` with the same `text` as the fallback. Otherwise the footnote is appended as a last line with its words in italics and a leading emoji outside them (`\n\n:lock: _1on1 with <@user>_`) and no blocks are sent (an update then sends `blocks: []`, so stale blocks do not survive). A footnote that would not fit one element is appended the same way, so adding it never makes a post fail.
- Updates rebuild the footnote, so an edited or streamed message keeps it.
- Reading back: `messageToText` skips a `context` block with the footnote's `block_id`, so turns, the gate, the classifier, `read_channel` and the thread head do not show the agent its own footnote. A message that is only a footnote reads as empty.
- Identity: the lock of the session's own thread (`one_on_one_locks` by channel and thread), read at post time with `OneOnOne.find`, in a single process and in the gateway (the gateway posts; a node does not). No cache: the lock can change mid-thread and the read is one indexed row, only done with the setting on. A failed read posts without the footnote and logs once.

## Decisions

- **Only inside a thread.** A channel's root cannot be locked, so a root message has no identity to show. "Inside a thread" is read from what is sent to Slack (the post's `thread_ts`; for an update, the message's own thread), accepted only as a real message ts, never from the session key (a channel session's `channel:<id>` is not a thread). So a channel session's reply at root, a root `post_message` and a wake's `proactive_post` (which posts at the root) have none. A DM is different: `/1on1` locks a DM by its message ts and the agent replies in that thread, so a DM reply has the footnote like any thread message.
- **Mention, not a name.** The codebase has no cached way to show a person's display name without a Slack call on the hot path, so the footnote mentions the person.
- **post_message elsewhere.** A post into another thread carries the footnote of the session it comes from (the identity the tools ran under), not the destination's lock. A session with no thread of its own (a channel session) says `Agent identity`.
- **Chunks.** A text over `SLACK_MAX_TEXT` is split by `chunkText`; `slackMessageChunks` puts the footnote on the last chunk only. No posting path chunks today (a reply over the limit is a Slack error as before), so the helper is for the path that will.
- **Approval-held replies.** The "waiting for approval" placeholder and the "not posted" note are runtime text and carry no footnote (the delivery seam marks them `notice`). The edit to the approved text does.
- **Not covered:** cards, status line, private notices, slash replies, todo list, canvases, topics and file captions.

## Limits

- The text-fallback form (an italic last line) is not stripped on the way back in, so on a very long message the agent can read it. Accepted.
- The echo of the agent's own message is read by `messageToText`; a message with the footnote as a block is unaffected, and one with the italic line keeps it.
- Switching it on changes the outbound format (one or two blocks where a message had none or one). Off, every payload is unchanged.
- Not run against a live Slack workspace; the tests use fake clients.

## Two forms

rc.52 shipped `text` and an emoji-only footnote (`emoji`). rc.53 replaced the emoji-only footnote, and `emoji` now
means `reaction`.

- **`text`** (`on`, `1`, `true`, `yes` mean the same): the context block, now an emoji followed by minimal words:
  `:robot_face: Agent identity`, or `:lock: 1on1 with <@user>`. Everything else is as above (only in a thread, rebuilt
  on an edit, skipped on the way back in). In the fallback line the words are in italics and the emoji stays outside
  them (`:lock: _1on1 with <@user>_`); the special case for an emoji-only footnote is gone.
- **`reaction`** (and `emoji`): no block. One function (`identityMarkFor`) decides the mark of a message: none, a
  footnote string or a reaction name, from the setting, the kind, the thread and the lock; the posting sites apply
  it (`agentMessage` for the payload, `markPosted` after the post). With `reaction` the payload is byte-for-byte what
  it is with the setting off. The reaction is `robot_face` or `lock`, and names nobody.

Decisions for the reaction form:

- **Scope.** Only a message posted inside a thread, only the kinds whose profile declares the reaction (`reply`,
  `post_message`). An `edit` adds nothing: the message already has its reaction, so the surface's streamed edits and the
  `edit` tool use the `edit` kind, which declares none.
- **The approval placeholder.** It is a notice and carries nothing. The approved text replaces it by an edit of kind
  `reply`, and that edit adds the reaction, so the message that ends up holding the agent's text carries exactly one.
  A path that posts the approved text as a new message reacts to that message. A denial leaves a notice with none.
- **Never in the way.** The reaction uses the client that posted the message, on its channel and ts. It starts after
  the post returned and is not awaited, so a rate limit's wait inside the client cannot hold the reply, and it is
  never retried. Every error is dropped; one that is not an ordinary refusal (already reacted, missing scope, rate
  limit, message gone) is logged once per process. The reaction call is marked `// runtime-ui:` for the outbound
  guard, and a test pins that it is the only `reactions.add` in the module.
- **The lock** is read as for the text form; a failed lookup adds no reaction.
- **The agent is not shown it.** The one reaction event handler is the proactive-post feedback one: it returns for
  reactions by the agent's own identities and only counts a reaction on a proactive post, which never carries this mark
  (proactive posts are at the root or have no identity mark). No history read, thread head or engage log reads reactions.
  Nothing needed changing; a test pins that the mark triggers nothing.
- **Cost and limits.** One extra Slack call per thread message, the `reactions:write` scope the app already requests for
  status reactions, visible to the channel, removable only by the agent. An earlier message keeps its reaction when a
  thread is locked or unlocked later.

The source holds Slack shortcodes, never an emoji character.

## rc.54 addition: the proactive mark

A message the agent sends through the proactive path (a wake's `proactive_post` at a channel root, a heartbeat post, the DM to the manager) says so, with the same setting and the same two forms as the identity mark. `text` adds a `context` block, `:zap: Proactive message`; `reaction` adds one `zap` reaction through `markPosted` (the poster applies it after the post, never awaited, errors dropped) and leaves the payload as it is with the setting off. The posting code adds it in `sendProactive`, never the model. Unlike the identity mark it is not skipped at a root or in a DM root, since those are exactly the proactive posts, and it needs no thread or lock. The `proactive_post` profile declares only this mark, so a proactive message never carries two footnotes. The block reuses the identity footnote's `block_id`, so inbound text skips it, and a text too long for a block form takes the same italic last line fallback in `slackMessage`.

## rc.55 addition: the scheduled-run mark

A message posted in a cron job's turn says it is a scheduled run. A job aimed at a thread already got the identity footnote there, but a job aimed at the channel posts at the root under a synthetic session key (`cron:<id>`), so it got nothing, and no cron post said it was scheduled. Now, with the same setting, a cron turn's reply, edit and `post_message` carry both parts: the identity part (`:robot_face: Agent identity`, or `:lock: 1on1 with <@user>` when the job was created inside a `/1on1`), then `:alarm_clock: Sched`, joined by ` | ` in the one footnote block. The reaction form adds an `alarm_clock` reaction beside the identity one. The alarm clock is different from the proactive zap on purpose, so the two cannot be mixed up.

For a cron turn the thread requirement is waived, so the mark appears at a channel root too. The lock owner is the job's own `oauthUser`, not a `one_on_one_locks` lookup, because the synthetic key has no lock row; a job in a real thread follows the same rule so both targets read alike. An edit keeps the footnote text and adds no reaction. `proactive_post` is untouched and never gets the scheduled part. A wake or hand-over turn has no cron job id, so it is unchanged. A text too long for a block still falls back to the italic last line, which then holds both parts.

Open: a turn run on a node reaches the tool plane through the signed job token, which carries `origin` but no cron job id or lock owner, so it is not marked yet. That needs two new signed claims.

Open: a thread-target job that fires while a human conversation holds the same session live posts with that session's earlier context (routes are bound at session boot), so it is not marked until the session restarts. A root-target job has its own session and is always marked.
