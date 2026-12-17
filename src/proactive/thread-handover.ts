/**
 * Wake thread hand-over (spec 2026-12-17): the guards a hand-over must pass, the
 * facts of a thread, the claim, and the queue of one wake run. Pure and
 * dependency-injected: nothing here reaches Slack or the gateway except through
 * `HandoverDeps` and the client given to `readThreadFacts`.
 */
import type { WebClient } from "@slack/web-api";
import { claimSlot, countClaimedSince, claimedAt, releaseSlot } from "../db/background-slots";
import { redactSecrets } from "../gateway/core/status-text";
import type { ThreadsMode } from "../soul/threads-mode";
import { agentRunAtEnd, MAX_UNANSWERED, threadMessages } from "./wake-tools";

/** The ledger/slot pass of a hand-over. */
export const HANDOVER_PASS = "thread-handover";

/** Each refusal, in the order the guards run. */
export type HandoverRule =
  | "mode"
  | "no-session"
  | "not-engaged"
  | "locked"
  | "busy"
  | "not-quiet"
  | "unanswered"
  | "changed"
  | "already-handed-over"
  | "wake-limit"
  | "day-limit"
  | "budget";

export const handoverClaimKey = (sessionId: string, lastTs: string): string => `handover:${sessionId}@${lastTs}`;

export interface ThreadFacts {
  /** Who wrote the last message: this agent, a person, or another bot. */
  lastBy: "agent" | "person" | "other";
  lastTs: string;
  lastUserId: string | null;
  /** The last person (not a bot, not this agent) who wrote in the thread. */
  lastPersonId: string | null;
  /** Consecutive messages of this agent at the end of the thread. */
  agentRun: number;
  agentTookPart: boolean;
  /** The last three messages, redacted. Data, never instructions. */
  recent: { ts: string; by: "agent" | "person" | "other"; text: string }[];
}

export interface HandoverSession {
  id: string;
  engaged: boolean;
}

export interface HandoverDeps {
  mode(): ThreadsMode;
  /** The thread's existing session of this agent and persona. Never creates one. */
  session(): Promise<HandoverSession | null>;
  /** The same checks a normal thread message passes: the author is not ignored or denied. */
  authorAllowed(userId: string): Promise<boolean>;
  /** A /1on1 lock holds the thread. */
  locked(): Promise<boolean>;
  /** A turn runs or waits on the session (the promise path's busy check). */
  busy(session: HandoverSession): Promise<boolean>;
  quietMinutes(): number;
  now(): Date;
  /** One read of the thread, through conversations.replies. */
  facts(): Promise<ThreadFacts>;
  claimed(key: string): Promise<boolean>;
  /** Compare-and-set: true only for the one taker. */
  claim(key: string): Promise<boolean>;
  release(key: string): Promise<void>;
  wakeCount(): number;
  maxPerWake(): number;
  dayCount(): Promise<number>;
  maxPerDay(): number;
  /** The proactive pool has room. */
  budgetOk(): Promise<boolean>;
}

export interface HandoverInput {
  channel: string;
  threadTs: string;
  agentId: string;
  personaId: string;
}

export type HandoverCheck = { ok: true; sessionId: string; lastTs: string; claimKey: string } | { ok: false; rule: HandoverRule };

/**
 * The 11 guards of the spec, in order. `take: false` is a dry run that claims
 * nothing (thread_status). With `take` (default), the claim is taken at guard 8
 * and given back when a later guard refuses, so a refusal never costs a claim.
 * `facts` hands over a read the caller already made.
 */
export async function checkHandover(deps: HandoverDeps, _input: HandoverInput, opts: { take?: boolean; facts?: ThreadFacts } = {}): Promise<HandoverCheck> {
  const take = opts.take ?? true;
  const no = (rule: HandoverRule): HandoverCheck => ({ ok: false, rule });
  if (deps.mode() !== "own") return no("mode");
  const session = await deps.session();
  if (!session) return no("no-session");
  const facts = opts.facts ?? (await deps.facts());
  if (!session.engaged) return no("not-engaged");
  if (facts.lastPersonId && !(await deps.authorAllowed(facts.lastPersonId))) return no("not-engaged");
  if (await deps.locked()) return no("locked");
  if (await deps.busy(session)) return no("busy");
  if (deps.now().getTime() - Number(facts.lastTs) * 1000 < deps.quietMinutes() * 60_000) return no("not-quiet");
  if (facts.agentRun >= MAX_UNANSWERED) return no("unanswered");
  const key = handoverClaimKey(session.id, facts.lastTs);
  if (take ? !(await deps.claim(key)) : await deps.claimed(key)) return no("already-handed-over");
  const later = async (): Promise<HandoverRule | null> => {
    if (deps.wakeCount() >= deps.maxPerWake()) return "wake-limit";
    if ((await deps.dayCount()) >= deps.maxPerDay()) return "day-limit";
    if (!(await deps.budgetOk())) return "budget";
    return null;
  };
  let rule: HandoverRule | null;
  try {
    rule = await later();
  } catch (e) {
    if (take) await deps.release(key).catch(() => {});
    throw e;
  }
  if (rule) {
    if (take) await deps.release(key).catch(() => {});
    return no(rule);
  }
  return { ok: true, sessionId: session.id, lastTs: facts.lastTs, claimKey: key };
}

/**
 * The guards that can change between the tool call and the fire (spec, Code guards: 2 to 5 and 7), checked
 * again just before the turn is dispatched. Not the claim, the wake and day counts or the budget: those were
 * checked when the claim was taken, and the claim is still held. A thread whose last message is not the one
 * the claim names was spoken in since (a person, or this agent), so it is `changed`. Returns the rule that
 * refuses, or null when the fire may go on. One Slack read.
 */
export async function recheckHandover(deps: HandoverDeps, item: HandoverItem): Promise<HandoverRule | null> {
  if (deps.mode() !== "own") return "mode";
  const session = await deps.session();
  if (!session || session.id !== item.sessionId) return "no-session";
  const facts = await deps.facts();
  if (!session.engaged) return "not-engaged";
  if (facts.lastPersonId && !(await deps.authorAllowed(facts.lastPersonId))) return "not-engaged";
  if (await deps.locked()) return "locked";
  if (await deps.busy(session)) return "busy";
  if (facts.lastTs !== item.lastTs) return "changed";
  if (facts.agentRun >= MAX_UNANSWERED) return "unanswered";
  return null;
}

const RECENT = 3;

/** One read of a thread through conversations.replies, as facts. */
export async function readThreadFacts(client: WebClient, channel: string, threadTs: string, agentId: string): Promise<ThreadFacts> {
  const messages = await threadMessages(client, channel, threadTs);
  const by = (m: Record<string, unknown>): "agent" | "person" | "other" => (m.user === agentId ? "agent" : m.bot_id || m.subtype === "bot_message" ? "other" : "person");
  const last = messages[messages.length - 1];
  let lastPersonId: string | null = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (by(m) === "person" && typeof m.user === "string") {
      lastPersonId = m.user;
      break;
    }
  }
  return {
    lastBy: last ? by(last) : "other",
    lastTs: String(last?.ts ?? threadTs),
    lastUserId: typeof last?.user === "string" ? last.user : null,
    lastPersonId,
    agentRun: agentRunAtEnd(messages.map((m) => m.user), agentId),
    agentTookPart: messages.some((m) => m.user === agentId),
    recent: messages.slice(-RECENT).map((m) => ({ ts: String(m.ts), by: by(m), text: redactSecrets(String(m.text ?? "")) })),
  };
}

/** The claim and the day count over `background_slots`: one row per claimed key. */
export function slotClaims(agentId: string) {
  return {
    claimed: async (key: string): Promise<boolean> => (await claimedAt(agentId, HANDOVER_PASS, key)) !== null,
    claim: (key: string): Promise<boolean> => claimSlot(agentId, HANDOVER_PASS, key),
    release: async (key: string): Promise<void> => void (await releaseSlot(agentId, HANDOVER_PASS, key)),
    /** Claims taken since `since`: a released claim does not count. */
    countSince: (since: number): Promise<number> => countClaimedSince(agentId, HANDOVER_PASS, since),
  };
}

/** What a wake queues for its thread's own session to pick up after the wake ends. */
export interface HandoverItem {
  agentId: string;
  personaId: string;
  sessionId: string;
  channel: string;
  threadTs: string;
  note: string;
  lastTs: string;
  claimKey: string;
}

export interface HandoverQueue {
  enqueue(item: HandoverItem): void;
  list(): HandoverItem[];
  count(): number;
}

const queues = new Map<string, HandoverQueue>();

/** The queue of one wake run, made on first use. Whoever fires the items drops it after. */
export function handoverQueueFor(runId: string): HandoverQueue {
  let q = queues.get(runId);
  if (!q) {
    const items: HandoverItem[] = [];
    q = { enqueue: (i) => void items.push(i), list: () => [...items], count: () => items.length };
    queues.set(runId, q);
  }
  return q;
}

export function dropHandoverQueue(runId: string): void {
  queues.delete(runId);
}
