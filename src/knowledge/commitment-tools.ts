/**
 * `commitment_close` and `commitment_list` (slaude_kb). commitment_close is the
 * only way a commitment of another memory than the turn's own is closed.
 *
 * A commitment is closed in the memory that holds it, so every reader of that
 * memory sees it closed. The write needs no approval card because nothing the
 * model wrote reaches the page but a short reason: the rest is a fixed
 * template (type, status, supersedes, and the original's thread and
 * beneficiary).
 */
import * as Commitments from "../db/commitments";
import { sameAt } from "../access/wired";
import { auditCommitmentClosed } from "../audit/events";
import { hasPlacePrefix } from "../memory/place-id";
import { parseThread } from "../proactive/due";
import { brainCall } from "./brain";
import {
  foreignToPlace,
  isClosed,
  namesUser,
  openCommitmentPages,
  pageReader,
  scanCommitments,
  type CommitmentPage,
  type CommitmentScan,
} from "./commitment-pages";
import { soleSlackSender, type GateInput, type TurnSender } from "./gated-dispatch";
import { composePage } from "./memory-pages";
import { SUPERSEDED_TAG, getPageOrNull } from "./memory-trail";
import { humanizeBrainError, type BrainToolDeps } from "./mcp-tools";
import { AGENT_SOURCE, agentSourceId, noPerson, storeKind, underLock, type BrainScope } from "./scope";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
const ok = (v: unknown): ToolResult => ({ content: [{ type: "text", text: typeof v === "string" ? v : JSON.stringify(v, null, 2) }] });
const err = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

/** The most characters of a close reason kept as the page's body. */
export const CLOSE_REASON_MAX = 300;
const SUMMARY_MAX = 200;
const LIST_MAX = 50;

export const COMMITMENT_ACCESS_REFUSAL =
  "refused: this commitment can be closed from its own channel, by the person it was promised to, or by a manager or approver. A turn nobody asked for closes only commitments of its own channel.";
export const COMMITMENT_LOCKED_REFUSAL = "refused: in a /1on1, only a commitment in this person's own memory can be closed";

/** Who is asking, as far as the close rule cares. */
interface Caller {
  /** Nobody asked for this turn (a wake, cron or background turn). */
  unattended: boolean;
  channelId: string;
  threadKey: string;
  /** The turn's memory place, or null. */
  place: string | null;
  /** The one Slack person whose own turn this is, or null. */
  sender: TurnSender | null;
}

function callerOf(g: GateInput, scope: BrainScope): Caller {
  const unattended = noPerson(g) || !g.interactive;
  const threadKey = g.threadKey ?? "";
  return {
    unattended,
    threadKey,
    channelId: threadKey.split(":")[0] ?? "",
    place: hasPlacePrefix(scope.sourceId) ? scope.sourceId : null,
    sender: !unattended && g.origin === "slack" ? soleSlackSender(g) : null,
  };
}

/**
 * The close rule: the commitment is in this turn's place or names a thread of
 * this channel; or the asker is who it was promised to, a manager or an
 * approver. An unattended turn never reaches another channel's commitment.
 */
async function mayClose(p: CommitmentPage, who: Caller, g: GateInput, d: BrainToolDeps): Promise<boolean> {
  const thread = parseThread(p.meta.thread);
  if (thread && who.channelId === thread.channelId) return true;
  if (who.unattended) return !thread && p.source === who.place;
  if (p.source === who.place) return true;
  const sender = who.sender;
  if (!sender) return false;
  const beneficiary = p.meta.beneficiary?.trim().replace(/^<@([^|>]+)(\|[^>]*)?>$/, "$1").replace(/^@/, "");
  if (beneficiary && (await sameAt({ site: "commitment_tools.beneficiary", persona: g.agentId, teamId: sender.teamId, userId: sender.userId, otherUserId: beneficiary }))) return true;
  if (d.privileged) return d.privileged(sender.userId, thread?.channelId ?? who.channelId);
  return g.isManager;
}

/** A source a close may write into without a card: the turn's own write target, or the agent's own memory. */
function writable(source: string, g: GateInput, base: BrainScope): boolean {
  const kind = storeKind(source);
  if (kind === "place") return true;
  if (kind === "personal") return source === base.sourceId;
  return source === AGENT_SOURCE || source === agentSourceId(g.agentId);
}

const threadRank = (p: CommitmentPage, who: Caller): number => {
  if (p.source === who.place) return 0;
  if (p.meta.thread?.trim() === who.threadKey) return 1;
  if (parseThread(p.meta.thread)?.channelId === who.channelId) return 2;
  if (p.source.startsWith("agent-")) return 3;
  return p.source === AGENT_SOURCE ? 4 : 5;
};

const oneLine = (s: string, max: number): string => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : t.slice(0, max - 1) + "…";
};

/** A slug as the tools take it: `x` means `commitments/x`. */
const fullSlug = (slug: string): string => {
  const s = slug.trim().toLowerCase();
  return s.includes("/") ? s : `commitments/${s}`;
};

/** Tell the commitment index about close pages. Best effort: the page is the truth. */
async function index(d: BrainToolDeps, pages: Array<{ slug: string; content: string; source: string }>, scope: BrainScope): Promise<void> {
  if (!d.onWritten || pages.length === 0) return;
  try {
    await d.onWritten(pages, scope);
  } catch (e) {
    console.error(`[brain] commitment_close: post-write hook failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** The closing pages that name `slug`. */
const closersOf = (slug: string, scans: readonly CommitmentScan[]): CommitmentPage[] =>
  scans.flatMap((s) => s.pages).filter((p) => isClosed(p.meta.status) && p.meta.supersedes === slug);

/**
 * Whether `closer` was written after `open` was last written, so it closes
 * this promise and not an earlier one at the same slug. `as_of` is only a date,
 * used when the store gives no write times.
 */
const writtenAfter = (closer: CommitmentPage, open: CommitmentPage): boolean =>
  closer.updatedAt !== undefined && open.updatedAt !== undefined
    ? closer.updatedAt >= open.updatedAt
    : !(closer.meta.as_of && open.meta.as_of && closer.meta.as_of < open.meta.as_of);

/** A closing page as the index reads it. */
const forIndex = (p: CommitmentPage) => ({
  slug: p.slug,
  source: p.source,
  content: ["---", "type: commitment", `status: ${p.meta.status}`, `supersedes: ${JSON.stringify(p.meta.supersedes)}`, "---", ""].join("\n"),
});

export const commitmentHandlers = {
  async commitment_close(p: { slug: string; status: "done" | "dropped"; reason: string }, d: BrainToolDeps): Promise<ToolResult> {
    const slug = fullSlug(p.slug);
    const reason = oneLine(p.reason, CLOSE_REASON_MAX);
    if (!reason) return err("refused: commitment_close needs a reason");
    try {
      const call = d.call ?? brainCall;
      const gate = await d.gate();
      const base = await d.scope();
      const scans = await scanCommitments(pageReader(call, base), base);
      const who = callerOf(gate, base);
      const open = openCommitmentPages(scans)
        .filter((c) => c.slug === slug)
        .sort((a, b) => threadRank(a, who) - threadRank(b, who));
      if (open.length === 0) {
        if (!scans.some((s) => s.slugs.has(slug))) return err(`no commitment ${slug} in what this turn can read (see commitment_list)`);
        // Closed already: settle an index row a page written by hand may have left open.
        await index(d, closersOf(slug, scans).map(forIndex), base);
        return ok({ slug, result: "already closed or superseded; nothing was written" });
      }
      let target: CommitmentPage | undefined;
      for (const c of open) {
        if (await mayClose(c, who, gate, d)) {
          target = c;
          break;
        }
      }
      if (!target) return err(COMMITMENT_ACCESS_REFUSAL);
      const source = target.source;
      if (underLock(gate) && source !== base.sourceId) return err(COMMITMENT_LOCKED_REFUSAL);
      if (!writable(source, gate, base)) {
        return err(`refused: ${slug} is in ${storeKind(source)} memory, which is not written without approval; use memory_save there, with a new slug and supersedes ${slug}`);
      }
      const scope: BrainScope = { ...base, sourceId: source, allowedSources: [source], ...(hasPlacePrefix(source) ? { placeAgent: base.placeAgent ?? gate.agentId } : {}) };
      // A closing page already there is an earlier call that did not finish: only the tag and the index are left.
      // One written before the commitment closed an earlier promise at this slug, not this one.
      const written = closersOf(slug, scans)
        .filter((c) => c.source === source && writtenAfter(c, target))
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
      const status = written && isClosed(written.meta.status) ? written.meta.status : p.status;
      let page = written?.slug ?? `${slug}-${p.status}`;
      let content: string;
      if (written) content = forIndex(written).content;
      else {
        for (let n = 2; await getPageOrNull(call, page, scope); n++) page = `${slug}-${p.status}-${n}`;
        const { thread, beneficiary } = target.meta;
        const composed = composePage(
          { slug: page, content: reason, type: "commitment", supersedes: slug, fields: { beneficiary: beneficiary ?? "unknown", ...(thread ? { thread } : {}), status: p.status } },
          new Date(),
        );
        if ("error" in composed) return err(composed.error);
        content = composed.content;
        await call("put_page", { slug: page, content }, scope);
      }
      try {
        await call("add_tag", { slug, tag: SUPERSEDED_TAG }, scope);
      } catch (e) {
        return err(`commitment_close wrote ${page}, but tagging ${slug} as ${SUPERSEDED_TAG} failed (${e instanceof Error ? e.message : String(e)}). Retry the same commitment_close call.`);
      }
      await index(d, [{ slug: page, content, source }], { ...base, sourceId: source });
      const ctx = d.auditCtx?.() ?? {};
      auditCommitmentClosed({
        ...ctx,
        channelId: who.channelId || null,
        threadTs: who.threadKey.split(":")[1] ?? null,
        ...(who.sender ? { userId: who.sender.userId } : { agentId: gate.agentId }),
        source,
        slug,
        page,
        status,
        // A reused page holds an earlier call's reason, not this one's.
        ...(written ? { reused: true } : { reason }),
      });
      return ok({ closed: slug, source, status, page, ...(written ? { reused: true } : {}) });
    } catch (e) {
      return err(humanizeBrainError("commitment_close", e));
    }
  },

  /**
   * Open commitments, from the pages (not every one is indexed): the sources
   * and place filter of `<open-commitments>`, and of those, the ones that
   * block would show this turn plus the ones this turn may close.
   */
  async commitment_list(_: Record<string, never>, d: BrainToolDeps): Promise<ToolResult> {
    try {
      const gate = await d.gate();
      const base = await d.scope();
      const scans = await scanCommitments(pageReader(d.call ?? brainCall, base), base);
      const who = callerOf(gate, base);
      const speaker = who.sender?.userId;
      const shown: CommitmentPage[] = [];
      for (const p of openCommitmentPages(scans)) {
        if (foreignToPlace(p, { placesOn: gate.placesOn, agentSource: agentSourceId(gate.agentId), channelId: who.channelId })) continue;
        const involved = p.meta.thread?.trim() === who.threadKey || (speaker !== undefined && (namesUser(p.meta.promiser, speaker) || namesUser(p.meta.beneficiary, speaker)));
        if (involved || (await mayClose(p, who, gate, d))) shown.push(p);
      }
      if (shown.length === 0) return ok("No open commitments in what this turn can read.");
      shown.sort((a, b) => (b.meta.as_of ?? "").localeCompare(a.meta.as_of ?? "") || a.slug.localeCompare(b.slug));
      const out = await Promise.all(
        shown.slice(0, LIST_MAX).map(async (p) => {
          // The index is extra detail: a page without a row, or a database that does not answer, still lists.
          const row = await Commitments.get({ agentId: gate.agentId, source: p.source, slug: p.slug }).catch(() => null);
          return {
            slug: p.slug,
            source: p.source,
            status: "open",
            ...(p.meta.thread ? { thread: p.meta.thread } : {}),
            ...(p.meta.due ? { due: p.meta.due } : {}),
            ...(row?.status === "open" ? { next_check: new Date(row.nextCheckAt).toISOString() } : {}),
            ...(p.meta.beneficiary ? { beneficiary: p.meta.beneficiary } : {}),
            summary: oneLine(p.body, SUMMARY_MAX) || p.slug,
          };
        }),
      );
      return ok(shown.length > LIST_MAX ? { commitments: out, more: shown.length - LIST_MAX } : { commitments: out });
    } catch (e) {
      return err(humanizeBrainError("commitment_list", e));
    }
  },
};

