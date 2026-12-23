/**
 * Gateway-role turn dispatch (spec §2): instead of running the agent
 * in-process, mint a job token, consult the warm-session registry, and
 * enqueue onto BullMQ — per-node queue when the session is warm somewhere,
 * the persona's label queue otherwise (`turns` for `default`). Coalescing
 * lives inside TurnQueues.
 *
 * Slack UX parity: nodes append every AgentEvent to the events:<session>
 * stream (spec §4). After each enqueue this module follows that stream and
 * re-emits the events on the LOCAL AgentManager's emitter — the gateway's
 * existing event handler (reactions, status, todo trackers, error posts,
 * done ✅) then behaves exactly as in mono, without knowing the turn ran on
 * another machine. Following stops shortly after the turn ends (a later
 * enqueue restarts it), and hard-stops at a deadline so an orphaned follower
 * can't poll forever.
 */
import { randomUUID } from "node:crypto";
import type { AgentManager, AgentEvent, WakeOptions } from "../../agent/manager";
import type { SessionRow } from "../../db/schema";
import { encodeRunAs } from "../../agent/credential-owner";
import { mintJobToken, verifyJobToken } from "../api/auth";
import { runsOnFor } from "../../persona/registry";
import { env } from "../../config/env";
import { threadIdentity } from "./thread-identity";
import { channelSessionKey } from "./channel-session";
import { sessionConfigFp } from "../../remote/fingerprint";
import { ensureProvisioned } from "../../remote/env-runtime";
import { defaultEpochs, localEpochs, turnMcpEpoch, type McpCredEpochs } from "./mcp-cred-epoch";
import { makeKeys, type Keys } from "../../queue/keys";
import { getRedis, getSubRedis } from "../../queue/redis";
import { makeRegistry, type Registry } from "../../queue/registry";
import { makePubSub, type PubSub } from "../../queue/pubsub";
import { TurnQueues, type TurnJob, type TurnTarget } from "../../queue/turns";
import { isFailureCode } from "./failure-codes";
import { personaNeedsGuardrails } from "../../guardrails/node";
import { BOX_CAPABILITY, requiredBoxCapabilities } from "../../box/capability";
import { BoxNotBoxableError, sessionBoxPin, type SessionBoxPin } from "./box-pin";
import { boxRefreshedNote, refreshIfStale, storedBoxRefreshDeps, type BoxRefreshDeps, type BoxRefreshMark } from "./box-refresh";
import { routeReload } from "./reload-route";
import { AGENT_DEFINITION_CAPABILITY, CHANNEL_SESSION_CAPABILITY, definitionNeedsNode, definitionNeedsSharedEnv, GUARDRAILS_CAPABILITY, SHARED_ENV_CAPABILITY } from "../../guardrails/capability";
import { turnKindOf } from "../../remote/definitions/decision";
import { managedPersonaDefinition } from "../../persona/registry";
import { emitAudit } from "../../audit/emit";
import { resolve } from "node:path";
import { isProactiveWorkspace } from "../../agent/workspace-claim";
import type { TurnOrigin } from "../../knowledge/gated-dispatch";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A stable pick in [0, n) for a session (spreads pinned turns over capable nodes). */
function hashPick(key: string, n: number): number {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return n > 0 ? h % n : 0;
}

export interface DispatchMeta {
  teamId: string;
  channelId: string;
  threadTs: string;
  eventTs: string;
  userId: string;
  personaId?: string;
  /**
   * Identity the turn runs as, when it is not the thread's own /1on1 lock: a
   * cron job created inside a /1on1 carries its lock owner, and the cron run
   * keys on a synthetic thread that has no lock of its own. The node cannot
   * derive this, so it travels with the job.
   */
  oauthUser?: string;
  /** Tenant that owns this conversation. Resolved by the transport from the
   *  slack_apps row; when absent the session row's own column is used, and
   *  'default' is the last resort (sqlite carries no tenant_id column). */
  tenantId?: string;
  /** Slack app (api_app_id) the turn belongs to. Signed into the job token so
   *  the /v1 tool plane posts as that app (D1.2). */
  apiAppId?: string;
  /** What started the turn, signed into the job token as `origin`. Absent =
   *  not interactive on the node (fail closed), so every path sets it. */
  origin?: TurnOrigin;
  suppress?: boolean;
  /** The turn was started by implicit engagement (no @mention): it may end in a pass without a reply. */
  implicit?: boolean;
  /** Slack `channel_type` of the inbound event, signed into the job token. Absent when no event told it. */
  channelType?: string;
  /** On-match owner Guidance the message triggered (matched here, on the gateway). */
  guidance?: Array<{ slug: string; name: string; body: string }>;
  /** An open ledger run this turn carries (a promise check, phase E): signed
   *  into the token as `bgRun` and carried in the payload, so the node finishes
   *  it with the turn's own usage. */
  backgroundRunId?: string;
  /** This turn is a heartbeat wake: signed as `wake`, and its caps go to the node. Needs backgroundRunId. */
  wake?: WakeOptions;
  /** This turn's replies go to the channel root: signed as `post`. */
  postTarget?: "channel";
  /** This turn runs on a channel session: only a node with the capability may take it. */
  channelSession?: boolean;
}

export interface QueueDispatch {
  /** Enqueue one inbound message as (part of) a turn job. */
  dispatch(session: SessionRow, text: string, meta: DispatchMeta): Promise<void>;
  /** Durable + published abort for /abort (spec §2). */
  abort(sessionId: string): Promise<void>;
  /** Ask the node that runs this session to reload it (fresh query on its next turn), with an optional prompt for the fresh session. */
  reload(sessionId: string, prompt?: string): Promise<void>;
  /**
   * Called when a dispatch moved a session to a new box image because the
   * box's newest version is forced. The gateway tells the person privately.
   * Optional: a test double need not have it.
   */
  onBoxRefreshed?(fn: (n: BoxRefreshedNotice) => void): void;
  pubsub: PubSub;
  turns: TurnQueues;
  registry: Registry;
  /** Stop every stream follower (tests/shutdown). */
  close(): Promise<void>;
}

/** A forced refresh that a dispatch did, for the private notice. */
export interface BoxRefreshedNotice {
  sessionId: string;
  meta: DispatchMeta;
  box: string;
  /** The box's own note for this version (may be empty). */
  note: string;
}

/** What dispatch asks of the refresh code (src/gateway/core/box-refresh.ts). */
export interface BoxRefreshHooks {
  /** Refresh the session when its pin is stale. Null: nothing was done. */
  ifStale: (ctx: { tenant: string; persona: string; sessionId: string; channelId?: string; threadTs?: string }, pin: { name: string; digest: string }) => Promise<{ box: string; to: string; note: string } | null>;
  /** Take the "next turn must be told" mark, at most once. */
  takeMark: (sessionId: string) => Promise<BoxRefreshMark | null>;
  /** Put a taken mark back (the turn was not queued after all). */
  restoreMark: (sessionId: string, mark: BoxRefreshMark) => Promise<void>;
}

export interface QueueDispatchOpts {
  keys?: Keys;
  /** Follower poll cadence (ms). Default 300. */
  followPollMs?: number;
  /** Hard cap on one follower's lifetime (ms). Default 20 min. */
  followMaxMs?: number;
  /** How long a follower lingers after done/error (ms). Default 3s. */
  followLingerMs?: number;
  /** Test seam: injected infra instead of the process-wide Redis. */
  infra?: { turns: TurnQueues; registry: Registry; pubsub: PubSub };
  /** MCP credential epochs (one MGET per dispatch). Default: Redis with the
   *  process-wide infra, in-process with injected infra (tests). */
  epochs?: McpCredEpochs;
  /** Whether a persona has enforced owner guardrails (only nodes with the
   *  capability may run its turns). Default: the verified snapshot. */
  needsGuardrails?: (tenant: string, persona: string) => Promise<boolean>;
  /** How long a turn waits for a guardrails-capable node before the thread
   *  gets a notice (ms). Default: SLAUDE_LABEL_UNSERVED_SECS, the unserved-label
   *  threshold. Poll cadence: guardrailPollMs (default 1 s). */
  guardrailWaitMs?: number;
  guardrailPollMs?: number;
  /** The box a session runs in, pinned at its first dispatch (null: not boxed).
   *  A throw refuses the turn. Default: the signed box set, only when SLAUDE_BOX is on. */
  box?: (ctx: { tenant: string; persona: string; sessionId: string }) => Promise<SessionBoxPin | null>;
  /** Forced refresh and the first-turn note, for a boxed session. Default: the signed
   *  box set and the registry. With an injected `box` and none given here: off. */
  boxRefresh?: BoxRefreshHooks | null;
  /** The pick among nodes that hold a cold boxed session's image, in [0, 1). Default Math.random. */
  random?: () => number;
}

export function makeQueueDispatch(agent: AgentManager, opts: QueueDispatchOpts = {}): QueueDispatch {
  const keys = opts.keys ?? makeKeys();
  const infra =
    opts.infra ??
    (() => {
      const redis = getRedis();
      return {
        turns: new TurnQueues({ connection: redis, keys }),
        registry: makeRegistry({ redis, keys }),
        pubsub: makePubSub({ redis, sub: getSubRedis(), keys }),
      };
    })();
  const { turns, registry, pubsub } = infra;
  const epochs = opts.epochs ?? (opts.infra ? localEpochs() : defaultEpochs());
  const followPollMs = opts.followPollMs ?? 300;
  const followMaxMs = opts.followMaxMs ?? 20 * 60_000;
  const followLingerMs = opts.followLingerMs ?? 3_000;

  type Follower = {
    deadline: number;
    /** Jobs whose outcome this follower still owes the UX pipeline. */
    jobs: Map<string, { queue: string }>;
    /**
     * Once-guard: jobIds whose done/error outcome has already been emitted —
     * by EITHER the stream re-emit OR the job-completion synthesizer, whichever
     * won the race. A turn's outcome fires exactly once per job. Keyed by the
     * unique (UUID) jobId, so it never wrongly suppresses a different job's
     * outcome and needs no per-window reset — the follower (and this Set) is
     * discarded once its loop ends.
     */
    outcomeEmitted: Set<string>;
  };
  const followers = new Map<string, Follower>();
  let closed = false;

  /**
   * Re-dispatch a job that failed with LABEL_MISMATCH to the persona's
   * CURRENT label queue (node labels spec §4.6): same messages and claims, a
   * fresh token signed for that label under a new job id, relabelAttempts + 1
   * so a second mismatch is shown instead of looping. Returns where it went,
   * null when another replica's follower did it (follow its marker), or
   * "failed" when the job's own token cannot be read back (shown as the
   * failure).
   */
  async function relabelRedispatch(failed: { id?: string; data: unknown }): Promise<{ queue: string; jobId: string } | null | "failed"> {
    const data = failed.data as TurnJob;
    const v = verifyJobToken(data.jobToken, { graceSec: Number.MAX_SAFE_INTEGER });
    if (!v.ok) return "failed";
    const label = runsOnFor(data.personaId);
    const newId = randomUUID();
    const { exp: _exp, iat: _iat, iat0: _iat0, ...claims } = v.claims;
    const jobToken = mintJobToken({ ...claims, label, job: newId });
    const res = await turns.redispatch(
      String(failed.id),
      { ...data, label, jobToken, relabelAttempts: (data.relabelAttempts ?? 0) + 1, enqueuedAt: Date.now() },
      label,
      newId,
    );
    if (!res) return null;
    console.log(`[dispatch] LABEL_MISMATCH job=${failed.id} re-dispatched to queue=${res.queue} job=${res.jobId}`);
    return { queue: res.queue, jobId: res.jobId };
  }

  /**
   * @param startAfter Stream id to read after when this call starts a new
   *   follower. It MUST be captured before the job was enqueued: see dispatch().
   *   Ignored when a follower for the session is already running, since that
   *   follower's own cursor is already earlier.
   */
  function followEvents(
    sessionId: string,
    job: { jobId: string; queue: string },
    startAfter: string | undefined,
  ): void {
    const existing = followers.get(sessionId);
    const deadline = Date.now() + followMaxMs;
    if (existing) {
      existing.deadline = Math.max(existing.deadline, deadline);
      existing.jobs.set(job.jobId, { queue: job.queue });
      // Do NOT reset the once-guard: it is keyed by unique jobId, so a new
      // turn's job simply isn't in it yet, and clearing it could let a
      // still-lagging stream outcome for a prior job re-fire.
      return;
    }
    const state: Follower = {
      deadline,
      jobs: new Map([[job.jobId, { queue: job.queue }]]),
      outcomeEmitted: new Set(),
    };
    followers.set(sessionId, state);
    void (async () => {
      // Events before startAfter belong to earlier turns whose UX was already
      // rendered (possibly by another replica), so they are skipped. The cursor
      // is NOT read here: by the time this runs the job is already enqueued, and
      // a fast node can have appended this turn's events, which would then be
      // skipped as backlog too.
      let lastId = startAfter;
      try {
        while (!closed && Date.now() < state.deadline) {
          try {
            for (const entry of await pubsub.readEvents(sessionId, lastId)) {
              lastId = entry.id;
              const e = entry.event as AgentEvent;
              if (!e || typeof e !== "object" || !("type" in e)) continue;
              // The gateway's own display events (an inbound Slack message shown
              // on the console's tail) are not agent events: never replayed.
              if ((e as { type: string }).type === "userMessage") continue;
              // LABEL_MISMATCH is held back: the job's failure decides whether
              // the turn is re-dispatched (silently) or shown (see below).
              if (e.type === "error" && e.code === "LABEL_MISMATCH") continue;
              if (e.type === "done" || e.type === "error") {
                // Authoritative turn outcome. Attribute it to a job still
                // awaiting one (outcomes are FIFO per session — turns are
                // serialized by the session lock) and emit exactly once. If
                // every in-flight job's outcome was already emitted — the
                // job-completion synthesizer beat the stream under lag —
                // suppress this duplicate re-emit so the user never gets a
                // second ✅/❌ for one turn.
                const target = [...state.jobs.keys()].find((id) => !state.outcomeEmitted.has(id));
                if (target === undefined) continue;
                state.outcomeEmitted.add(target);
                agent.emit("event", e.type === "error" ? { ...e, jobId: target } : e);
                // Turn finished — linger briefly for stragglers, then stop
                // (unless a new enqueue pushed the deadline out again).
                state.deadline = Math.min(state.deadline, Date.now() + followLingerMs);
              } else {
                agent.emit("event", e);
              }
            }
          } catch (e) {
            console.error(`[dispatch] event follower read failed session=${sessionId}:`, e);
          }
          // Job completion is the AUTHORITATIVE turn outcome: the stream is a
          // capped, trimmable UX feed (spec §4 — anything that must not be
          // lost does not ride it). If a job settles and the stream never
          // delivered its done/error (trimmed gap, node crash between emit
          // and append), synthesize the outcome so the reaction/status/error
          // pipeline still closes the turn for the user.
          for (const [jobId, ref] of [...state.jobs]) {
            try {
              const j = await turns.queue(ref.queue).getJob(jobId);
              const jstate = j ? await j.getState() : "missing";
              if (jstate === "completed" || jstate === "failed" || jstate === "missing") {
                // A move (relabel, label mismatch at claim, reaper) removes or
                // completes the job here: follow it to where it went rather
                // than closing the turn before it ran.
                const moved = await turns.movedTo(jobId).catch(() => null);
                if (moved && (moved.queue !== ref.queue || moved.jobId !== jobId)) {
                  state.jobs.delete(jobId);
                  if (!state.jobs.has(moved.jobId) && !state.outcomeEmitted.has(moved.jobId)) {
                    state.jobs.set(moved.jobId, { queue: moved.queue });
                  }
                  continue;
                }
                // getJob and getState are two reads: a job that settled between
                // them is a pre-failure snapshot with no failedReason. BullMQ
                // writes the state and the reason together, so a read taken
                // after the settled state was seen carries the reason.
                const settled = jstate === "missing" ? j : ((await turns.queue(ref.queue).getJob(jobId)) ?? j);
                const reason = (settled as { failedReason?: unknown } | undefined)?.failedReason;
                // LABEL_MISMATCH (node labels spec §4.6): the node may not
                // serve the agent (any more). Re-dispatch the turn ONCE to the
                // persona's current label and post nothing; a second mismatch
                // falls through to the one fixed message below.
                if (jstate === "failed" && reason === "LABEL_MISMATCH" && settled && ((settled.data as TurnJob).relabelAttempts ?? 0) < 1) {
                  const next = await relabelRedispatch(settled).catch((e) => {
                    console.error(`[dispatch] re-dispatch after LABEL_MISMATCH failed session=${sessionId} job=${jobId}:`, e);
                    return "failed" as const;
                  });
                  // Another replica's follower won the once-guard: its
                  // job-moved marker leads there on the next poll.
                  if (next === null) continue;
                  if (next !== "failed") {
                    state.jobs.delete(jobId);
                    if (!state.outcomeEmitted.has(next.jobId)) state.jobs.set(next.jobId, { queue: next.queue });
                    state.deadline = Math.max(state.deadline, Date.now() + followMaxMs);
                    continue;
                  }
                }
                state.jobs.delete(jobId);
                state.deadline = Math.min(state.deadline, Date.now() + followLingerMs);
                // Synthesize the outcome only if the stream didn't already
                // deliver (and re-emit) it for THIS job. Same once-guard the
                // stream path consults+sets, so whichever fires first wins and
                // the other is suppressed — no double done, double error, or
                // done+error for one job.
                if (!state.outcomeEmitted.has(jobId)) {
                  state.outcomeEmitted.add(jobId);
                  console.warn(
                    `[dispatch] events-stream gap session=${sessionId} job=${jobId} state=${jstate} — synthesizing turn outcome`,
                  );
                  // A typed failure travels as the job's failure reason
                  // (the node throws UnrecoverableError(code)); anything
                  // else is a plain TURN_FAILED.
                  agent.emit("event", (jstate === "failed"
                    ? { type: "error", sessionId, error: "turn failed on the node (job failed; events stream gap)", code: isFailureCode(reason) ? reason : "TURN_FAILED", jobId }
                    : { type: "done", sessionId }) as AgentEvent);
                }
              }
            } catch {
              /* job lookup is best-effort; the stream path still runs */
            }
          }
          await sleep(followPollMs);
        }
      } finally {
        followers.delete(sessionId);
      }
    })();
  }

  // Refresh (box spec, "Refresh semantics"). Asked only for a session that has a pin, so with boxes off nothing here runs.
  const refreshDeps: BoxRefreshDeps = {
    ...storedBoxRefreshDeps,
    // Queued behind another turn, or a node is running one: never refreshed now.
    turnInFlight: async (id) => (await turns.hasPending(id)) || (await registry.turnRunning(id)),
    // A dispatched session is warm on a node, never in this process: only the remote half of the route applies.
    reload: (id) => void routeReload(() => false, async (sid) => void (await pubsub.publishSessionReload(sid)), id),
    mark: (id, m) => registry.markBoxRefresh(id, m),
  };
  const boxRefresh: BoxRefreshHooks | null =
    opts.boxRefresh !== undefined
      ? opts.boxRefresh
      : opts.box
        ? null
        : {
            ifStale: (ctx, pin) => refreshIfStale(ctx, pin, refreshDeps),
            takeMark: (id) => registry.takeBoxRefresh(id),
            restoreMark: (id, m) => registry.markBoxRefresh(id, m),
          };
  let boxNotifier: ((n: BoxRefreshedNotice) => void) | null = null;

  const guardrailWaitMs = opts.guardrailWaitMs ?? env.labelUnservedSec() * 1000;
  const guardrailPollMs = opts.guardrailPollMs ?? 1000;

  /** The label's live nodes with their capability, once at least one has it;
   *  null when none does within the wait. */
  async function waitForCapableNodes(label: string, cap: string): Promise<Array<{ node: string; has: boolean }> | null> {
    const deadline = Date.now() + guardrailWaitMs;
    for (;;) {
      const nodes = await registry.liveNodesWithCap(label, cap);
      if (nodes.some((n) => n.has)) return nodes;
      if (Date.now() >= deadline || closed) return null;
      await sleep(Math.min(guardrailPollMs, Math.max(1, deadline - Date.now())));
    }
  }

  /** The thread is bound to a shared environment this turn may not use: not queued, not run locally, told once per thread per hour. */
  const sharedNoticeAt = new Map<string, number>();
  function refuseSharedEnv(sessionId: string, persona: string, tenantId: string, meta: DispatchMeta, refusal: { code: string; message: string }): void {
    emitAudit({
      tenantId, persona, actorKind: "system", actorId: "dispatch", action: "environment.refused", targetKind: "thread",
      targetId: meta.threadTs, decision: "refused", sessionId, channelId: meta.channelId, threadTs: meta.threadTs,
      summary: "the thread is bound to a shared environment this turn may not use; the turn was not dispatched",
      details: { agent: persona, code: refusal.code },
    });
    console.warn(`[dispatch] session=${sessionId} persona=${persona}: shared environment refused (${refusal.code}); not dispatched`);
    const key = `${meta.channelId}:${meta.threadTs}`;
    const now = Date.now();
    // The event is always emitted, so the message's reaction and status line settle; only the text is limited to once per thread per hour.
    const quiet = now - (sharedNoticeAt.get(key) ?? 0) < 60 * 60_000;
    if (!quiet) {
      sharedNoticeAt.set(key, now);
      if (sharedNoticeAt.size > 2000) sharedNoticeAt.delete(sharedNoticeAt.keys().next().value as string);
    }
    agent.emit("event", { type: "error", sessionId, error: refusal.message, code: refusal.code, ...(quiet ? { quiet: true } : {}) } as AgentEvent);
  }

  /** The persona's box could not be resolved or pinned: audited, and the thread is told. Nothing runs, and nothing runs unboxed in its place. */
  function refuseBoxUnavailable(sessionId: string, persona: string, tenantId: string, meta: DispatchMeta, e: unknown): void {
    const reason = e instanceof Error ? e.message : String(e);
    // Not boxable, and the deployment does not run it unboxed: its own audit row and notice, so an operator can tell it from a broken box.
    if (e instanceof BoxNotBoxableError) {
      emitAudit({
        tenantId, persona, actorKind: "system", actorId: "dispatch", action: "box.not_boxable", targetKind: "session",
        targetId: sessionId, decision: "refused", sessionId, channelId: meta.channelId, threadTs: meta.threadTs,
        summary: "the agent names a box, its provider credential form cannot be used from one, and unboxed runs are refused; the turn was not dispatched",
        details: { agent: persona, box: e.box, forms: [...e.forms] },
      });
      console.error(`[dispatch] session=${sessionId} persona=${persona}: not boxable (${e.forms.join(", ")}) and SLAUDE_BOX_UNBOXED=refuse; not dispatched`);
      agent.emit("event", { type: "error", sessionId, error: "the agent cannot be boxed and unboxed runs are refused", code: "BOX_NOT_BOXABLE" } as AgentEvent);
      return;
    }
    emitAudit({
      tenantId, persona, actorKind: "system", actorId: "dispatch", action: "box.unavailable", targetKind: "session",
      targetId: sessionId, decision: "refused", sessionId, channelId: meta.channelId, threadTs: meta.threadTs,
      summary: "the agent's box could not be resolved; the turn was not dispatched",
      details: { agent: persona, reason: reason.slice(0, 300) },
    });
    console.error(`[dispatch] session=${sessionId} persona=${persona}: box unavailable (${reason}); not dispatched`);
    agent.emit("event", { type: "error", sessionId, error: "the agent's box is unavailable", code: "BOX_UNAVAILABLE" } as AgentEvent);
  }

  /** No capable node in time: audited, and the thread is told (the turn is not queued). */
  async function refuseUnsupported(sessionId: string, persona: string, tenantId: string, meta: DispatchMeta, label: string, cap: string): Promise<void> {
    const channelSession = cap === CHANNEL_SESSION_CAPABILITY;
    if (cap === BOX_CAPABILITY || cap.startsWith("box-tier/")) {
      emitAudit({
        tenantId, persona, actorKind: "system", actorId: "dispatch", action: "box.node.unsupported", targetKind: "label",
        targetId: label, decision: "refused", sessionId, channelId: meta.channelId, threadTs: meta.threadTs,
        summary: `no node on label ${label} offers the sandbox this agent's box requires; the turn was not dispatched`,
        details: { agent: persona, label, capability: cap, waitedMs: guardrailWaitMs },
      });
      console.warn(`[dispatch] session=${sessionId} persona=${persona}: no ${cap} node on label ${label}; not dispatched`);
      agent.emit("event", { type: "error", sessionId, error: "no box-capable node", code: "BOX_UNSUPPORTED" } as AgentEvent);
      return;
    }
    emitAudit({
      tenantId,
      persona,
      actorKind: "system",
      actorId: "dispatch",
      action: "guardrail.node.unsupported",
      targetKind: "label",
      targetId: label,
      decision: "refused",
      sessionId,
      channelId: meta.channelId,
      threadTs: meta.threadTs,
      summary: `no node on label ${label} ${cap === SHARED_ENV_CAPABILITY ? "runs shared environments" : channelSession ? "runs channel sessions" : "applies owner guardrails"}; the turn was not dispatched`,
      details: { agent: persona, label, capability: cap, waitedMs: guardrailWaitMs },
    });
    console.warn(`[dispatch] session=${sessionId} persona=${persona}: no ${cap} node on label ${label}; not dispatched`);
    agent.emit("event", (cap === SHARED_ENV_CAPABILITY
      ? { type: "error", sessionId, error: "no shared-env-capable node", code: "SHARED_ENV_UNSUPPORTED" }
      : channelSession
        ? { type: "error", sessionId, error: "no channel-session-capable node", code: "CHANNEL_SESSION_UNSUPPORTED" }
        : { type: "error", sessionId, error: "no guardrails-capable node", code: "GUARDRAILS_UNSUPPORTED" }) as AgentEvent);
  }

  return {
    pubsub,
    turns,
    registry,

    async dispatch(session: SessionRow, text: string, meta: DispatchMeta): Promise<void> {
      // A fresh user message supersedes any lingering abort: an /abort whose
      // flag no node ever consumed (all nodes down, turn never claimed) must
      // not silently kill THIS turn at claim time.
      await pubsub.consumeAbortFlag(session.id).catch(() => {});
      const personaId = meta.personaId ?? "default";
      // The tenant reaches the node through the job payload AND the token claim,
      // which /v1 checks against the requested tenant. Explicit meta wins (the
      // transport resolved it from slack_apps); otherwise fall back to the
      // session's own column, absent on sqlite, and finally to 'default'.
      const tenantId = meta.tenantId ?? (session as { tenant_id?: string }).tenant_id ?? "default";
      // Pre-mint the BullMQ job id so the token's `job` claim matches the job
      // it rides on — /v1/jobs/:id/token-refresh binds on it. On coalesce the
      // messages join an EXISTING job which keeps its own (matching) token.
      const jobId = randomUUID();
      // Whose credentials this turn gets, decided here and nowhere else, by the
      // same rule the node uses for its config directory. A cron job's carried
      // identity wins: it keys on a synthetic thread with no lock of its own.
      // A failed lookup throws rather than defaulting to the agent, because
      // defaulting would run a 1:1 turn with the agent's shared credentials.
      // The lock rides the token for the node's session-mode block (a node has
      // no database): always present (null = unlocked) so a node can tell it
      // from a token minted by an older gateway.
      // A thread bound to a provisioned sandbox gets it started (or restarted
      // after an idle teardown) before its fingerprint is computed, so a new
      // sandbox reboots a warm session onto it. A failure is logged and the turn
      // still goes out: the node's boot then fails closed on the missing sandbox.
      if (env.remote.enabled()) {
        await ensureProvisioned(meta.channelId, meta.threadTs).catch((e) =>
          console.error(`[dispatch] session=${session.id} sandbox: ${e instanceof Error ? e.message : String(e)}`),
        );
      }
      // A channel session's turn has the trigger's ts as its thread, a message
      // at root: a /1on1 under that message does not touch the session.
      const identityThread = meta.channelSession ? channelSessionKey(meta.channelId) : meta.threadTs;
      const { runAsUser, lock: lockClaim, remote: remoteClaim, refused } = await threadIdentity(
        meta.channelId,
        identityThread,
        async () => meta.oauthUser ?? (await agent.resolveEffectiveIdentity(session.id, meta.channelId, identityThread)),
        { tenant: tenantId, persona: personaId, turnKind: turnKindOf(meta) },
      );
      // The thread is bound to a shared environment this turn may not use. Nothing runs, and nothing
      // runs on the server in its place: the thread is told once an hour.
      if (refused) {
        refuseSharedEnv(session.id, personaId, tenantId, meta, refused);
        return;
      }
      // Boxes: the session's box is pinned here, before the job exists, so the
      // node never chooses a digest. Off (the default) this reads nothing. A
      // box that cannot be resolved refuses the turn: it is never run unboxed.
      let boxPin: SessionBoxPin | null;
      try {
        boxPin = await (opts.box ?? sessionBoxPin)({ tenant: tenantId, persona: personaId, sessionId: session.id });
      } catch (e) {
        refuseBoxUnavailable(session.id, personaId, tenantId, meta, e);
        return;
      }
      // A forced box version makes an older pin stale: the session moves to the
      // current image here, before the job exists and never during a turn. A
      // suppressed message runs no turn, so it neither refreshes nor spends the note.
      let boxMark: BoxRefreshMark | null = null;
      if (boxPin && boxRefresh && !meta.suppress) {
        try {
          const moved = await boxRefresh.ifStale(
            { tenant: tenantId, persona: personaId, sessionId: session.id, channelId: meta.channelId, threadTs: meta.threadTs },
            { name: boxPin.name, digest: boxPin.digest },
          );
          if (moved) {
            boxPin = { ...boxPin, digest: moved.to };
            try {
              boxNotifier?.({ sessionId: session.id, meta, box: moved.box, note: moved.note });
            } catch (e) {
              console.error(`[dispatch] session=${session.id}: box refresh notice failed: ${e instanceof Error ? e.message : String(e)}`);
            }
          }
        } catch (e) {
          refuseBoxUnavailable(session.id, personaId, tenantId, meta, e);
          return;
        }
        // The first turn after a refresh (forced just now, or asked for with /box refresh) is told once.
        boxMark = await boxRefresh.takeMark(session.id).catch(() => null);
        if (boxMark && boxMark.to !== boxPin.digest) boxMark = null;
      }
      const turnText = boxMark ? boxRefreshedNote() + text : text;
      const boxCaps = boxPin ? requiredBoxCapabilities(boxPin.tier) : [];
      // The node label the persona runs on, signed into the token (the /v1
      // gate checks it against the node's credential) and carried in the payload.
      const label = runsOnFor(personaId);
      const jobToken = mintJobToken({
        label,
        tenant: tenantId,
        persona: personaId,
        session: session.id,
        team: meta.teamId,
        ...(meta.apiAppId ? { app: meta.apiAppId } : {}),
        ...(meta.origin ? { origin: meta.origin } : {}),
        channel: meta.channelId,
        thread: meta.threadTs,
        initiator: meta.userId,
        scope: "turn",
        job: jobId,
        runAs: encodeRunAs(runAsUser),
        lock: lockClaim,
        // Minted on every dispatch, remote mode or not: a warm node session
        // reboots when it changes, which is how a lock that flips locked↔open
        // reaches the session-mode instructions on a node. A follow-up that
        // coalesces into a waiting job keeps that job's token (and refresh
        // copies its claims), so runAs, lock and fingerprint are as of the
        // job's first message: at most that one job runs on the old lock.
        sessionConfigFp: sessionConfigFp({
          runAs: runAsUser ?? null,
          lock: lockClaim,
          remote: remoteClaim ?? null,
          mcpEpoch: await turnMcpEpoch({ tenant: tenantId, persona: personaId, team: meta.teamId, runAsUser }, epochs),
        }),
        ...(remoteClaim ? { remote: remoteClaim } : {}),
        ...(meta.backgroundRunId ? { bgRun: meta.backgroundRunId } : {}),
        // A fired thread hand-over carries caps but is not a wake: the tool plane gives it the thread session's normal tools.
        ...(meta.wake && meta.wake.kind !== "handover" && meta.backgroundRunId ? { wake: true } : {}),
        ...(meta.postTarget ? { post: meta.postTarget } : {}),
        ...(meta.origin === "slack" && /^\d+\.\d+$/.test(meta.eventTs) ? { inbound: meta.eventTs } : {}),
        ...(meta.implicit ? { implicit: true as const } : {}),
        ...(meta.channelType ? { channelType: meta.channelType } : {}),
      });
      // Routing (spec §2, node labels spec §4.6): warm + fresh on a node that
      // still carries the persona's label → that node's queue; anything else →
      // the label's queue. A node receiving a per-node job it no longer holds
      // cold-resumes locally — it never bounces. After a relabel the warm node
      // may lack the new label: its session is left to idle out.
      const loc = await registry.lookup(session.id);
      // Owner guardrails (version skew): an agent with enforced rules runs
      // only on a node that advertises the capability. A snapshot that cannot
      // be read is not decided here: the node's bundle fetch fails closed.
      // An agent.yaml persona needs a node that understands its definition.
      const needsDefinition = definitionNeedsNode(managedPersonaDefinition(personaId));
      // An agent that allows shared environments needs a node that applies the shared-environment rules.
      const needsShared = definitionNeedsSharedEnv(managedPersonaDefinition(personaId));
      const needs = boxCaps.length > 0 || !!meta.channelSession || needsDefinition || needsShared || (await (opts.needsGuardrails ?? personaNeedsGuardrails)(tenantId, personaId).catch(() => false));
      // A node with this capability is newer than the others, so it is the one waited for.
      // A box's tier is the newest capability of all, and the one a mixed fleet is least likely to offer.
      const cap = boxCaps.length ? boxCaps[boxCaps.length - 1]! : needsShared ? SHARED_ENV_CAPABILITY : meta.channelSession ? CHANNEL_SESSION_CAPABILITY : needsDefinition ? AGENT_DEFINITION_CAPABILITY : GUARDRAILS_CAPABILITY;
      // Every capability this turn needs, for the reaper (a re-pinned job goes only to a node that has all of them).
      const baseCap = needsShared ? SHARED_ENV_CAPABILITY : meta.channelSession ? CHANNEL_SESSION_CAPABILITY : needsDefinition ? AGENT_DEFINITION_CAPABILITY : GUARDRAILS_CAPABILITY;
      const requiredCaps = [...new Set([...(needsShared ? [SHARED_ENV_CAPABILITY] : []), ...(meta.channelSession ? [CHANNEL_SESSION_CAPABILITY] : []), ...(boxCaps.length ? [baseCap] : []), ...boxCaps, cap])];
      const warmOk = !!loc && loc.fresh && (await registry.nodeCarries(loc.node, label)) && (!needs || ((caps) => requiredCaps.every((c) => caps.has(c)))(await registry.nodeCaps(loc.node)));
      let target: TurnTarget = warmOk ? { node: loc!.node } : { label };
      if (needs && !warmOk) {
        const capable = await waitForCapableNodes(label, cap);
        if (capable === null) {
          // Not queued: the note is still owed to the turn that does run.
          if (boxMark && boxRefresh) await boxRefresh.restoreMark(session.id, boxMark).catch(() => {});
          await refuseUnsupported(session.id, personaId, tenantId, meta, label, cap);
          return;
        }
        // Mixed fleet: a node without the capability consumes the label queue
        // too, so the turn goes to a capable node's own queue instead.
        if (capable.some((n) => !n.has)) {
          const pool = capable.filter((n) => n.has);
          target = { node: pool[hashPick(session.id, pool.length)]!.node };
        }
      }
      // Boxes, a cold session (box spec, "Image build, pull and prewarm"): a node
      // that already holds the session's image starts it with one sandbox start
      // and no download, so the turn goes to one of those, at random, when it
      // also reported a free slot. Otherwise the label queue (or the capable
      // node chosen above): whichever node claims it pulls the image first.
      // This is a hint. The node's own admission check is the authority, and a
      // full node hands the job back to the label queue.
      if (boxPin && !warmOk) {
        const holders = (await (registry as Partial<Registry>).liveNodesWithBox?.(label, requiredCaps, boxPin.digest).catch(() => [])) ?? [];
        const ready = holders.filter((n) => n.hasDigest && n.free !== null && n.free > 0);
        // A parked session first: the node that holds its flushed local copies
        // resumes it with no download at all. Only while that node is live,
        // still serves the label and the box's tier, and reported a free slot.
        const parkedOn = await (registry as Partial<Registry>).parkedNode?.(session.id).catch(() => null);
        const parked = parkedOn ? holders.find((n) => n.node === parkedOn && n.free !== null && n.free > 0) : undefined;
        if (parked) target = { node: parked.node };
        else if (ready.length) target = { node: ready[Math.min(ready.length - 1, Math.floor((opts.random ?? Math.random)() * ready.length))]!.node };
      }
      // Capture the follower's cursor BEFORE the job becomes claimable. Once it
      // is enqueued a node can claim it and append the whole turn before the
      // follower starts; a cursor read after that point would treat this
      // turn's events as backlog and skip them. A failed read falls back to
      // following from the start of the stream, as a failed read did before.
      const startAfter = (await pubsub.lastEventId(session.id).catch(() => null)) ?? undefined;
      const res = await turns.enqueueTurn(
        {
          sessionId: session.id,
          tenantId,
          personaId,
          label,
          ...(meta.oauthUser ? { oauthUser: meta.oauthUser } : {}),
          ...(meta.backgroundRunId ? { bgRun: meta.backgroundRunId } : {}),
          ...(meta.wake ? { wake: meta.wake } : {}),
          // The reaper re-pins this job only to a capable node.
          ...(needs ? { requiresCaps: requiredCaps } : {}),
          // The agent's proactive folder is shared by heartbeat channel-post
          // threads: the node serialises turns there across nodes by this field.
          ...(isProactiveWorkspace(session.working_dir) ? { workspace: resolve(session.working_dir!) } : {}),
          messages: [
            { ts: meta.eventTs, user: meta.userId, text: turnText, ...(meta.suppress ? { suppress: true } : {}), ...(meta.implicit ? { implicit: true } : {}), ...(meta.guidance?.length ? { guidance: meta.guidance } : {}) },
          ],
          // Who sent it, from where: merged messages add theirs (TurnQueues).
          senders: [{ userId: meta.userId, teamId: meta.teamId || null, origin: meta.origin ?? null }],
          jobToken,
          enqueuedAt: Date.now(),
        },
        target,
        jobId,
      ).catch(async (e: unknown) => {
        // Not queued: the note is still owed to the turn that does run.
        if (boxMark && boxRefresh) await boxRefresh.restoreMark(session.id, boxMark).catch(() => {});
        throw e;
      });
      console.log(
        `[dispatch] session=${session.id} queue=${res.queue} job=${res.jobId} coalesced=${res.coalesced}`,
      );
      followEvents(session.id, { jobId: res.jobId, queue: res.queue }, startAfter);
    },

    async abort(sessionId: string): Promise<void> {
      await pubsub.publishAbort(sessionId);
    },

    async reload(sessionId: string, prompt?: string): Promise<void> {
      await pubsub.publishSessionReload(sessionId, prompt);
    },

    onBoxRefreshed(fn: (n: BoxRefreshedNotice) => void): void {
      boxNotifier = fn;
    },

    async close(): Promise<void> {
      closed = true;
      followers.clear();
      await pubsub.close().catch(() => {});
      await turns.close().catch(() => {});
    },
  };
}
