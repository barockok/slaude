import { afterEach, describe, expect, test } from "bun:test";
import { env } from "../../src/config/env";

const NAMES = ["SLAUDE_CHANNEL_THREADS", "SLAUDE_THREAD_HANDOVER_QUIET_MINUTES", "SLAUDE_THREAD_HANDOVER_MAX_PER_WAKE", "SLAUDE_THREAD_HANDOVER_MAX_PER_DAY", "SLAUDE_THREAD_HANDOVER_MAX_USD", "SLAUDE_THREAD_HANDOVER_MAX_TURNS", "SLAUDE_THREAD_HANDOVER_MAX_MINUTES"];

afterEach(() => {
  for (const n of NAMES) delete process.env[n];
});

describe("channel threads settings", () => {
  test("defaults", () => {
    expect(env.channelThreads.mode()).toBe("legacy");
    expect(env.channelThreads.quietMinutes()).toBe(30);
  });

  test("mode reads legacy, own and off, ignoring case and spaces; anything else is legacy", () => {
    for (const [raw, want] of [["own", "own"], [" OFF ", "off"], ["Legacy", "legacy"], ["", "legacy"], ["1", "legacy"], ["garbage", "legacy"]] as const) {
      process.env.SLAUDE_CHANNEL_THREADS = raw;
      expect(env.channelThreads.mode()).toBe(want);
    }
  });

  test("quiet minutes are read in 1..1440; anything else falls back to 30", () => {
    for (const [raw, want] of [["45", 45], ["1", 1], ["1440", 1440], ["0", 30], ["1441", 30], ["-3", 30], ["1.5", 30], ["abc", 30], ["", 30]] as const) {
      process.env.SLAUDE_THREAD_HANDOVER_QUIET_MINUTES = raw;
      expect(env.channelThreads.quietMinutes()).toBe(want);
    }
  });

  test("hand-over limits default to 2 a wake and 20 a day; a positive whole number overrides", () => {
    expect(env.channelThreads.maxPerWake()).toBe(2);
    expect(env.channelThreads.maxPerDay()).toBe(20);
    for (const [raw, want] of [["5", 5], ["0", 2], ["-1", 2], ["x", 2], ["", 2]] as const) {
      process.env.SLAUDE_THREAD_HANDOVER_MAX_PER_WAKE = raw;
      expect(env.channelThreads.maxPerWake()).toBe(want);
    }
    process.env.SLAUDE_THREAD_HANDOVER_MAX_PER_DAY = "7";
    expect(env.channelThreads.maxPerDay()).toBe(7);
  });

  test("the fired turn's caps default to 1 USD, 20 turns and 10 minutes; 0 turns one off; junk falls back", () => {
    expect(env.channelThreads.maxUsd()).toBe(1);
    expect(env.channelThreads.maxTurns()).toBe(20);
    expect(env.channelThreads.maxMinutes()).toBe(10);
    process.env.SLAUDE_THREAD_HANDOVER_MAX_USD = "0.5";
    process.env.SLAUDE_THREAD_HANDOVER_MAX_TURNS = "0";
    process.env.SLAUDE_THREAD_HANDOVER_MAX_MINUTES = "x";
    expect(env.channelThreads.maxUsd()).toBe(0.5);
    expect(env.channelThreads.maxTurns()).toBe(0);
    expect(env.channelThreads.maxMinutes()).toBe(10);
  });
});
