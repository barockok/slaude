/**
 * Reading commitment pages across the memories a turn may read. Shared by the
 * per-turn `<open-commitments>` block and the commitment tools. A commitment is
 * retired only within its own memory, by the `superseded` tag.
 */
import { parseThread } from "../proactive/due";
import { readPageRecord } from "./memory-pages";
import { getPageOrNull, supersededSlugs, type BrainOpCall } from "./memory-trail";
import { AGENT_SOURCE, type BrainScope } from "./scope";

/** Max commitment pages listed per source. */
export const COMMITMENT_LIST_LIMIT = 500;

export interface PageReader {
  call: BrainOpCall;
  superseded(source: string): Promise<Set<string>>;
  page(slug: string, source: string): Promise<ReturnType<typeof readPageRecord>>;
}

export interface CommitmentPage {
  source: string;
  slug: string;
  meta: Record<string, string>;
  body: string;
  /** When the memory store last wrote the page, if its records say. */
  updatedAt?: number;
}

export interface CommitmentScan {
  source: string;
  /** Every commitment slug the source lists, retired ones included. */
  slugs: Set<string>;
  /** The pages not superseded in their own source, open or not. */
  pages: CommitmentPage[];
}

const only = (scope: BrainScope, source: string): BrainScope => ({ ...scope, sourceId: source, allowedSources: [source] });

/** A plain reader, one source per read. */
export function pageReader(call: BrainOpCall, scope: BrainScope): PageReader {
  return {
    call,
    superseded: (source) => supersededSlugs(call, scope, [source]),
    page: (slug, source) => getPageOrNull(call, slug, only(scope, source)).then(readPageRecord),
  };
}

/** The sources scanned for commitments: what the scope reads, `kb-*` wikis (never memory) left out. */
export const commitmentSources = (scope: Pick<BrainScope, "allowedSources">): string[] => [...new Set(scope.allowedSources)].filter((s) => !s.startsWith("kb-"));

export async function scanSource(r: PageReader, scope: BrainScope, source: string): Promise<CommitmentScan> {
  const [rows, tagged] = await Promise.all([
    r.call("list_pages", { type: "commitment", limit: COMMITMENT_LIST_LIMIT }, only(scope, source)),
    r.superseded(source),
  ]);
  const slugs = new Set(
    (Array.isArray(rows) ? rows : [])
      .map((row) => (row as { slug?: unknown } | null)?.slug)
      .filter((s): s is string => typeof s === "string"),
  );
  const read = await Promise.all([...slugs].filter((s) => !tagged.has(s)).map(async (slug) => ({ slug, pg: await r.page(slug, source) })));
  const pages: CommitmentPage[] = [];
  for (const { slug, pg } of read) {
    if (!pg || pg.superseded || pg.meta.type !== "commitment") continue;
    pages.push({ source, slug, meta: pg.meta, body: pg.body, ...(pg.updatedAt !== undefined ? { updatedAt: pg.updatedAt } : {}) });
  }
  return { source, slugs, pages };
}

export const scanCommitments = (r: PageReader, scope: BrainScope): Promise<CommitmentScan[]> =>
  Promise.all(commitmentSources(scope).map((s) => scanSource(r, scope, s)));

/** True when a memory the scope reads, other than `writeSource`, holds a commitment at `slug`. */
export async function isCommitmentElsewhere(call: BrainOpCall, scope: BrainScope, slug: string, writeSource: string): Promise<boolean> {
  const r = pageReader(call, scope);
  for (const source of commitmentSources(scope)) {
    if (source !== writeSource && (await r.page(slug, source))?.meta.type === "commitment") return true;
  }
  return false;
}

export const isClosed = (status: string | undefined): status is "done" | "dropped" => status === "done" || status === "dropped";

/** The commitments of these scans that are still open. */
export const openCommitmentPages = (scans: readonly CommitmentScan[]): CommitmentPage[] => scans.flatMap((s) => s.pages).filter((p) => p.meta.status === "open");

/**
 * With memory places on, the persona-wide slice still holds older pages: one
 * whose thread names another channel belongs to that place and is hidden here.
 */
export function foreignToPlace(p: CommitmentPage, at: { placesOn?: boolean; agentSource: string; channelId: string }): boolean {
  if (at.placesOn !== true || (p.source !== at.agentSource && p.source !== AGENT_SOURCE)) return false;
  const thread = parseThread(p.meta.thread);
  return thread !== null && thread.channelId !== at.channelId;
}

/** A person as a promiser/beneficiary value: the bare id, `@id` or a `<@id>` mention. */
export function namesUser(value: string | undefined, speaker: string): boolean {
  if (value === undefined) return false;
  const v = value.trim();
  return v === speaker || v === `@${speaker}` || v.includes(`<@${speaker}>`);
}
