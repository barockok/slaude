---
title: "Proactive posts ignored the markdown block switch"
date: 2026-11-30
---

# Proactive posts ignored the markdown block switch

**Date:** 2026-11-30
**Status:** fixed after `v0.46.0-rc.49`.

## What was seen

With `SLAUDE_SLACK_MARKDOWN_BLOCKS=1` a reply renders a table natively, but a post the agent made on its own (a wake's `proactive_post`) did not: the table came out as a code block and other markdown was flattened.

## Cause

A proactive post took its own path. The `proactive_post` tool converted the text to mrkdwn at once, `sendProactive` wrapped it in a `section` block of type `mrkdwn`, and the outbound profile for the kind had no `blocks` flag. The switch is read where a message becomes a Slack message (`slackMessage`) and in `formatOutbound` for kinds whose profile allows blocks. Neither was on this path. The profile comment dates from rc.10 and the markdown block from rc.33, so the path was never revisited.

## Fix

- The tool keeps the agent's raw markdown. The `proactive_post` profile is now chat text with blocks allowed, so the outbound choke point keeps the markdown with the switch on and converts to mrkdwn with it off. Secret masking and the restraint checks still run on that text.
- `sendProactive` builds the body with `proactiveBody`: one markdown block with the switch on, and the previous mrkdwn section block with it off, or past the block's 12,000 character limit.
- The notice a manager gets (budget out, re-authorise) stays plain runtime text in a section block.

With the switch off nothing changes.

## Not changed

The soul redact patterns are still not applied to a proactive post (`soul: false` in its profile). A persona that sets patterns would see them skipped on wake posts. That is a separate decision.
