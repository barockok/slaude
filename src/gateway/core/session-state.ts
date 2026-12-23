/**
 * What the current session is: one read-only builder for the `session_state`
 * tool and the `/session` command. It writes nothing, and a value it cannot
 * resolve reads "unknown" rather than failing the call. The builder asks Slack
 * nothing; only the `/session` rendering looks up names, to show in place of ids.
 */
import { deniedAt, roleAt, sameAt, someSameAt } from "../../access/wired";
import { loadGrants } from "../../access/role";
import { getBuildInfo } from "../../build-info";
import { env } from "../../config/env";
import * as OneOnOne from "../../db/one-on-one";
import * as Sessions from "../../db/sessions";
import type { TurnOrigin } from "../../knowledge/gated-dispatch";
import { placeFor } from "../../memory/place";
import { personaAgentId } from "../../persona/agent-slice";
import { envelopeTrust, soulDataFor } from "../../soul/per-persona";
import { effectiveMandateIn, personaMandateText } from "../../soul/persona-mandates";
import { proactiveFor } from "../../soul/proactive";
import { threadsModeFor } from "../../soul/threads-mode";
import { engageFor } from "../engage/setting";
import type { NameContext, SlackNames } from "../panel/slack-names";
import { isChannelSessionKey } from "./channel-session";

export interface SessionStateInput {
  /** Persona NAME; absent or "default" is the default persona. */
  personaId?: string;
  /** Absent when the conversation has no session yet. */
  sessionId?: string;
  channelId: string;
  threadTs?: string;
  teamId?: string;
  apiAppId?: string;
  /** Slack `channel_type` of the conversation, when an inbound event told it. */
  channelType?: string;
  /** Who the turn answers, or who ran the command. */
  userId?: string;
  origin?: TurnOrigin;
  /** Nobody is in the turn (a wake, a cron run, a background check). */
  unattended?: boolean;
  /** The turn posts at the channel root (a channel session). */
  channelRoot?: boolean;
  surface: string;
  voice?: boolean;
  cronJobId?: string;
}

export interface SessionStateDeps {
  /** Who may decide an approval card posted here (ApprovalGate.describeApprovers). */
  approvers(req: { channel: string; threadTs: string; summary: string; persona?: string; app: { apiAppId?: string; teamId?: string } }): Promise<{ ids: string[]; anyone: boolean; scoped?: { id: string; scope: string }[] }>;
  /** The model a session row runs on (AgentManager.effectiveModelOf). */
  model(row: { model: string; persona_id?: string | null }): string;
}

export type SpeakerRole = "manager" | "backup manager" | "manager (grant)" | "approver" | "member" | "none" | "unattended" | "unknown";

export interface SessionState {
  agent: { persona: string; name?: string; agentId: string; version: string; model: string };
  surface: string;
  session: { kind: string; id?: string; channelId: string; channelType: string; threadTs?: string; trust: string; memoryPlace: string };
  oneOnOne: string;
  people: { manager: string; backupManager: string; approvers: string; scopedApprovers?: string; speaker?: string; speakerRole: SpeakerRole; canApprove?: string };
  channel: { engage: string; proactive: string; threads: string; mandate: string };
}

const UNKNOWN = "unknown";

async function safe<T>(what: string, f: () => T | Promise<T>, fallback: T): Promise<T> {
  try {
    return await f();
  } catch (e) {
    console.warn(`[session-state] could not resolve ${what}: ${e instanceof Error ? e.message : typeof e}`);
    return fallback;
  }
}

const mention = (id: string | undefined): string => (id ? `<@${id}>` : "none configured");

/** Slack's `channel_type` in plain words; without one, only a DM can be told by its id. */
function channelTypeName(channelType: string | undefined, channelId: string): string {
  if (channelType === "im") return "dm";
  if (channelType === "group") return "private";
  if (channelType === "channel" || channelType === "mpim") return channelType;
  return channelId.startsWith("D") ? "dm" : UNKNOWN;
}

export async function buildSessionState(i: SessionStateInput, deps: SessionStateDeps): Promise<SessionState> {
  const persona = i.personaId || "default";
  const personaId = persona === "default" ? undefined : persona;
  const isDM = i.channelType ? i.channelType === "im" : i.channelId.startsWith("D");
  const row = i.sessionId ? await safe("the session row", () => Sessions.findById(i.sessionId!), null) : null;
  const soul = await safe("the soul", () => soulDataFor(persona), null);
  const agentId = await safe("the agent id", () => personaAgentId(persona), UNKNOWN);

  const kind = i.channelRoot || isChannelSessionKey(row?.slack_thread_ts) ? "channel session" : isDM ? "DM" : "thread session";

  const memoryPlace = await safe(
    "the memory place",
    async () => {
      if (!env.memory.placesOn(persona)) return "off";
      const p = await placeFor({
        agentId: personaAgentId(persona),
        teamId: i.teamId || null,
        channel: i.channelId,
        threadTs: i.threadTs ?? null,
        personaId: i.personaId ?? null,
        ...(i.cronJobId ? { cronJobId: i.cronJobId } : {}),
      });
      return p.kind === "place" ? p.source : `${UNKNOWN} (${p.reason})`;
    },
    UNKNOWN,
  );

  const oneOnOne = await safe(
    "the 1on1 lock",
    async () => {
      const lock = i.threadTs ? await OneOnOne.find(i.channelId, i.threadTs) : null;
      if (!lock) return "off";
      return lock.open_scope === null ? `locked (to <@${lock.locked_user}>)` : `open (owner <@${lock.locked_user}>)`;
    },
    UNKNOWN,
  );

  const approvers = await safe(
    "the approvers",
    () => deps.approvers({ channel: i.channelId, threadTs: i.threadTs ?? "", summary: "", persona: personaId, app: { apiAppId: i.apiAppId, teamId: i.teamId } }),
    null,
  );
  const scoped = approvers?.scoped ?? [];
  const approverLine = !approvers
    ? UNKNOWN
    : approvers.anyone
      ? "none configured, so anyone may decide an approval here"
      : approvers.ids.length
        ? approvers.ids.map((id) => `<@${id}>`).join(", ")
        : scoped.length
          ? "no catch-all; a plan outside every scope may be decided by any scoped approver"
          : "nobody";
  const scopedLine = scoped.map((a) => `<@${a.id}> (${a.scope})`).join("; ");

  // A panel turn's speaker is an operator, not a Slack user: it has no role here.
  const unattended = i.unattended === true;
  const speaker = !unattended && i.origin !== "panel" ? i.userId : undefined;
  const speakerRole = await safe<SpeakerRole>(
    "the speaker's role",
    async () => {
      if (unattended) return "unattended";
      if (!speaker) return UNKNOWN;
      const teamId = i.teamId;
      const role = await roleAt({ site: "session_state.role", persona, teamId, userId: speaker, channelId: i.channelId, grants: await loadGrants(persona) });
      if (role === "manager") {
        if (await sameAt({ site: "session_state.manager_same", persona, teamId, userId: speaker, otherUserId: soul?.manager.userId })) return "manager";
        const backup = soul?.backupManager.userId;
        if (backup && (await sameAt({ site: "session_state.backup_same", persona, teamId, userId: speaker, otherUserId: backup }))) return "backup manager";
        return "manager (grant)";
      }
      return role ?? "none";
    },
    UNKNOWN,
  );

  // A separate fact from the role: whether a click on a card here would count.
  const canApprove = speaker
    ? await safe(
        "whether the speaker can approve",
        async () => {
          if (!approvers) return UNKNOWN;
          const teamId = i.teamId;
          const named = (ids: string[]) => someSameAt(ids, (other) => ({ site: "session_state.approver_same", persona, teamId, userId: speaker, otherUserId: other }));
          // A card with no list admits anyone the persona does not deny.
          if (approvers.anyone) return (await deniedAt({ site: "session_state.denied", persona, teamId, userId: speaker, grants: await loadGrants(persona) })) ? "no" : "yes";
          if (await named(approvers.ids)) return "yes";
          const mine: string[] = [];
          for (const a of scoped) if (await named([a.id])) mine.push(a.scope);
          return mine.length ? `yes, only for a plan in their scope (${mine.join("; ")})` : "no";
        },
        UNKNOWN,
      )
    : undefined;

  const channel = {
    engage: isDM ? "not applicable (DM)" : await safe("the engage setting", () => { const e = engageFor(personaId, i.channelId); return `${e.level} (mode ${e.mode})`; }, UNKNOWN),
    proactive: await safe("proactive", () => (proactiveFor(persona, i.channelId).enabled ? "on" : "off"), UNKNOWN),
    threads: isDM ? "not applicable (DM)" : await safe("the threads mode", () => threadsModeFor(personaId, i.channelId), UNKNOWN),
    mandate: await safe(
      "the scoped mandate",
      () => {
        const applied = effectiveMandateIn(personaMandateText(personaId), i.channelId).applied;
        return applied ? `scoped, ${applied.boundary} (${applied.mode})` : "global only";
      },
      UNKNOWN,
    ),
  };

  return {
    agent: {
      persona,
      ...(soul?.identity?.name ? { name: soul.identity.name } : {}),
      agentId,
      version: await safe("the version", () => getBuildInfo().version, UNKNOWN),
      model: await safe("the model", () => deps.model({ model: row?.model ?? "", persona_id: row?.persona_id ?? persona }) || UNKNOWN, UNKNOWN),
    },
    surface: i.origin === "panel" ? "panel" : i.voice ? `${i.surface} (voice call)` : i.surface,
    session: {
      kind,
      ...(i.sessionId ? { id: i.sessionId } : {}),
      channelId: i.channelId,
      channelType: channelTypeName(i.channelType, i.channelId),
      ...(i.threadTs ? { threadTs: i.threadTs } : {}),
      // The panel's envelope is always restricted.
      trust: i.origin === "panel" ? "restricted" : await safe("the trust class", () => envelopeTrust(persona, i.channelId, isDM), UNKNOWN),
      memoryPlace,
    },
    oneOnOne,
    people: {
      manager: soul ? mention(soul.manager.userId) : UNKNOWN,
      backupManager: soul ? mention(soul.backupManager.userId) : UNKNOWN,
      approvers: approverLine,
      ...(scopedLine ? { scopedApprovers: scopedLine } : {}),
      ...(speaker ? { speaker: `<@${speaker}>` } : {}),
      speakerRole,
      ...(canApprove ? { canApprove } : {}),
    },
    channel,
  };
}

/** The state as labelled lines. Every reader gets every field: what to repeat is the agent's call. */
export function formatSessionState(s: SessionState, channelLabel?: string): string {
  return [
    "agent:",
    `  persona: ${s.agent.persona}${s.agent.name ? ` (${s.agent.name})` : ""}`,
    `  agent id: ${s.agent.agentId}`,
    `  slaude version: ${s.agent.version}`,
    `  model: ${s.agent.model}`,
    `surface: ${s.surface}`,
    "session:",
    `  kind: ${s.session.kind}`,
    `  session id: ${s.session.id ?? "none yet"}`,
    `  channel: ${channelLabel ? `${channelLabel} (${s.session.channelId})` : s.session.channelId} (${s.session.channelType})`,
    `  thread_ts: ${s.session.threadTs ?? "none"}`,
    `  trust: ${s.session.trust}`,
    `  memory place: ${s.session.memoryPlace}`,
    `1on1: ${s.oneOnOne}`,
    "people:",
    `  manager: ${s.people.manager}`,
    `  backup manager: ${s.people.backupManager}`,
    `  approvers here: ${s.people.approvers}`,
    ...(s.people.scopedApprovers ? [`  scoped approvers (only for a plan in their area): ${s.people.scopedApprovers}`] : []),
    `  speaker: ${s.people.speaker ? `${s.people.speaker} (${s.people.speakerRole})` : s.people.speakerRole}`,
    ...(s.people.canApprove ? [`  can approve cards here: ${s.people.canApprove}`] : []),
    "channel config:",
    `  engage: ${s.channel.engage}`,
    `  proactive: ${s.channel.proactive}`,
    `  threads: ${s.channel.threads}`,
    `  mandate: ${s.channel.mandate}`,
  ].join("\n");
}

/** Names to show beside ids in the `/session` block. */
export interface SessionStateNames {
  users: ReadonlyMap<string, string>;
  channel?: string;
}

const MENTION = /<@([A-Z0-9]+)(?:\|[^>]*)?>/g;
/** Most people looked up for one answer (each is a cached Slack call). */
const MAX_NAMES = 25;
/** Slack cuts a message's text past 40,000 characters, which would lose the closing fence. */
const MAX_BLOCK_BODY = 39_000;

/**
 * The names behind the ids in a state, within one overall deadline. What has not
 * answered by then (or failed) is left out; the lookup goes on and fills the cache.
 */
export async function resolveSessionNames(
  s: SessionState,
  names: Pick<SlackNames, "userName" | "channelLabel">,
  ctx: NameContext,
  deadlineMs: number,
): Promise<SessionStateNames> {
  const users = new Map<string, string>();
  let channel: string | undefined;
  const ids = [...new Set(Array.from(formatSessionState(s).matchAll(MENTION), (m) => m[1]!))].slice(0, MAX_NAMES);
  const lookups = [
    ...ids.map(async (id) => {
      const name = await names.userName(id, ctx).catch(() => null);
      if (name) users.set(id, name);
    }),
    (async () => {
      const label = await names.channelLabel(s.session.channelId, ctx).catch(() => null);
      // A bare "DM" says nothing the channel type does not.
      if (label && label !== "DM") channel = label;
    })(),
  ];
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([Promise.all(lookups), new Promise<void>((r) => (timer = setTimeout(r, deadlineMs)))]);
  clearTimeout(timer);
  return { users: new Map(users), ...(channel ? { channel } : {}) };
}

/**
 * The same lines in a Slack code block, for a person. Slack renders no mention
 * there, so each reads `Display Name (U…)`, or the bare id without a name.
 */
export function formatSessionStateBlock(s: SessionState, names: SessionStateNames): string {
  const oneLine = (v: string) => v.replace(/\s+/g, " ");
  let body = formatSessionState(s, names.channel && oneLine(names.channel))
    .replace(MENTION, (_, id: string) => {
      const name = names.users.get(id);
      return name ? `${oneLine(name)} (${id})` : id;
    })
    // No value may close the fence early.
    .replace(/`{3,}/g, (run) => "'".repeat(run.length))
    // Slack's control characters, so a name cannot ping or link; they render as typed.
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  if (body.length > MAX_BLOCK_BODY) body = `${body.slice(0, MAX_BLOCK_BODY)}\n(cut)`;
  return `\`\`\`\n${body}\n\`\`\``;
}
