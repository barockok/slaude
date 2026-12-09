/**
 * What a channel session's model calls read (spec 2026-12-09 section 6a): input tokens by kind,
 * `fresh` (full price), `cache_read` (about a tenth) and `cache_write`, per call type. The share
 * `cache_read / (fresh + cache_read + cache_write)` says whether the stable prefix works.
 *
 * Counted on the gateway side only, in both roles, from what it already knows:
 *   - a wake and a compaction: when the ledger run finishes (`finishSkillCheck`), with the run's whole usage;
 *   - a normal turn: on the `tokenUsage` event, with the usage the result summed over the turn's model
 *     calls (the last call's prompt when an older node did not send the sum).
 * A suppressed recording has zero usage and counts nothing.
 */
import * as Sessions from "../db/sessions";
import { isChannelSessionKey } from "../gateway/core/channel-session";
import { backgroundAgentId } from "../background/skill-check";
import { m as metric } from "../metrics";

export type InputCall = "wake" | "turn" | "compact";
export interface InputCounts { fresh: number; cacheRead: number; cacheWrite: number }

const positive = (n: number): boolean => Number.isFinite(n) && n > 0;

/** Add one call's counts to the counter. Zero kinds add nothing. */
export function countChannelInput(agent: string, call: InputCall, c: InputCounts): void {
  const kinds: Array<[string, number]> = [["fresh", c.fresh], ["cache_read", c.cacheRead], ["cache_write", c.cacheWrite]];
  for (const [kind, n] of kinds) if (positive(n)) metric.channelSessionInputTokens.inc({ agent, call, kind }, n);
}

/** A ledger run's token counts (the ledger's names) as input counts. */
export const countsOfTokens = (t: { input: number; cache_read: number; cache_write: number }): InputCounts => ({ fresh: t.input, cacheRead: t.cache_read, cacheWrite: t.cache_write });

/**
 * A normal turn of a channel session ended. Any other session, a session that is gone and a turn with no
 * input are left alone. Never throws.
 */
export async function noteTurnInput(h: { sessionId: string; counts: InputCounts }): Promise<void> {
  const { fresh, cacheRead, cacheWrite } = h.counts;
  if (!positive(fresh) && !positive(cacheRead) && !positive(cacheWrite)) return;
  try {
    const row = await Sessions.findById(h.sessionId);
    if (!row?.slack_channel_id || !isChannelSessionKey(row.slack_thread_ts)) return;
    countChannelInput(await backgroundAgentId(row.persona_id || "default"), "turn", h.counts);
  } catch (e) {
    console.warn(`[channel-input] turn of session ${h.sessionId} not counted: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** The counts a `tokenUsage` event carries: the turn's summed usage, else the snapshot's last call. */
export function countsOfEvent(e: { snapshot: { inputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number }; turnInput?: InputCounts }): InputCounts {
  return e.turnInput ?? { fresh: e.snapshot.inputTokens, cacheRead: e.snapshot.cacheReadInputTokens, cacheWrite: e.snapshot.cacheCreationInputTokens };
}
