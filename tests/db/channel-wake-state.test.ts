import { beforeEach, describe, expect, test } from "bun:test";
import { db } from "../../src/db/schema";
import * as Runs from "../../src/db/background-runs";
import * as S from "../../src/db/channel-wake-state";

/** The compaction fields of a row that never recorded or measured anything. */
const FRESH_SIZE = {
  ctxTokensExact: null,
  ctxRecordedChars: 0,
  ctxMeasuredAt: null,
  ctxCharsPerToken: null,
  compactions: 0,
  compactCostUsd: 0,
  lastCompactAt: null,
  compactFailures: 0,
  compactRunId: null,
};

beforeEach(async () => {
  await db.run("DELETE FROM channel_wake_state");
});

describe("channel wake state", () => {
  test("no row: null", async () => {
    expect(await S.get("A1", "C1")).toBeNull();
  });
  test("rows are per agent and channel", async () => {
    await S.noteStart("A1", "C1", "h", "run1", 100);
    await S.noteFinished("A1", "C1", 500, 150);
    await S.noteStart("A1", "C2", "h", "run2", 110);
    expect((await S.get("A1", "C1"))?.nextCheckAt).toBe(500);
    expect((await S.get("A1", "C2"))?.nextCheckAt).toBeNull();
    expect(await S.get("A2", "C1")).toBeNull();
  });
  test("start, finish and settle build up one row", async () => {
    await S.noteStart("A1", "C1", "h1", "run1", 100);
    await S.noteFinished("A1", "C1", 500, 150);
    await S.noteSettled("A1", "C1", { outcome: "ok", failures: 0, nextCheckAt: null }, 160);
    expect(await S.get("A1", "C1")).toEqual({ agentId: "A1", channelId: "C1", nextCheckAt: 500, lastWakeAt: 100, finishedAt: 150, lastOutcome: "ok", failures: 0, checklistHash: "h1", ...FRESH_SIZE });
  });
  test("settling with a time replaces it; a later start keeps it", async () => {
    await S.noteFinished("A1", "C1", 500, 150);
    await S.noteSettled("A1", "C1", { outcome: "error", failures: 2, nextCheckAt: 900 }, 160);
    await S.noteStart("A1", "C1", "h2", "run2", 200);
    const s = await S.get("A1", "C1");
    expect(s?.nextCheckAt).toBe(900);
    expect(s?.failures).toBe(2);
    expect(s?.checklistHash).toBe("h2");
  });
  test("a start does not take a channel from a run still open; it may replace a closed or unknown one", async () => {
    await db.run("DELETE FROM background_runs");
    const open = await Runs.start({ agentId: "A1", pass: "heartbeat-wake", scope: "channel:C1", day: "2026-10-26", startedAt: 100 });
    expect(await S.noteStart("A1", "C1", "h1", open, 100)).toBe(true);
    expect(await S.noteStart("A1", "C1", "h2", "run2", 200)).toBe(false);
    expect(await S.channelOfRun(open)).toBe("C1");
    expect((await S.get("A1", "C1"))?.checklistHash).toBe("h1");
    await Runs.finish(open, { tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 }, costUsd: 0, outcome: "ok" });
    expect(await S.noteStart("A1", "C1", "h3", "run3", 300)).toBe(true);
    expect(await S.channelOfRun("run3")).toBe("C1");
  });
  test("a settling run finds its channel, once", async () => {
    await S.noteStart("A1", "C1", "h", "run1", 100);
    expect(await S.channelOfRun("run1")).toBe("C1");
    await S.noteSettled("A1", "C1", { outcome: "ok", failures: 0, nextCheckAt: null }, 160);
    expect(await S.channelOfRun("run1")).toBeNull();
  });
  test("a new start replaces the open run", async () => {
    await S.noteStart("A1", "C1", "h", "run1", 100);
    await S.noteStart("A1", "C1", "h", "run2", 200);
    expect(await S.channelOfRun("run1")).toBeNull();
    expect(await S.channelOfRun("run2")).toBe("C1");
  });
  test("an unknown run has no channel", async () => {
    expect(await S.channelOfRun("nope")).toBeNull();
  });
});

describe("channel session size", () => {
  test("a recording adds its characters, per agent and channel", async () => {
    await S.noteRecorded("A1", "C1", 400, 100);
    await S.noteRecorded("A1", "C1", 250, 110);
    await S.noteRecorded("A1", "C2", 7, 120);
    expect((await S.get("A1", "C1"))?.ctxRecordedChars).toBe(650);
    expect((await S.get("A1", "C2"))?.ctxRecordedChars).toBe(7);
    expect((await S.get("A1", "C1"))?.ctxTokensExact).toBeNull();
  });

  test("a recording leaves the wake fields as they were", async () => {
    await S.noteStart("A1", "C1", "h1", "run1", 100);
    await S.noteRecorded("A1", "C1", 400, 150);
    const s = await S.get("A1", "C1");
    expect(s).toMatchObject({ lastWakeAt: 100, checklistHash: "h1", ctxRecordedChars: 400 });
  });

  test("a measurement sets the exact size, resets the recorded characters and keeps the rest", async () => {
    await S.noteRecorded("A1", "C1", 400, 100);
    await S.noteMeasured("A1", "C1", 50_000, 200);
    expect(await S.get("A1", "C1")).toMatchObject({ ctxTokensExact: 50_000, ctxRecordedChars: 0, ctxMeasuredAt: 200, ctxCharsPerToken: null });
    await S.noteMeasured("B1", "C9", 1_000, 300);
    expect(await S.get("B1", "C9")).toMatchObject({ ctxTokensExact: 1_000, ctxRecordedChars: 0, ctxMeasuredAt: 300 });
  });

  test("a second measurement learns the ratio from what was recorded between", async () => {
    await S.noteMeasured("A1", "C1", 10_000, 100);
    await S.noteRecorded("A1", "C1", 25_000, 110);
    await S.noteMeasured("A1", "C1", 20_000, 200);
    expect((await S.get("A1", "C1"))?.ctxCharsPerToken).toBeCloseTo(2.5, 6);
  });

  test("the other columns survive the wake upserts", async () => {
    await S.noteRecorded("A1", "C1", 400, 100);
    await S.noteMeasured("A1", "C1", 9_000, 110);
    await S.noteRecorded("A1", "C1", 90, 120);
    await S.noteStart("A1", "C1", "h", "run1", 130);
    await S.noteFinished("A1", "C1", 500, 140);
    await S.noteSettled("A1", "C1", { outcome: "ok", failures: 0, nextCheckAt: null }, 150);
    expect(await S.get("A1", "C1")).toMatchObject({ ctxTokensExact: 9_000, ctxRecordedChars: 90, ctxMeasuredAt: 110 });
  });
});

describe("nextCharsPerToken", () => {
  test("no earlier size: nothing to learn, the stored ratio stays", () => {
    expect(S.nextCharsPerToken({ previousExact: null, newExact: 10_000, recordedChars: 25_000, stored: null })).toBeNull();
    expect(S.nextCharsPerToken({ previousExact: null, newExact: 10_000, recordedChars: 25_000, stored: 3 })).toBe(3);
  });
  test("the size did not grow, or too little was recorded: the stored ratio stays", () => {
    expect(S.nextCharsPerToken({ previousExact: 10_000, newExact: 10_000, recordedChars: 25_000, stored: 3 })).toBe(3);
    expect(S.nextCharsPerToken({ previousExact: 10_000, newExact: 8_000, recordedChars: 25_000, stored: null })).toBeNull();
    expect(S.nextCharsPerToken({ previousExact: 10_000, newExact: 10_500, recordedChars: 1_999, stored: 3 })).toBe(3);
  });
  test("the first measured ratio is taken as it is, at 2000 characters or more", () => {
    expect(S.nextCharsPerToken({ previousExact: 10_000, newExact: 11_000, recordedChars: 2_000, stored: null })).toBe(2);
  });
  test("a later one is blended half and half with the stored ratio", () => {
    expect(S.nextCharsPerToken({ previousExact: 10_000, newExact: 20_000, recordedChars: 40_000, stored: 2 })).toBe(3);
  });
  test("the measured ratio is clamped to 1.5..6 before the blend", () => {
    expect(S.nextCharsPerToken({ previousExact: 0, newExact: 1_000, recordedChars: 100_000, stored: null })).toBe(6);
    expect(S.nextCharsPerToken({ previousExact: 0, newExact: 100_000, recordedChars: 2_000, stored: null })).toBe(1.5);
    expect(S.nextCharsPerToken({ previousExact: 0, newExact: 1_000, recordedChars: 100_000, stored: 2 })).toBe(4);
  });
});

describe("channel compaction runs", () => {
  const T0 = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
  const open = () => Runs.start({ agentId: "A1", pass: "channel-compact", scope: "channel-compact:C1", day: "2026-10-26", startedAt: 100 });
  beforeEach(async () => {
    await db.run("DELETE FROM background_runs");
  });

  test("a start takes the channel; a second start while the run is open loses", async () => {
    const a = await open();
    const b = await open();
    expect(await S.noteCompactStart("A1", "C1", a, 100)).toBe(true);
    expect(await S.noteCompactStart("A1", "C1", b, 110)).toBe(false);
    expect((await S.get("A1", "C1"))?.compactRunId).toBe(a);
    expect(await S.channelOfCompactRun("A1", a)).toBe("C1");
    expect(await S.channelOfCompactRun("A1", b)).toBeNull();
  });
  test("a closed or unknown run's claim can be replaced", async () => {
    const a = await open();
    expect(await S.noteCompactStart("A1", "C1", a, 100)).toBe(true);
    await Runs.finish(a, { tokens: T0, costUsd: 0, outcome: "error" });
    const b = await open();
    expect(await S.noteCompactStart("A1", "C1", b, 200)).toBe(true);
    await db.run("UPDATE channel_wake_state SET compact_run_id = 'gone' WHERE agent_id = 'A1'");
    expect(await S.noteCompactStart("A1", "C1", a, 300)).toBe(true);
  });
  test("a start leaves the wake's own columns alone", async () => {
    await S.noteStart("A1", "C1", "h", "wake1", 100);
    const a = await open();
    await S.noteCompactStart("A1", "C1", a, 150);
    const s = await S.get("A1", "C1");
    expect(s?.checklistHash).toBe("h");
    expect(s?.lastWakeAt).toBe(100);
  });
  test("undo frees the channel only for the run that holds it", async () => {
    const a = await open();
    await S.noteCompactStart("A1", "C1", a, 100);
    await S.undoCompactStart("A1", "C1", "someone-else", 110);
    expect((await S.get("A1", "C1"))?.compactRunId).toBe(a);
    await S.undoCompactStart("A1", "C1", a, 120);
    expect((await S.get("A1", "C1"))?.compactRunId).toBeNull();
  });
  test("a success adds its cost, counts, stamps the time, clears failures and frees the channel", async () => {
    const a = await open();
    await S.noteCompactStart("A1", "C1", a, 100);
    await db.run("UPDATE channel_wake_state SET compact_failures = 1 WHERE agent_id = 'A1'");
    expect(await S.noteCompactSettled("A1", a, { ok: true, costUsd: 0.25 }, 500)).toBe("C1");
    const s = await S.get("A1", "C1");
    expect(s).toMatchObject({ compactions: 1, compactCostUsd: 0.25, lastCompactAt: 500, compactFailures: 0, compactRunId: null });
  });
  test("a failure adds its cost and a failure, and does not count as a compaction", async () => {
    const a = await open();
    await S.noteCompactStart("A1", "C1", a, 100);
    await S.noteCompactSettled("A1", a, { ok: false, costUsd: 0.1 }, 500);
    const b = await open();
    await S.noteCompactStart("A1", "C1", b, 600);
    await S.noteCompactSettled("A1", b, { ok: false, costUsd: 0.2 }, 700);
    expect(await S.get("A1", "C1")).toMatchObject({ compactions: 0, compactFailures: 2, lastCompactAt: 700 });
    expect((await S.get("A1", "C1"))?.compactCostUsd).toBeCloseTo(0.3, 9);
  });
  test("a successful compaction clears a budget failure streak, and only that", async () => {
    const settle = async (outcome: string, ok: boolean) => {
      await S.noteSettled("A1", "C1", { outcome, failures: 4, nextCheckAt: null }, 50);
      const a = await open();
      await S.noteCompactStart("A1", "C1", a, 100);
      await S.noteCompactSettled("A1", a, { ok, costUsd: 0 }, 500);
      return S.get("A1", "C1");
    };
    expect(await settle("stopped-budget", true)).toMatchObject({ failures: 0, lastOutcome: "stopped-budget" });
    expect(await settle("error", true)).toMatchObject({ failures: 4 });
    expect(await settle("stopped-budget", false)).toMatchObject({ failures: 4 });
  });
  test("a run that no longer holds the channel leaves a budget streak alone", async () => {
    await S.noteSettled("A1", "C1", { outcome: "stopped-budget", failures: 4, nextCheckAt: null }, 50);
    const a = await open();
    await S.noteCompactStart("A1", "C1", a, 100);
    await S.undoCompactStart("A1", "C1", a, 110);
    await S.noteCompactSettled("A1", a, { ok: true, costUsd: 0 }, 500);
    expect((await S.get("A1", "C1"))?.failures).toBe(4);
  });
  test("runningOn: true only while the named ledger run is unfinished", async () => {
    expect(await S.runningOn("A1", "C1")).toEqual({ wake: false, compact: false });
    const w = await Runs.start({ agentId: "A1", pass: "heartbeat-wake", scope: "channel:C1", day: "2026-10-26", startedAt: 100 });
    const c = await open();
    await S.noteStart("A1", "C1", "h", w, 100);
    await S.noteCompactStart("A1", "C1", c, 100);
    expect(await S.runningOn("A1", "C1")).toEqual({ wake: true, compact: true });
    await Runs.finish(w, { tokens: T0, costUsd: 0, outcome: "ok" });
    await Runs.finish(c, { tokens: T0, costUsd: 0, outcome: "ok" });
    expect(await S.runningOn("A1", "C1")).toEqual({ wake: false, compact: false });
  });
  test("a run that no longer holds the channel settles nothing", async () => {
    const a = await open();
    await S.noteCompactStart("A1", "C1", a, 100);
    await S.undoCompactStart("A1", "C1", a, 110);
    expect(await S.noteCompactSettled("A1", a, { ok: true, costUsd: 1 }, 200)).toBeNull();
    expect((await S.get("A1", "C1"))?.compactions).toBe(0);
  });
});
