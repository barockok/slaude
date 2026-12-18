/**
 * The identity mark: how the runtime says, on each chat message the agent posts, under which identity the session
 * runs: the agent's own, or locked one-on-one (`/1on1`) to a person (in a locked thread the agent's tools run as
 * that person). The posting code adds it, never the model: the model does not write it, is not told about it and
 * cannot remove it. Off unless `SLAUDE_SLACK_IDENTITY_FOOTNOTE` is `text` or `reaction`; off, no payload changes.
 *
 * Two forms, one decision (`identityMarkFor`):
 *  - `text`: a small `context` block under the message (a footnote): an emoji and a few words, with a person
 *    shown by mention. It is part of the payload.
 *  - `reaction`: no block. One Slack reaction on the agent's own message right after it is posted (`robot_face`,
 *    or `lock` in a locked thread). It names nobody, and the payload is exactly what it is with the setting off.
 *
 * A message posted in a cron job's turn also says so (`scheduled`): `:alarm_clock: Sched` joined to the
 * identity part in the one footnote, or an `alarm_clock` reaction beside the identity one. A cron turn is marked at
 * a channel's root too, and its lock owner is the job's (`oauthUser`), since its synthetic session key has no lock row.
 *
 * Which messages is declared on the outbound profiles (`identity`, and `reaction` for the form that reacts, in
 * outbound.ts), so a new path gets it by declaring it. Only a message posted inside a thread has one (a channel's
 * root cannot be locked; a DM's reply threads can). The identity is the lock of the thread the session runs in
 * (`one_on_one_locks`), read at post time by channel and thread; a message posted into another thread
 * (post_message) still carries the session's identity.
 *
 * The proactive mark is its sibling (`proactiveMarkFor`): a message sent through the proactive path (a wake's
 * `proactive_post`, a heartbeat post, the DM to the manager) says it is proactive, with the same setting and the
 * same two forms (`:zap: Proactive message`, or a `zap` reaction). It is for exactly the messages the identity
 * mark skips (a root, a DM root), needs no thread or lock, and replaces the identity mark: never both.
 */
import { env } from "../../config/env";
import * as OneOnOne from "../../db/one-on-one";
import { slackMessage } from "./format";
import { PROFILES, type OutboundKind } from "./outbound";

export { FOOTNOTE_BLOCK_ID } from "./format";

/** Slack shortcodes, so the source holds no emoji character. They name nobody, so they mention nobody. */
export const AGENT_EMOJI = ":robot_face:";
export const LOCKED_EMOJI = ":lock:";
export const AGENT_FOOTNOTE = `${AGENT_EMOJI} Agent identity`;
/** The reaction names of the reaction form (no colons). */
export const AGENT_REACTION = "robot_face";
export const LOCKED_REACTION = "lock";

/** The proactive mark: a footnote text, or the reaction name (no colons). */
export const PROACTIVE_EMOJI = ":zap:";
export const PROACTIVE_FOOTNOTE = `${PROACTIVE_EMOJI} Proactive message`;
export const PROACTIVE_REACTION = "zap";

/** The scheduled-run mark (a message posted in a cron job's turn): its own emoji, never the proactive zap. */
export const SCHEDULED_EMOJI = ":alarm_clock:";
export const SCHEDULED_FOOTNOTE = `${SCHEDULED_EMOJI} Sched`;
export const SCHEDULED_REACTION = "alarm_clock";
/** Joins the identity part and the scheduled part of one footnote. */
const FOOTNOTE_JOIN = " | ";

/** What a cron turn tells the mark: the job's 1on1 lock owner when it was created inside a /1on1 (its synthetic session key has no lock row). */
export type ScheduledInput = { lockedUser?: string | null };

/** What the runtime adds to one message: nothing, a footnote string, or the name of a reaction (`also`: more reactions on the same message). */
export type IdentityMark = { form: "none" } | { form: "footnote"; text: string } | { form: "reaction"; name: string; also?: string[] };
const NONE: IdentityMark = { form: "none" };

/** The footnote text: an emoji and words. A person is shown by mention: no display name is cached here, and a lookup would add a Slack call to every post. */
export function identityFootnote(lockedUser?: string | null): string {
  return lockedUser ? `${LOCKED_EMOJI} 1on1 with <@${lockedUser}>` : AGENT_FOOTNOTE;
}

/** The reaction name: only the kind of identity shows, never who. */
export function identityReaction(lockedUser?: string | null): string {
  return lockedUser ? LOCKED_REACTION : AGENT_REACTION;
}

let warned = false;
let reactionWarned = false;
/** TEST SEAM. */
export function __resetIdentityMarkWarningsForTests(): void {
  warned = false;
  reactionWarned = false;
}

type Thread = { channel: string; threadTs?: string | null } | null | undefined;
/** A real Slack message ts: a synthetic session key (`wake:...`, `cron:...`, `channel:...`) is not a thread. */
const isSlackTs = (t: unknown): t is string => typeof t === "string" && /^\d+\.\d+$/.test(t);

/**
 * The mark for a message of `kind`: none (setting off, a kind without one, a message at a channel's root, or a
 * failed lookup, which is logged once and never blocks the post), a footnote, or a reaction. `sentThread` is the
 * `thread_ts` actually sent to Slack (for an update, the message's own thread): a root message is never marked,
 * since only a thread (or a DM's thread) can be locked. `lockThread` is the session's own thread, whose lock names
 * the identity the tools ran under (a post_message into another thread still carries the session's identity).
 *
 * The reaction form is added when a message is posted, and also when a held text replaces its approval
 * placeholder (the placeholder is a notice and has none, so the message that ends up holding the agent's text gets
 * exactly one). A streamed edit and the `edit` tool use the `edit` kind, which declares no reaction.
 */
export async function identityMarkFor(kind: OutboundKind, sentThread: string | null | undefined, lockThread?: Thread, scheduled?: ScheduledInput): Promise<IdentityMark> {
  const mode = env.slackIdentityFootnote();
  const profile = PROFILES[kind];
  if (mode === "off" || !profile.identity) return NONE;
  if (mode === "reaction" && !profile.reaction) return NONE;
  const make = (locked: string | null): IdentityMark =>
    mode === "reaction"
      ? { form: "reaction", name: identityReaction(locked), ...(scheduled ? { also: [SCHEDULED_REACTION] } : {}) }
      : { form: "footnote", text: scheduled ? `${identityFootnote(locked)}${FOOTNOTE_JOIN}${SCHEDULED_FOOTNOTE}` : identityFootnote(locked) };
  // A cron turn waives the thread requirement. The job's own lock owner wins; else a real thread's lock row names who the
  // turn runs as (a job set up in a normal thread that was locked later), and a root has no lock row.
  if (scheduled?.lockedUser) return make(scheduled.lockedUser);
  if (scheduled && !(isSlackTs(sentThread) && lockThread && isSlackTs(lockThread.threadTs))) return make(null);
  if (!isSlackTs(sentThread)) return NONE;
  if (!lockThread || !isSlackTs(lockThread.threadTs)) return make(null);
  try {
    const lock = await OneOnOne.find(lockThread.channel, lockThread.threadTs);
    return make(lock?.locked_user ?? null);
  } catch (e) {
    if (!warned) {
      warned = true;
      console.error(`[identity-mark] lock lookup failed, posting without a mark: ${e instanceof Error ? e.message : String(e)}`);
    }
    return NONE;
  }
}

/**
 * The mark for a message sent through the proactive path (`kind` declares `proactive`): a footnote or a `zap`
 * reaction by the setting, none when it is off. No thread, lock or lookup is involved.
 */
export function proactiveMarkFor(kind: OutboundKind): IdentityMark {
  const mode = env.slackIdentityFootnote();
  if (mode === "off" || !PROFILES[kind].proactive) return NONE;
  return mode === "reaction" ? { form: "reaction", name: PROACTIVE_REACTION } : { form: "footnote", text: PROACTIVE_FOOTNOTE };
}

/**
 * The `text` and `blocks` of an agent chat message, with its footnote when the form is on, and the mark to apply
 * once the message is posted (`markPosted`). `kind` null: runtime text, never marked.
 */
export async function agentMessage(
  text: string,
  o: { kind: OutboundKind | null; sentThread: string | null | undefined; lockThread?: Thread; update?: boolean; scheduled?: ScheduledInput },
): Promise<{ message: { text: string; blocks?: unknown[] }; mark: IdentityMark }> {
  const mark = o.kind ? await identityMarkFor(o.kind, o.sentThread, o.lockThread, o.scheduled) : NONE;
  const footnote = mark.form === "footnote" ? mark.text : null;
  return { message: slackMessage(text, { flag: env.slackMarkdownBlocks(), ...(o.update ? { update: true } : {}), footnote }), mark };
}

/** Errors that are the ordinary outcome of a reaction that cannot be added: swallowed without a log. */
const QUIET = new Set(["already_reacted", "missing_scope", "not_allowed_token_type", "ratelimited", "rate_limited", "message_not_found", "channel_not_found", "not_in_channel", "is_archived", "too_many_reactions", "no_permission"]);
const inflight = new Set<Promise<void>>();

/** TEST SEAM: resolves when every reaction started so far has finished. */
export async function __settleIdentityReactionsForTests(): Promise<void> {
  while (inflight.size) await Promise.all([...inflight]);
}

type ReactionClient = { reactions: { add(args: { channel: string; timestamp: string; name: string }): Promise<unknown> } };

/**
 * Apply a mark after the message is posted: for a reaction, one `reactions.add` with the client that posted it, on
 * its channel and ts. Started and not awaited, so it cannot delay or change the post's result (a rate limit's
 * wait inside the client never holds the reply). Every error is swallowed, none retried; one that is not an
 * ordinary refusal is logged once per process.
 */
export function markPosted(client: ReactionClient, mark: IdentityMark, channel: string, ts: string | undefined): void {
  if (mark.form !== "reaction" || !ts) return;
  for (const name of [mark.name, ...(mark.also ?? [])]) {
    let p: Promise<void>;
    try {
      p = Promise.resolve(client.reactions.add({ channel, timestamp: ts, name })).then(() => undefined); // runtime-ui: identity reaction, the runtime's own mark on the agent's message (names nobody, carries no text)
    } catch (e) {
      p = Promise.reject(e);
    }
    const done = p.catch((e: any) => {
      const code = e?.data?.error ?? e?.message ?? String(e);
      if (QUIET.has(code) || reactionWarned) return;
      reactionWarned = true;
      console.error(`[identity-mark] reaction failed, ignored: ${code}`);
    });
    inflight.add(done);
    void done.finally(() => inflight.delete(done));
  }
}
