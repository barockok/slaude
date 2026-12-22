/**
 * Reading commitment pages across the memories a turn may read, and the one
 * rule by which a closing page in one memory retires an open commitment in
 * another. Shared by the per-turn `<open-commitments>` block, the commitment
 * tools and (the thread rule) the commitment index.
 *
 * Within one memory the `superseded` tag stays the authority. Across memories
 * no tag can be set from the writer's side, so a done or dropped page whose
 * `supersedes` names the slug is read as the retirement.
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
    pages.push({ source, slug, meta: pg.meta, body: pg.body });
  }
  return { source, slugs, pages };
}

export const scanCommitments = (r: PageReader, scope: BrainScope): Promise<CommitmentScan[]> =>
  Promise.all(commitmentSources(scope).map((s) => scanSource(r, scope, s)));

export const isClosed = (status: string | undefined): status is "done" | "dropped" => status === "done" || status === "dropped";

/**
 * The collision guard between memories, which may each hold
 * `commitments/report`: when both pages name a thread it must be the same one.
 * When either names none, the slug is enough only if the closing page's own
 * source holds no commitment of that slug, open or closed (else the closing
 * page closed that one).
 */
export function threadsAllow(closerThread: string | undefined, openThread: string | undefined, closerSourceHolds: boolean): boolean {
  const a = closerThread?.trim();
  const b = openThread?.trim();
  if (a && b) return a === b;
  return !closerSourceHolds;
}

/**
 * The page of another source that retires `open`, or null. A closing page older
 * than the open one does not count: the promise was made again since.
 */
export function retiredElsewhere(open: CommitmentPage, scans: readonly CommitmentScan[]): CommitmentPage | null {
  for (const s of scans) {
    if (s.source === open.source) continue;
    for (const c of s.pages) {
      if (!isClosed(c.meta.status) || c.meta.supersedes !== open.slug) continue;
      if (c.meta.as_of && open.meta.as_of && c.meta.as_of < open.meta.as_of) continue;
      if (threadsAllow(c.meta.thread, open.meta.thread, s.slugs.has(open.slug))) return c;
    }
  }
  return null;
}

/** The open commitments of these scans that nothing retires. */
export const openCommitmentPages = (scans: readonly CommitmentScan[]): CommitmentPage[] =>
  scans.flatMap((s) => s.pages).filter((p) => p.meta.status === "open" && retiredElsewhere(p, scans) === null);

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
