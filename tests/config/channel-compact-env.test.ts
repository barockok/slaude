import { afterEach, describe, expect, test } from "bun:test";
import { env } from "../../src/config/env";

const NAMES = [
  "SLAUDE_CHANNEL_COMPACT",
  "SLAUDE_CHANNEL_COMPACT_TOKENS",
  "SLAUDE_CHANNEL_COMPACT_HARD_TOKENS",
  "SLAUDE_CHANNEL_COMPACT_MIN_GAP_MINUTES",
  "SLAUDE_CHANNEL_COMPACT_MAX_MINUTES",
];

afterEach(() => {
  for (const n of NAMES) delete process.env[n];
});

describe("channel compaction settings", () => {
  test("defaults", () => {
    expect(env.channelCompact.mode()).toBe("off");
    expect(env.channelCompact.softTokens()).toBe(60_000);
    expect(env.channelCompact.hardTokens()).toBe(120_000);
    expect(env.channelCompact.minGapMinutes()).toBe(30);
    expect(env.channelCompact.maxMinutes()).toBe(5);
  });

  test("mode reads off, shadow and on, ignoring case and spaces; anything else is off", () => {
    for (const [raw, want] of [["shadow", "shadow"], [" ON ", "on"], ["Off", "off"], ["", "off"], ["1", "off"], ["true", "off"], ["garbage", "off"]] as const) {
      process.env.SLAUDE_CHANNEL_COMPACT = raw;
      expect(env.channelCompact.mode()).toBe(want);
    }
  });

  test("numbers are read, and an invalid or negative value falls back", () => {
    process.env.SLAUDE_CHANNEL_COMPACT_TOKENS = "1000";
    process.env.SLAUDE_CHANNEL_COMPACT_HARD_TOKENS = "2000";
    process.env.SLAUDE_CHANNEL_COMPACT_MIN_GAP_MINUTES = "7";
    process.env.SLAUDE_CHANNEL_COMPACT_MAX_MINUTES = "2";
    expect([env.channelCompact.softTokens(), env.channelCompact.hardTokens(), env.channelCompact.minGapMinutes(), env.channelCompact.maxMinutes()]).toEqual([1000, 2000, 7, 2]);
    for (const n of NAMES.slice(1)) process.env[n] = "-3";
    expect([env.channelCompact.softTokens(), env.channelCompact.hardTokens(), env.channelCompact.minGapMinutes(), env.channelCompact.maxMinutes()]).toEqual([60_000, 120_000, 30, 5]);
    for (const n of NAMES.slice(1)) process.env[n] = "abc";
    expect(env.channelCompact.softTokens()).toBe(60_000);
  });
});
