---
title: "Identity footnote on the agent's Slack messages"
date: 2026-12-09
---

# Identity footnote on the agent's Slack messages

**Date:** 2026-12-09
**Status:** shipped in `v0.46.0-rc.52`, off by default (`SLAUDE_SLACK_IDENTITY_FOOTNOTE`).

## Why

In a thread locked with `/1on1` the agent's tools run as the person who locked it (see the 2026-05-29 and 2026-06-08 notes), but nothing in the thread says so. A reader cannot tell whether a message came from the agent's own identity or from one acting for a person. A short line under each message answers that, and it has to be the runtime's, not the model's: a model could drop it, forge it, or be told to.

## Mechanism

- One module (`src/gateway/slack/identity-footnote.ts`) builds the text (`Agent identity`, or `1on1 with <@user>`) and the `context` block (`block_id` `slaude_identity`, one `mrkdwn` element). `slackMessage` places it after the content.
- Which messages: the outbound `OutboundKind` profiles carry a `footnote` flag (reply, edit, post_message). A new chat path gets it by declaring the flag and passing its sent thread, not by remembering a call.
- Where it is added: at the point each path turns text into a Slack payload (the surface, the legacy Slack tools), after `outbound()` and `deliver()` have formatted, redacted and judged the agent's text. The reply rules, secret masking and the engage log never see it. The text handed to `noteAgentMessage` is the agent's.
- Forms: markdown blocks on and the text fits: `[markdown, context]`. Otherwise, if the mrkdwn text fits a `section` (3000 characters): `[section, context]` with the same `text` as the fallback. Otherwise the footnote is appended as `\n\n_<footnote>_` and no blocks are sent (an update then sends `blocks: []`, so stale blocks do not survive). A footnote that would not fit one element is appended the same way, so adding it never makes a post fail.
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

`SLAUDE_SLACK_IDENTITY_FOOTNOTE=text` (`on` means the same) writes the line above. `emoji` writes one emoji
instead: `:robot_face:` for the agent's own identity, `:lock:` for a locked thread. It says which kind of
identity and not whose, so it carries no mention and notifies nobody. Both are the same context block with the
same `block_id`, so everything else (only in a thread, rebuilt on an edit, skipped on the way back in) is shared.
When the block form cannot be used the emoji is appended as a last line on its own, without italics. The source
holds Slack shortcodes, never an emoji character.
