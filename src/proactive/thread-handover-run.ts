/**
 * What a fired hand-over is made of (spec 2026-12-17, Firing): the ledger run, the envelope, the caps, and
 * the fire-time recheck over a fresh read of the thread. The gateway supplies how a turn reaches the thread's
 * own session (`HandoverTransport`) and the checks only it can answer (`HandoverEnv`); this file never
 * imports the gateway.
 *
 * The turn is the thread session's own, origin cron, and carries no person: nobody asked it. Its note, from
 * the channel watcher, is data. Its ledger run is the pass `thread-handover`, which counts in the proactive
 * pool; the run's scope names the thread and holds the note, so `/heartbeat status` can list it.
 */
import type { WebClient } from "@slack/web-api";
import { spendLeft } from "../background/budget";
import { budgetConfigFor } from "../background/config";
import { renderPassPrompt } from "../background/prompts";
import { finishSkillCheck, startSkillCheck } from "../background/skill-check";
import * as OneOnOne from "../db/one-on-one";
import type { SessionRow } from "../db/schema";
import * as Sessions from "../db/sessions";
import { neutraliseEnvelopeTags } from "../gateway/core/channel-session";
import { personaDefaultModel } from "../persona/registry";
import { threadQuietMinutesFor, threadsModeFor } from "../soul/threads-mode";
import { line } from "./post";
import { readThreadFacts, recheckHandover, type HandoverDeps, type HandoverItem, type HandoverRule } from "./thread-handover";
import type { FireDeps } from "./thread-handover-fire";
import type { HandoverEnv } from "./wake-tools";
import { handoverCaps, type WakeRunOptions } from "./wake";

/** Where a fired turn goes: the thread's own session, never the channel's. */
export interface HandoverTarget {
  teamId: string;
  channelId: string;
  threadTs: string;
  personaId: string | undefined;
  /** The agent's own id: the turn carries no person. */
  agentId: string;
  appId: string | null;
}

/** How a fired turn reaches its session (the gateway implements it). */
export interface HandoverTransport {
  /**
   * Hand the turn to the thread's session, carrying its open run and caps. Throws when it fails before the
   * turn began. `lateFailure` is called when the hand-over fails after this resolved but before the turn began.
   */
  dispatch(target: HandoverTarget, envelope: string, run: { runId: string; agentId: string }, caps: WakeRunOptions, lateFailure: (e: unknown) => void): Promise<void>;
}

export interface HandoverRunDeps {
  transport: HandoverTransport;
  env: HandoverEnv;
  /** The client that reads the thread, as the persona. */
  client(a: { personaId: string; appId: string | null; teamId: string }): WebClient;
  now?: () => Date;
  startRun?: typeof startSkillCheck;
  finishRun?: typeof finishSkillCheck;
  left?: (personaId: string, agentId: string, now: Date) => Promise<number>;
  stopped(): boolean;
  sleep?: (ms: number) => Promise<void>;
}

const NOTE_IN_SCOPE = 200;

/** The ledger scope of a hand-over: `thread:<channel>/<thread ts>#<note>`. The note is one line, `/heartbeat status` shows it. */
export const handoverScope = (channel: string, threadTs: string, note: string): string => `thread:${channel}/${threadTs}#${line(note, NOTE_IN_SCOPE)}`;

/** The thread and the note of a hand-over run's scope, or null for any other scope. */
export function parseHandoverScope(scope: string): { channel: string; threadTs: string; note: string } | null {
  const m = /^thread:([^/#]+)\/([^#]+)#(.*)$/s.exec(scope);
  return m ? { channel: m[1]!, threadTs: m[2]!, note: m[3]! } : null;
}

const named = (personaId: string): string | undefined => (personaId && personaId !== "default" ? personaId : undefined);

/** The guards' dependencies for a fire-time recheck of one item: one Slack read, no claim. */
function recheckDeps(item: HandoverItem, session: SessionRow, d: HandoverRunDeps): HandoverDeps {
  const unused = (): never => {
    throw new Error("not used at fire time");
  };
  const teamId = session.slack_team_id ?? "";
  const client = d.client({ personaId: item.personaId, appId: session.slack_app_id ?? null, teamId });
  return {
    mode: () => threadsModeFor(named(item.personaId), item.channel),
    session: async () => {
      const s = await Sessions.findById(item.sessionId);
      return s ? { id: s.id, engaged: !!s.engaged } : null;
    },
    authorAllowed: (userId) => d.env.authorAllowed({ userId, channel: item.channel, threadTs: item.threadTs, personaId: item.personaId, teamId }),
    locked: async () => (await OneOnOne.find(item.channel, item.threadTs)) !== null,
    busy: (s) => d.env.busy(s),
    quietMinutes: () => threadQuietMinutesFor(named(item.personaId), item.channel),
    now: d.now ?? (() => new Date()),
    facts: () => readThreadFacts(client, item.channel, item.threadTs, item.agentId),
    claimed: unused,
    claim: unused,
    release: unused,
    wakeCount: unused,
    maxPerWake: unused,
    dayCount: unused,
    maxPerDay: unused,
    budgetOk: unused,
  };
}

/** The fire's side of a hand-over: recheck, start, give a claim back. */
export function handoverFireDeps(d: HandoverRunDeps, release: (item: HandoverItem) => Promise<void>): FireDeps {
  const now = d.now ?? (() => new Date());
  const startRun = d.startRun ?? startSkillCheck;
  const finishRun = d.finishRun ?? finishSkillCheck;
  const sessionOf = async (item: HandoverItem): Promise<SessionRow | null> => Sessions.findById(item.sessionId);
  return {
    recheck: async (item) => {
      const session = await sessionOf(item);
      return session ? recheckHandover(recheckDeps(item, session, d), item) : "no-session";
    },
    start: async (item, lateFailure) => {
      const session = await sessionOf(item);
      if (!session?.slack_team_id) throw new Error("the thread's session is gone");
      const at = now();
      const left = await (d.left ?? ((p, a, t) => spendLeft(budgetConfigFor(p), a, "thread-handover", t)))(item.personaId, item.agentId, at);
      const run = await startRun({ personaId: item.personaId, model: personaDefaultModel(named(item.personaId)), scope: handoverScope(item.channel, item.threadTs, item.note), pass: "thread-handover" });
      if (!run.ok) {
        if (run.reason === "budget") return { started: false, rule: "budget" as HandoverRule };
        throw new Error("no priced model to run the turn on");
      }
      const envelope = renderPassPrompt("thread-handover", {
        NOW: at.toISOString(),
        TIME_ZONE: budgetConfigFor(item.personaId).timeZone,
        LAST: new Date(Number(item.lastTs) * 1000).toISOString(),
        NOTE: neutraliseEnvelopeTags(line(item.note, NOTE_IN_SCOPE)),
      });
      try {
        await d.transport.dispatch(
          { teamId: session.slack_team_id, channelId: item.channel, threadTs: item.threadTs, personaId: named(item.personaId), agentId: item.agentId, appId: session.slack_app_id ?? null },
          envelope,
          { runId: run.runId, agentId: run.agentId },
          handoverCaps(left),
          (e) => {
            // The turn never began: its run closes at no cost, then the caller gives the claim back.
            void finishRun({ runId: run.runId, agentId: run.agentId, usage: {}, outcome: "error", pass: "thread-handover" }).catch(() => {});
            lateFailure(e);
          },
        );
      } catch (e) {
        await finishRun({ runId: run.runId, agentId: run.agentId, usage: {}, outcome: "error", pass: "thread-handover" }).catch(() => {});
        throw e;
      }
      return { started: true as const };
    },
    release,
    stopped: d.stopped,
    sleep: d.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))),
  };
}

