import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __resetExitRecordedForTests, bootLine, consumePreviousExit, EXIT_FILE, recordExit } from "../src/lifecycle";
import { metrics } from "../src/metrics";

let home: string;
beforeEach(() => {
  __resetExitRecordedForTests();
  home = mkdtempSync(join(tmpdir(), "slaude-lifecycle-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("exit marker", () => {
  test("a missing file reads as unknown", () => {
    expect(consumePreviousExit({ home })).toEqual({ kind: "unknown" });
  });
  test("a recorded signal is read once and removed", () => {
    recordExit({ kind: "signal", signal: "SIGTERM" }, { home, now: () => new Date("2026-12-10T06:00:00Z") });
    expect(existsSync(join(home, EXIT_FILE))).toBe(true);
    expect(consumePreviousExit({ home })).toEqual({ kind: "SIGTERM", at: "2026-12-10T06:00:00.000Z" });
    expect(existsSync(join(home, EXIT_FILE))).toBe(false);
    expect(consumePreviousExit({ home })).toEqual({ kind: "unknown" });
  });
  test("a clean exit reads as clean", () => {
    recordExit({ kind: "clean" }, { home, now: () => new Date("2026-12-10T06:00:00Z") });
    expect(consumePreviousExit({ home }).kind).toBe("clean");
  });
  test("a garbled file reads as unknown and is removed", () => {
    writeFileSync(join(home, EXIT_FILE), "not json");
    expect(consumePreviousExit({ home })).toEqual({ kind: "unknown" });
    expect(existsSync(join(home, EXIT_FILE))).toBe(false);
  });
  test("an unwritable home never throws", () => {
    __resetExitRecordedForTests();
    expect(() => recordExit({ kind: "signal", signal: "SIGINT" }, { home: join(home, "missing", "deeper") })).not.toThrow();
  });
  test("the first record wins (a signal is not overwritten by the exit event)", () => {
    recordExit({ kind: "signal", signal: "SIGTERM" }, { home });
    recordExit({ kind: "clean" }, { home });
    expect(JSON.parse(readFileSync(join(home, EXIT_FILE), "utf8")).signal).toBe("SIGTERM");
  });
});

describe("boot line", () => {
  test("names version, role and how the previous process ended", () => {
    expect(bootLine("1.2.3", "gateway", { kind: "SIGTERM", at: "2026-12-10T06:00:00.000Z" })).toBe(
      "[slaude] started 1.2.3 role=gateway; previous process ended: SIGTERM at 2026-12-10T06:00:00.000Z",
    );
    expect(bootLine("1.2.3", "node", { kind: "unknown" })).toBe("[slaude] started 1.2.3 role=node; previous process ended: unknown (no exit marker: a crash, an OOM kill or a node loss)");
  });
});

describe("process start time", () => {
  test("the registry exposes it in Unix seconds", () => {
    const text = metrics.render();
    const line = text.split("\n").find((l) => l.startsWith("process_start_time_seconds"));
    expect(line).toBeDefined();
    const v = Number(line!.split(" ").pop());
    expect(Math.abs(v - Date.now() / 1000)).toBeLessThan(24 * 3600);
  });
});
