/**
 * The stale-run sweep (ruling C): a background run still open long after any
 * pass could take lost its finish (a crashed process, a dead node, a token that
 * could not be refreshed). It is ended as `error`, keeping its provisional cost
 * (the start estimate, or what its priced turns recorded), so it never counts
 * as free and never stays open in the ledger.
 *
 *   skill-check   open over SKILL_CHECK_STALE_MS (1 h: a check turn is minutes at most);
 *   channel-compact  the same hour (a compaction is minutes, and it holds its channel until it ends);
 *   every other   open over RUN_STALE_MS (2 h: a pass is bounded by its max-turns cap).
 *
 * The scheduler calls it every tick.
 */
import * as Runs from "../db/background-runs";
import { m as metric } from "../metrics";
import { settleCompactRun } from "../proactive/compact-settle";
import { settleWakeRun } from "../proactive/wake-settle";
import { SKILL_CHECK, SKILL_CHECK_STALE_MS } from "./skill-check";

/** A non-skill-check run open longer than this lost its finish. */
export const RUN_STALE_MS = 2 * 60 * 60_000;

const staleAfter = (pass: string): number => (pass === SKILL_CHECK || pass === "channel-compact" ? SKILL_CHECK_STALE_MS : RUN_STALE_MS);

/** End every stale open run as `error`. Returns how many ended. */
export async function sweepStaleRuns(now: Date = new Date()): Promise<number> {
  const t = now.getTime();
  const ended = new Map<string, number>();
  for (const r of await Runs.listOpenAll(t - Math.min(SKILL_CHECK_STALE_MS, RUN_STALE_MS))) {
    if (r.startedAt >= t - staleAfter(r.pass)) continue;
    if (!(await Runs.finishOpen(r.id, { agentId: r.agentId, pass: r.pass }, { tokens: r.tokens, costUsd: r.costUsd, outcome: "error" }))) continue;
    const labels = { agent: r.agentId, pass: r.pass };
    metric.backgroundRunsTotal.inc({ ...labels, outcome: "error" });
    if (r.costUsd > 0) metric.backgroundCostUsdTotal.inc(labels, r.costUsd);
    // A channel wake that lost its finish: its row's open run closes, and the channel counts a failure.
    if (r.pass === "heartbeat-wake" && r.scope.startsWith("channel:")) {
      await settleWakeRun({ agentId: r.agentId, runId: r.id, scope: r.scope, outcome: "error", costUsd: r.costUsd, now: t }).catch((e) =>
        console.error(`[background] agent=${r.agentId} pass=${r.pass}: could not settle the lost wake: ${e instanceof Error ? e.message : String(e)}`),
      );
    }
    // A compaction that lost its finish: the channel is freed and counts a failure.
    if (r.pass === "channel-compact") {
      await settleCompactRun({ agentId: r.agentId, runId: r.id, outcome: "error", costUsd: r.costUsd, startedAt: r.startedAt, now: t }).catch((e) =>
        console.error(`[background] agent=${r.agentId} pass=${r.pass}: could not settle the lost compaction: ${e instanceof Error ? e.message : String(e)}`),
      );
    }
    ended.set(r.pass, (ended.get(r.pass) ?? 0) + 1);
  }
  let n = 0;
  for (const [pass, k] of ended) {
    n += k;
    console.warn(`[background] pass=${pass}: ${k} run(s) open for over ${staleAfter(pass) / 3600_000} h ended as error; their recorded cost stays`);
  }
  return n;
}
