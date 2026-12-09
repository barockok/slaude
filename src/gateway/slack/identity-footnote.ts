/**
 * The identity footnote: a very small line under each chat message the agent posts, saying under which identity
 * the session runs: the agent's own, or locked one-on-one (`/1on1`) to a person (in a locked thread the agent's
 * tools run as that person). The posting code adds it, never the model: the model does not write it, is not told
 * about it and cannot remove it. Off unless `SLAUDE_SLACK_IDENTITY_FOOTNOTE` is `text` or `emoji`; off, no payload changes.
 *
 * Which messages is declared on the outbound profiles (`footnote` in outbound.ts), so a new path gets it by
 * declaring it. Only a message posted inside a thread has one (a channel's root cannot be locked; a DM's reply
 * threads can). The identity is the lock of the thread the session runs in (`one_on_one_locks`), read at post time
 * by channel and thread; a message posted into another thread (post_message) still carries the session's identity.
 */
import { env } from "../../config/env";
import * as OneOnOne from "../../db/one-on-one";
import { slackMessage } from "./format";
import { PROFILES, type OutboundKind } from "./outbound";

export { FOOTNOTE_BLOCK_ID } from "./format";

export const AGENT_FOOTNOTE = "Agent identity";
/** The emoji form: Slack shortcodes, so the source holds no emoji character. It names nobody, so it mentions nobody. */
export const AGENT_EMOJI = ":robot_face:";
export const LOCKED_EMOJI = ":lock:";

export type FootnoteMode = "text" | "emoji";

/**
 * The footnote. As text a person is shown by mention: no display name is cached here, and a lookup would add a
 * Slack call to every post. As an emoji only the kind of identity shows: the agent's own, or locked to someone.
 */
export function identityFootnote(lockedUser?: string | null, mode: FootnoteMode = "text"): string {
  if (mode === "emoji") return lockedUser ? LOCKED_EMOJI : AGENT_EMOJI;
  return lockedUser ? `1on1 with <@${lockedUser}>` : AGENT_FOOTNOTE;
}

let warned = false;
/** TEST SEAM. */
export function __resetFootnoteWarningForTests(): void {
  warned = false;
}

type Thread = { channel: string; threadTs?: string | null } | null | undefined;
/** A real Slack message ts: a synthetic session key (`wake:...`, `cron:...`, `channel:...`) is not a thread. */
const isSlackTs = (t: unknown): t is string => typeof t === "string" && /^\d+\.\d+$/.test(t);

/**
 * The footnote for a message of `kind`, or null (setting off, a kind without one, a message at a channel's root,
 * or a failed lookup, which is logged once and never blocks the post). `sentThread` is the `thread_ts` actually
 * sent to Slack (for an update, the message's own thread): a root message is never footnoted, since only a thread
 * (or a DM's thread) can be locked. `lockThread` is the session's own thread, whose lock names the identity the
 * tools ran under (a post_message into another thread still carries the session's identity).
 */
export async function footnoteFor(kind: OutboundKind, sentThread: string | null | undefined, lockThread?: Thread): Promise<string | null> {
  const mode = env.slackIdentityFootnote();
  if (!PROFILES[kind].footnote || mode === "off") return null;
  if (!isSlackTs(sentThread)) return null;
  if (!lockThread || !isSlackTs(lockThread.threadTs)) return identityFootnote(null, mode);
  try {
    const lock = await OneOnOne.find(lockThread.channel, lockThread.threadTs);
    return identityFootnote(lock?.locked_user ?? null, mode);
  } catch (e) {
    if (!warned) {
      warned = true;
      console.error(`[identity-footnote] lock lookup failed, posting without a footnote: ${e instanceof Error ? e.message : String(e)}`);
    }
    return null;
  }
}

/** The `text` and `blocks` of an agent chat message, with its footnote when the setting is on. `kind` null: runtime text, never footnoted. */
export async function agentMessage(
  text: string,
  o: { kind: OutboundKind | null; sentThread: string | null | undefined; lockThread?: Thread; update?: boolean },
): Promise<{ text: string; blocks?: unknown[] }> {
  const footnote = o.kind ? await footnoteFor(o.kind, o.sentThread, o.lockThread) : null;
  return slackMessage(text, { flag: env.slackMarkdownBlocks(), ...(o.update ? { update: true } : {}), footnote });
}
