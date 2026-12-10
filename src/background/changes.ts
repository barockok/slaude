/**
 * What a finished learning run changed, found by code (never by asking the
 * model): skills written, pages saved, lessons added or changed, and how much
 * of the day a nightly review saw. One small JSON document per run, kept on the
 * run's ledger row (`background_runs.changes`), one log line per run and a
 * counter per kind.
 *
 * A name that reaches a log line or Slack is neutralised first: only letters,
 * digits, dot, dash and underscore survive, so a skill name cannot inject
 * markup, a mention or a line break.
 */
import { m as metric } from "../metrics";

export interface SkillChange {
  name: string;
  /** The version before the run, or null when the run created the skill. */
  from: number | null;
  /** The version the run left. */
  to: number;
}

export interface RunChanges {
  skills?: SkillChange[];
  /** Skills retired (the weekly review). */
  retired?: string[];
  /** Pages the run saved (a count; the slugs are kept up to a cap). */
  pages?: number;
  pageSlugs?: string[];
  /** Lines added to, and rewritten or dropped from, the lessons page. Absent: not measured. */
  lessonsAdded?: number;
  lessonsChanged?: number;
  /** Nightly review: people or places this run covered (1 per run) and whether it saw less than the whole day (1) or not (0). */
  reviewed?: number;
  cutShort?: number;
}

export const CHANGE_KINDS = ["skill_new", "skill_updated", "skill_retired", "page_saved", "lesson_added", "lesson_changed"] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

const MAX_SLUGS = 20;
const MAX_SKILLS = 30;
const NAME_MAX = 64;

/** A name that is safe in a log line and in Slack text. */
export const safeName = (s: string): string => String(s).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, NAME_MAX);

export function changeCounts(c: RunChanges): Record<ChangeKind, number> {
  const skills = c.skills ?? [];
  return {
    skill_new: skills.filter((s) => s.from === null).length,
    skill_updated: skills.filter((s) => s.from !== null).length,
    skill_retired: c.retired?.length ?? 0,
    page_saved: c.pages ?? 0,
    lesson_added: c.lessonsAdded ?? 0,
    lesson_changed: c.lessonsChanged ?? 0,
  };
}

export const hasChanges = (c: RunChanges): boolean => Object.values(changeCounts(c)).some((n) => n > 0);

/** The stable `key=value` tail of a run's log line. */
export function logFields(c: RunChanges): string {
  const n = changeCounts(c);
  const out = [`skills_new=${n.skill_new}`, `skills_updated=${n.skill_updated}`];
  const skills = c.skills ?? [];
  if (skills.length > 0) out.push(`skills=${skills.map((s) => `${safeName(s.name)}(${s.from === null ? "new" : `v${s.from}->v${s.to}`})`).join(",")}`);
  out.push(`pages=${n.page_saved}`);
  if (c.lessonsAdded !== undefined || c.lessonsChanged !== undefined) out.push(`lessons_added=${n.lesson_added}`, `lessons_changed=${n.lesson_changed}`);
  if (c.retired && c.retired.length > 0) out.push(`skills_retired=${c.retired.length}`);
  if (c.reviewed !== undefined) out.push(`reviewed=${c.reviewed}`);
  if (c.cutShort !== undefined) out.push(`cut_short=${c.cutShort}`);
  if (!hasChanges(c)) out.push("changed=none");
  return out.join(" ");
}

export function serializeChanges(c: RunChanges): string {
  const j: RunChanges = { ...c };
  if (j.pageSlugs) j.pageSlugs = j.pageSlugs.slice(0, MAX_SLUGS);
  if (j.skills) j.skills = j.skills.slice(0, MAX_SKILLS);
  if (j.retired) j.retired = j.retired.slice(0, MAX_SKILLS);
  return JSON.stringify(j);
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : undefined);
const strs = (v: unknown): string[] | undefined => (Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : undefined);

/** A ledger row's `changes` text, or null when there is none or it is not JSON. A malformed field is left out. */
export function parseChanges(text: string | null | undefined): RunChanges | null {
  if (!text) return null;
  let j: Record<string, unknown>;
  try {
    const p = JSON.parse(text);
    if (p === null || typeof p !== "object" || Array.isArray(p)) return null;
    j = p as Record<string, unknown>;
  } catch {
    return null;
  }
  const out: RunChanges = {};
  if (Array.isArray(j.skills)) {
    const skills = j.skills.flatMap((s): SkillChange[] => {
      const r = s as { name?: unknown; from?: unknown; to?: unknown };
      return typeof r?.name === "string" && typeof r.to === "number" && (r.from === null || typeof r.from === "number") ? [{ name: r.name, from: r.from as number | null, to: r.to }] : [];
    });
    out.skills = skills;
  }
  const retired = strs(j.retired);
  if (retired) out.retired = retired;
  const pages = num(j.pages);
  if (pages !== undefined) out.pages = pages;
  const slugs = strs(j.pageSlugs);
  if (slugs) out.pageSlugs = slugs;
  for (const k of ["lessonsAdded", "lessonsChanged", "reviewed", "cutShort"] as const) {
    const v = num(j[k]);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/**
 * One log line and the counters for a finished run. Only runs that did the
 * work: a run refused by the budget changed nothing because it never ran, and
 * says so elsewhere.
 */
export function reportRunChanges(a: { agentId: string; pass: string; outcome: string; costUsd: number; changes: RunChanges }): void {
  if (a.outcome === "skipped-budget") return;
  console.log(`[background] agent=${a.agentId} pass=${a.pass} outcome=${a.outcome} cost=${a.costUsd.toFixed(4)} ${logFields(a.changes)}`);
  const labels = { agent: a.agentId, pass: a.pass };
  const counts = changeCounts(a.changes);
  let any = false;
  for (const kind of CHANGE_KINDS) {
    if (counts[kind] > 0) {
      metric.learningChangesTotal.inc({ ...labels, kind }, counts[kind]);
      any = true;
    }
  }
  if (!any) metric.learningChangesTotal.inc({ ...labels, kind: "none" });
  if (a.pass === "nightly-review" && (a.changes.cutShort ?? 0) > 0) metric.nightlyReviewCutShortTotal.inc({ agent: a.agentId }, a.changes.cutShort);
}
