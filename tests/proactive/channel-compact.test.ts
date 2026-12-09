import { describe, expect, test } from "bun:test";
import { decide, estimateTokens, PAUSE_MS, type DecideInput } from "../../src/proactive/channel-compact";

const MIN = 60_000;
const base: DecideInput = {
  estimate: 0,
  thresholds: { soft: 60_000, hard: 120_000 },
  point: "result",
  lastCompactAt: null,
  compactFailures: 0,
  minGapMs: 30 * MIN,
  turnRunning: false,
  runOpen: false,
  unmeasured: false,
  now: 10_000_000_000,
};
const d = (over: Partial<DecideInput>) => decide({ ...base, ...over });

describe("estimateTokens", () => {
  const fresh = { ctxTokensExact: null, ctxRecordedChars: 0, ctxCharsPerToken: null };
  test("no row, or a session with nothing yet, is zero", () => {
    expect(estimateTokens(null)).toBe(0);
    expect(estimateTokens(fresh)).toBe(0);
  });
  test("exact plus the recorded characters over the default ratio, rounded", () => {
    expect(estimateTokens({ ...fresh, ctxTokensExact: 1000, ctxRecordedChars: 2500 })).toBe(2000);
    expect(estimateTokens({ ...fresh, ctxRecordedChars: 1000 })).toBe(400);
    expect(estimateTokens({ ...fresh, ctxRecordedChars: 1001 })).toBe(400);
  });
  test("the session's own ratio replaces the default", () => {
    expect(estimateTokens({ ctxTokensExact: 500, ctxRecordedChars: 1000, ctxCharsPerToken: 4 })).toBe(750);
  });
  test("a given default ratio is used when the session has none", () => {
    expect(estimateTokens({ ...fresh, ctxRecordedChars: 1000 }, 5)).toBe(200);
  });
});

describe("decide", () => {
  test("off for the channel", () => {
    expect(d({ thresholds: null, estimate: 999_999 })).toEqual({ act: "none", reason: "off" });
  });
  test("under the soft threshold at every point", () => {
    for (const point of ["recording", "result", "before-wake"] as const) {
      expect(d({ point, estimate: 59_999 })).toEqual({ act: "none", reason: "under" });
    }
  });
  test("soft acts only at a result", () => {
    expect(d({ point: "result", estimate: 60_000 })).toEqual({ act: "compact", reason: "soft" });
    expect(d({ point: "recording", estimate: 90_000 })).toEqual({ act: "none", reason: "under" });
    expect(d({ point: "before-wake", estimate: 119_999 })).toEqual({ act: "none", reason: "under" });
  });
  test("hard acts at any point", () => {
    for (const point of ["recording", "result", "before-wake"] as const) {
      expect(d({ point, estimate: 120_000 })).toEqual({ act: "compact", reason: "hard" });
    }
  });
  test("a turn or a run in the way", () => {
    expect(d({ estimate: 70_000, turnRunning: true })).toEqual({ act: "none", reason: "busy" });
    expect(d({ estimate: 70_000, runOpen: true })).toEqual({ act: "none", reason: "open-run" });
    expect(d({ estimate: 200_000, point: "before-wake", turnRunning: true, runOpen: true })).toEqual({ act: "none", reason: "busy" });
  });
  test("an under-threshold point is never reported as busy", () => {
    expect(d({ estimate: 10, turnRunning: true, runOpen: true })).toEqual({ act: "none", reason: "under" });
  });
  test("the minimum gap since the last compaction", () => {
    const now = base.now;
    expect(d({ estimate: 70_000, lastCompactAt: now - 29 * MIN })).toEqual({ act: "none", reason: "gap" });
    expect(d({ estimate: 70_000, lastCompactAt: now - 30 * MIN })).toEqual({ act: "compact", reason: "soft" });
    expect(d({ estimate: 200_000, lastCompactAt: now - MIN })).toEqual({ act: "none", reason: "gap" });
    expect(d({ estimate: 70_000, lastCompactAt: null })).toEqual({ act: "compact", reason: "soft" });
  });
  test("two failures in a row pause the channel for a day", () => {
    const now = base.now;
    expect(d({ estimate: 70_000, compactFailures: 1, lastCompactAt: now - 31 * MIN })).toEqual({ act: "compact", reason: "soft" });
    expect(d({ estimate: 200_000, compactFailures: 2, lastCompactAt: now - 31 * MIN })).toEqual({ act: "none", reason: "paused" });
    expect(d({ estimate: 200_000, compactFailures: 5, lastCompactAt: now - PAUSE_MS + 1 })).toEqual({ act: "none", reason: "paused" });
    expect(d({ estimate: 200_000, compactFailures: 2, lastCompactAt: now - PAUSE_MS })).toEqual({ act: "compact", reason: "hard" });
  });
  test("failures with no time recorded do not pause", () => {
    expect(d({ estimate: 70_000, compactFailures: 3, lastCompactAt: null })).toEqual({ act: "compact", reason: "soft" });
  });
  test("a zero gap never blocks", () => {
    expect(d({ estimate: 70_000, minGapMs: 0, lastCompactAt: base.now })).toEqual({ act: "compact", reason: "soft" });
  });
  describe("a session never measured", () => {
    const u = (over: Partial<DecideInput>) => d({ unmeasured: true, estimate: 0, point: "before-wake", ...over });
    test("is compacted first, at the before-wake point only", () => {
      expect(u({})).toEqual({ act: "compact", reason: "unmeasured" });
      expect(u({ point: "result" })).toEqual({ act: "none", reason: "under" });
      expect(u({ point: "recording" })).toEqual({ act: "none", reason: "under" });
    });
    test("a measured session is not touched by the flag being false", () => {
      expect(d({ unmeasured: false, point: "before-wake", estimate: 0 })).toEqual({ act: "none", reason: "under" });
    });
    test("a threshold crossing keeps its own reason", () => {
      expect(u({ estimate: 200_000 })).toEqual({ act: "compact", reason: "hard" });
    });
    test("the usual guards still apply", () => {
      expect(u({ thresholds: null })).toEqual({ act: "none", reason: "off" });
      expect(u({ turnRunning: true })).toEqual({ act: "none", reason: "busy" });
      expect(u({ runOpen: true })).toEqual({ act: "none", reason: "open-run" });
      expect(u({ lastCompactAt: base.now - MIN })).toEqual({ act: "none", reason: "gap" });
      expect(u({ compactFailures: 2, lastCompactAt: base.now - 31 * MIN })).toEqual({ act: "none", reason: "paused" });
    });
  });
});
