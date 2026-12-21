/**
 * Text and flow behind `/kb status` and `/kb refresh [label]`. The gateway
 * checks who may run them and where the brain lives; this module only reads
 * the refresh state and runs the refresh.
 */
import { paths } from "../config/home";
import { declaredKbs, kbRefreshRunning, readKbState, refreshKbs, type KbRefreshResult, type RefreshOptions } from "./kb-refresh";
import { loadKbs } from "./loader";
import { shortSha } from "../install/git";

export const KB_NOT_LOCAL = "Knowledge bases are managed by the brain server here, so `/kb` does nothing on this agent.";

const ALREADY = "A knowledge refresh is already running. Try again when it finishes.";

function line(r: KbRefreshResult): string {
  const move = r.from && r.to && r.from !== r.to ? `${shortSha(r.from)} to ${shortSha(r.to)}` : r.to ? shortSha(r.to) : "no commit";
  return `- \`${r.label}\`: ${r.outcome} (${move})${r.error ? `, error: ${r.error}` : ""}`;
}

export function kbResultsText(results: KbRefreshResult[]): string {
  if (results.length === 0) return "Nothing to refresh.";
  return `Knowledge refresh done:\n${results.map(line).join("\n")}`;
}

/** One row per KB: label, commit, last refresh, outcome and last error. */
export function kbStatusText(home: string = paths.home, now: number = Date.now()): string {
  const state = readKbState(home);
  const labels = [...new Set([...declaredKbs(home).map((d) => d.label), ...loadKbs().map((k) => k.label)])].sort();
  if (labels.length === 0) return "No knowledge bases.";
  const rows = labels.map((label) => {
    const s = state[label];
    if (!s) return `- \`${label}\`: not refreshed yet`;
    const ago = Math.max(0, Math.round((now - s.at) / 60_000));
    return `- \`${label}\`: ${s.commit ? shortSha(s.commit) : "no commit"}, ${s.outcome} at ${new Date(s.at).toISOString()} (${ago} min ago)${s.error ? `, last error: ${s.error}` : ""}`;
  });
  return `Knowledge bases:\n${rows.join("\n")}`;
}

export interface KbRefreshStart {
  /** Answer now. */
  first: string;
  /** Whether a refresh was started. */
  started: boolean;
  /** Resolves with the final text once the refresh ended (already resolved when none started). */
  done: Promise<string>;
}

/** Start `/kb refresh [label]`. The refresh runs in the background; `done` carries its report. */
export function startKbRefresh(label: string | undefined, opts: RefreshOptions = {}): KbRefreshStart {
  const home = opts.home ?? paths.home;
  const known = [...new Set([...declaredKbs(home).map((d) => d.label), ...loadKbs().map((k) => k.label)])];
  if (label && !known.includes(label)) {
    return { first: `No knowledge base named \`${label}\`. Known: ${known.length ? known.map((l) => `\`${l}\``).join(", ") : "none"}.`, started: false, done: Promise.resolve("") };
  }
  if (kbRefreshRunning()) return { first: ALREADY, started: false, done: Promise.resolve("") };
  const count = label ? 1 : known.length;
  const done = refreshKbs({ ...opts, ...(label ? { labels: [label] } : {}) }).then((r) =>
    r.status === "already-running" ? ALREADY : kbResultsText(r.results),
  );
  return { started: true, first: `Refreshing ${count} knowledge base${count === 1 ? "" : "s"}.`, done };
}
