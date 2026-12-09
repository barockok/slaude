/**
 * Channel session auto-compaction: the decisions (spec 2026-12-09). Pure: no model,
 * no database. How big a channel session is, and whether it is time to compact it, are
 * code's decisions. This module only decides; what is done with the answer is in
 * channel-compact-consider.ts.
 */
import { env } from "../config/env";
import { compactAtFor } from "../soul/compact-at";
import type { CompactState } from "../db/channel-wake-state";

/** Characters per token until a session's own ratio is measured. Channel text is dense in ids and tags. */
export const DEFAULT_CHARS_PER_TOKEN = 2.5;

/** How long two failures in a row pause a channel's compaction. */
export const PAUSE_MS = 24 * 3_600_000;

/** The estimated context size: the last exact size plus what was recorded since, over the session's ratio. */
export function estimateTokens(state: Pick<CompactState, "ctxTokensExact" | "ctxRecordedChars" | "ctxCharsPerToken"> | null, defaultRatio = DEFAULT_CHARS_PER_TOKEN): number {
  if (!state) return 0;
  const ratio = state.ctxCharsPerToken && state.ctxCharsPerToken > 0 ? state.ctxCharsPerToken : defaultRatio;
  return Math.round((state.ctxTokensExact ?? 0) + state.ctxRecordedChars / ratio);
}

export interface Thresholds {
  soft: number;
  hard: number;
}

/**
 * The thresholds for a channel, or null when compaction is off for it. The channel's
 * `compactAt` (agent.yaml) is the soft one and twice it the hard one; 0 is off. Without
 * it the deployment's settings apply, a soft one of 0 meaning off and a hard one below
 * the soft one counting as the soft one.
 */
export function thresholds(personaId: string | null | undefined, channelId: string): Thresholds | null {
  const own = compactAtFor(personaId, channelId);
  if (own !== undefined) return own === 0 ? null : { soft: own, hard: own * 2 };
  const soft = env.channelCompact.softTokens();
  if (soft <= 0) return null;
  return { soft, hard: Math.max(soft, env.channelCompact.hardTokens()) };
}

/** Where the check happens: after a recording, after a result, or before a wake starts. */
export type CompactPoint = "recording" | "result" | "before-wake";

/**
 * Why nothing is done, or what triggered it. `under` also covers a soft crossing at a point
 * where only the hard threshold acts. `off`: no thresholds for the channel.
 */
export type CompactReason = "under" | "soft" | "hard" | "unmeasured" | "gap" | "busy" | "open-run" | "paused" | "off";

export interface DecideInput {
  estimate: number;
  thresholds: Thresholds | null;
  point: CompactPoint;
  lastCompactAt: number | null;
  compactFailures: number;
  /** Least time between two compactions of one channel, in ms. */
  minGapMs: number;
  /** A turn or a wake is running on the session. */
  turnRunning: boolean;
  /** A compaction run is open for the session. */
  runOpen: boolean;
  /** The session has a transcript but its size has never been measured (an upgrade left it without one). */
  unmeasured: boolean;
  now: number;
}

export interface CompactDecision {
  act: "none" | "compact";
  reason: CompactReason;
}

/**
 * Soft acts only at a result (the cache is warm), hard at any point, an unmeasured session before a wake. Whatever the
 * threshold, nothing starts while two failures in a row pause the channel, while a turn
 * or a run is going, or inside the minimum gap since the last compaction.
 */
export function decide(i: DecideInput): CompactDecision {
  if (!i.thresholds) return { act: "none", reason: "off" };
  const hard = i.estimate >= i.thresholds.hard;
  const soft = i.estimate >= i.thresholds.soft && i.point === "result";
  // A session with a transcript and no measured size is compacted before its wake loads it whole.
  const unmeasured = i.unmeasured && i.point === "before-wake";
  if (!hard && !soft && !unmeasured) return { act: "none", reason: "under" };
  if (i.compactFailures >= 2 && i.lastCompactAt !== null && i.now - i.lastCompactAt < PAUSE_MS) return { act: "none", reason: "paused" };
  if (i.turnRunning) return { act: "none", reason: "busy" };
  if (i.runOpen) return { act: "none", reason: "open-run" };
  if (i.lastCompactAt !== null && i.now - i.lastCompactAt < i.minGapMs) return { act: "none", reason: "gap" };
  return { act: "compact", reason: hard ? "hard" : soft ? "soft" : "unmeasured" };
}
