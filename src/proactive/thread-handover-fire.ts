/**
 * Firing the hand-overs a wake queued (spec 2026-12-17, Firing). A wake only queues; this file takes
 * its queue once the wake's ledger run is settled and fires each item, one at a time, never from inside
 * the wake's tool call (the wake holds the one-turn-at-a-time proactive folder in mono).
 *
 * The gateway registers the firer at start and removes it at stop. With none registered (a process
 * that is shutting down, or one that cannot run a turn) nothing fires and each claim is given back, so
 * a later wake may take the thread again.
 *
 * A claim is given back when the item does not start: the recheck refused it, the budget refused it,
 * or the dispatch failed before the turn began. Once a turn has started its claim is never released.
 */
import { m as metric } from "../metrics";
import { dropHandoverQueue, handoverQueueFor, slotClaims, type HandoverItem, type HandoverRule } from "./thread-handover";

/** What the gateway supplies for one item. */
export interface FireDeps {
  /** The guards that can change since the tool call, from a fresh read. `null`: the fire may go on. */
  recheck(item: HandoverItem): Promise<HandoverRule | null>;
  /**
   * Dispatch the item's turn into the thread's own session. `started: false` carries the rule that refused
   * it before anything ran (the budget). Throws when it failed before the turn began. `lateFailure` is called
   * if the dispatch fails after this resolved but before the turn began (mono hands the turn over unawaited).
   */
  start(item: HandoverItem, lateFailure: (e: unknown) => void): Promise<{ started: true } | { started: false; rule: HandoverRule }>;
  /** Give the claim back, so a later wake may take the thread again. */
  release(item: HandoverItem): Promise<void>;
  /** The process is shutting down: nothing more fires. */
  stopped(): boolean;
  sleep(ms: number): Promise<void>;
}

/** A busy session may be only the wake's own turn still settling: asked again a few times before it counts. */
export const BUSY_RETRIES = 3;
export const BUSY_RETRY_MS = 2_000;

const log = (msg: string) => console.log(`[thread-handover] ${msg}`);

const refusal = (rule: HandoverRule): string => `refused:recheck-${rule}`;

/** Fire the items in order. One item's failure never stops the next. Never throws. */
export async function fireHandovers(items: readonly HandoverItem[], deps: FireDeps): Promise<void> {
  for (const item of items) {
    const count = (result: string) => metric.threadHandoverTotal.inc({ agent: item.agentId, result });
    const giveBack = (why: string) =>
      deps.release(item).catch((e) => console.error(`[thread-handover] could not release the claim of ${item.channel}/${item.threadTs} (${why}): ${e instanceof Error ? e.message : String(e)}`));
    try {
      if (deps.stopped()) {
        await giveBack("shutting down");
        continue;
      }
      let rule = await deps.recheck(item);
      for (let i = 0; rule === "busy" && i < BUSY_RETRIES && !deps.stopped(); i++) {
        await deps.sleep(BUSY_RETRY_MS);
        rule = await deps.recheck(item);
      }
      if (deps.stopped()) {
        await giveBack("shutting down");
        continue;
      }
      if (rule) {
        count(refusal(rule));
        log(`${item.channel}/${item.threadTs}: not fired, ${rule}`);
        await giveBack(rule);
        continue;
      }
      const r = await deps.start(item, (e) => {
        count("failed");
        console.error(`[thread-handover] ${item.channel}/${item.threadTs}: the turn did not start: ${e instanceof Error ? e.message : String(e)}`);
        void giveBack("did not start");
      });
      if (!r.started) {
        count(`refused:${r.rule}`);
        await giveBack(r.rule);
        continue;
      }
      count("fired");
    } catch (e) {
      count("failed");
      console.error(`[thread-handover] ${item.channel}/${item.threadTs}: could not fire: ${e instanceof Error ? e.message : String(e)}`);
      await giveBack("failed to start");
    }
  }
}

/** Fires one wake's items, in order. Registered by the gateway. */
export type HandoverFirer = (items: HandoverItem[]) => Promise<void>;
let firer: HandoverFirer | null = null;

/** Register the firer; returns the function that removes it (at shutdown). */
export function setHandoverFirer(fn: HandoverFirer): () => void {
  firer = fn;
  return () => {
    if (firer === fn) firer = null;
  };
}

/**
 * The wake run's turn has ended, whatever the outcome (a result, a cap, a failure, a lost finish the
 * sweep closed): take its queue once, drop it, and fire what it holds. Safe to call again for the same
 * run (the second call finds nothing). Never throws.
 */
export async function drainHandovers(runId: string): Promise<void> {
  try {
    const items = handoverQueueFor(runId).list();
    dropHandoverQueue(runId);
    if (items.length === 0) return;
    const fire = firer;
    if (!fire) {
      // Nothing may fire (shutting down): the claims go back, so a later wake may hand the threads over.
      for (const i of items) await slotClaims(i.agentId).release(i.claimKey).catch(() => {});
      log(`${items.length} hand-over(s) of run ${runId} not fired: shutting down`);
      return;
    }
    await fire(items);
  } catch (e) {
    console.error(`[thread-handover] could not drain run ${runId}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
