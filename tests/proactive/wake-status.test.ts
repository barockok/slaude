import { beforeEach, afterEach, describe, expect, test } from "bun:test";
import { db } from "../../src/db/schema";
import * as Runs from "../../src/db/background-runs";
import * as Sessions from "../../src/db/sessions";
import * as ChannelWake from "../../src/db/channel-wake-state";
import { parseSlashCommand } from "../../src/gateway/slack/commands";
import { __setProactiveSoulSource } from "../../src/soul/proactive";
import { wakeStatusText } from "../../src/proactive/wake-status";
import { handoverScope } from "../../src/proactive/thread-handover-run";

const NOW = new Date("2026-10-26T12:00:00Z");
const T = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
async function ledger(pass: string, cost: number, outcome: Runs.RunOutcome) {
  const id = await Runs.start({ agentId: "A1", pass, scope: "agent", day: "2026-10-26", startedAt: NOW.getTime() });
  await Runs.finish(id, { tokens: T, costUsd: cost, outcome });
}
const status = (over: Record<string, unknown> = {}) =>
  wakeStatusText({ personaId: "default", agentId: "A1", managerId: "U0MANAGER", budget: { limitUsd: 1, proactiveLimitUsd: 3, timeZone: "UTC" }, now: NOW, ...over });

beforeEach(async () => {
  __setProactiveSoulSource(() => "## Channel <#CONE>\n### Proactive\n- Enabled: yes\n\n## Channel <#CTWO>\n### Proactive\n- Enabled: yes\n");
  await db.run("DELETE FROM background_runs");
  await db.run("DELETE FROM channel_wake_state");
});
afterEach(() => __setProactiveSoulSource(null));

describe("/heartbeat status", () => {
  test("parses, with or without the word status", () => {
    expect(parseSlashCommand("/heartbeat")).toEqual({ kind: "heartbeat-status" });
    expect(parseSlashCommand("/heartbeat status")).toEqual({ kind: "heartbeat-status" });
    expect(parseSlashCommand("/heartbeat nonsense")).toBeNull();
  });
  test("spend per pool, refusals, state, and the week's wakes", async () => {
    await ledger("heartbeat-wake", 0.5, "ok");
    await ledger("heartbeat-wake", 1, "stopped-budget");
    await ledger("heartbeat", 0, "skipped-budget");
    await ledger("skill-check", 0.25, "ok");
    await ChannelWake.noteStart("A1", "CONE", "h", "run-1", NOW.getTime());
    const t = await status();
    expect(t).toContain("proactive $1.50 of $3.00, learning $0.25 of $1.00");
    expect(t).toContain("Refused by budget today: 1");
    expect(t).toContain("2 wakes");
    expect(t).toContain("1 stopped by a cap");
    expect(t).toContain("<#CONE>: last wake 2026-10-26 12:00 UTC");
    expect(t).toContain("<#CTWO>: no wake yet");
    // A row that only holds a session size (no wake ever started) is still "no wake yet".
    await ChannelWake.noteRecorded("A1", "CTWO", 500, NOW.getTime());
    expect(await status()).toContain("<#CTWO>: no wake yet");
    expect(t).not.toContain("Mode:");
    expect(t).not.toContain("Last wake:");
  });
  test("an open wake run shows as running, not the previous outcome; a finished one shows its outcome", async () => {
    await ChannelWake.noteSettled("A1", "CONE", { outcome: "stopped-budget", failures: 1, nextCheckAt: null }, NOW.getTime() - 3_600_000);
    const id = await Runs.start({ agentId: "A1", pass: "heartbeat-wake", scope: "channel:CONE", day: "2026-10-26", startedAt: NOW.getTime() });
    await ChannelWake.noteStart("A1", "CONE", "h", id, NOW.getTime());
    const open = await status();
    expect(open).toContain("(running)");
    expect(open).not.toContain("stopped-budget)");
    await Runs.finish(id, { tokens: T, costUsd: 0, outcome: "ok" });
    await ChannelWake.noteSettled("A1", "CONE", { outcome: "ok", failures: 0, nextCheckAt: null }, NOW.getTime());
    expect(await status()).toContain("(ok)");
  });
  test("an open compaction run is shown as running", async () => {
    process.env.SLAUDE_CHANNEL_COMPACT = "shadow";
    try {
      await ChannelWake.noteStart("A1", "CONE", "h", "gone", NOW.getTime());
      const id = await Runs.start({ agentId: "A1", pass: "channel-compact", scope: "channel-compact:CONE", day: "2026-10-26", startedAt: NOW.getTime() });
      await ChannelWake.noteCompactStart("A1", "CONE", id, NOW.getTime());
      expect(await status()).toContain("compaction running");
      await Runs.finish(id, { tokens: T, costUsd: 0, outcome: "ok" });
      expect(await status()).not.toContain("compaction running");
    } finally {
      delete process.env.SLAUDE_CHANNEL_COMPACT;
    }
  });
  describe("cache share (stable prefix on)", () => {
    afterEach(() => delete process.env.SLAUDE_CHANNEL_STABLE_PREFIX);
    async function row(pass: string, scope: string, tokens: { input: number; cache_read: number; cache_write: number }, startedAt = NOW.getTime() - 3_600_000) {
      const id = await Runs.start({ agentId: "A1", pass, scope, day: "2026-10-26", startedAt });
      await Runs.finish(id, { tokens: { ...tokens, output: 5 }, costUsd: 0.1, outcome: "ok" });
    }
    test("off: no share line, whatever the ledger holds", async () => {
      await row("heartbeat-wake", "channel:CONE", { input: 100, cache_read: 900, cache_write: 0 });
      expect(await status()).not.toContain("the cache served");
    });
    test("on: each channel's wakes and compactions of the last day give one share; other channels, older runs and a channel with none give nothing", async () => {
      process.env.SLAUDE_CHANNEL_STABLE_PREFIX = "on";
      await row("heartbeat-wake", "channel:CONE", { input: 100, cache_read: 800, cache_write: 100 });
      await row("channel-compact", "channel-compact:CONE", { input: 0, cache_read: 1000, cache_write: 0 });
      await row("heartbeat-wake", "channel:CTWO", { input: 5000, cache_read: 0, cache_write: 0 }, NOW.getTime() - 2 * 86_400_000);
      const t = await status();
      // 1800 of 2000 input tokens came from the cache.
      expect(t).toContain("<#CONE>: no wake yet; last day the cache served 90% of 2,000 input tokens in wakes and compactions");
      expect(t).toContain("<#CTWO>: no wake yet\n");
    });
  });
  describe("learning", () => {
    async function lrun(pass: string, cost: number, outcome: Runs.RunOutcome, changes?: Runs.BackgroundRun["changes"], startedAt = NOW.getTime() - 3_600_000) {
      const id = await Runs.start({ agentId: "A1", pass, scope: "agent", day: "2026-10-26", startedAt });
      await Runs.finish(id, { tokens: T, costUsd: cost, outcome, ...(changes ? { changes } : {}) });
    }
    test("nothing ran: no section; the existing lines are unchanged", async () => {
      const t = await status();
      expect(t).not.toContain("Learning");
      expect(t.split("\n")[0]).toBe("*Recurring checks*");
    });
    test("skill checks, nightly review and lessons upkeep from the ledger", async () => {
      for (let i = 0; i < 20; i++) await lrun("skill-check", 0.09, "ok", { skills: [] });
      await lrun("skill-check", 0.1, "ok", { skills: [{ name: "jira-triage", from: 3, to: 4 }] });
      await lrun("skill-check", 0.1, "ok", { skills: [{ name: "ngmis-query", from: null, to: 1 }, { name: "jira-triage", from: 4, to: 5 }] });
      await lrun("nightly-review", 0.5, "ok", { pages: 4, reviewed: 1, cutShort: 1 });
      await lrun("nightly-review", 0.5, "ok", { pages: 10, reviewed: 1, cutShort: 0 });
      await lrun("nightly-review", 0.5, "skipped-budget");
      await lrun("lessons-upkeep", 0.02, "ok", { lessonsAdded: 1, lessonsChanged: 0 });
      const t = await status();
      expect(t).toContain("*Learning* (last day): 22 skill checks, 2 skills changed (jira-triage v5, ngmis-query new), $2.00\n");
      expect(t).toContain("\nNightly review: 2 people and places, 14 pages saved, 1 cut short, $1.00");
      expect(t).toContain("\nLessons upkeep: 1 added, $0.02");
      expect(t).not.toContain("Quiet moments");
    });
    test("a day with checks that changed nothing says so; runs older than a day, failures and refusals are handled", async () => {
      await lrun("skill-check", 0.1, "ok", { skills: [] });
      await lrun("skill-check", 0.1, "error");
      await lrun("skill-check", 0.1, "ok", { skills: [{ name: "old", from: null, to: 1 }] }, NOW.getTime() - 2 * 86_400_000);
      await lrun("lessons-upkeep", 0.02, "ok", { lessonsAdded: 0, lessonsChanged: 0 });
      const t = await status();
      expect(t).toContain("*Learning* (last day): 2 skill checks, no skills changed, 1 failed, $0.20");
      expect(t).toContain("Lessons upkeep: no lesson changes, $0.02");
    });
    test("a long list is capped, and a name cannot inject markup", async () => {
      await lrun("skill-check", 0.1, "ok", { skills: Array.from({ length: 7 }, (_, i) => ({ name: i === 0 ? "x<!channel>*b*" : `s${i}`, from: null, to: 1 })) });
      const t = await status();
      expect(t).toContain("7 skills changed (x__channel__b_ new, s1 new, s2 new, s3 new, s4 new and 2 more)");
      expect(t).not.toContain("<!channel>");
    });
  });
  describe("channel compaction", () => {
    afterEach(() => delete process.env.SLAUDE_CHANNEL_COMPACT);
    test("off: no session line and no compaction line", async () => {
      await ledger("channel-compact", 0.2, "ok");
      await ChannelWake.noteMeasured("A1", "CONE", 45_000, NOW.getTime());
      const t = await status();
      expect(t).not.toContain("session about");
      // The 7 day line is about runs that happened, whatever the mode now.
      expect(t).toContain("1 compactions");
    });
    test("shadow or on: each channel shows its size estimate, count, cost and last time", async () => {
      process.env.SLAUDE_CHANNEL_COMPACT = "on";
      await ChannelWake.noteMeasured("A1", "CONE", 45_000, NOW.getTime());
      await ChannelWake.noteRecorded("A1", "CONE", 2500, NOW.getTime());
      const run = await Runs.start({ agentId: "A1", pass: "channel-compact", scope: "channel-compact:CONE", day: "2026-10-26", startedAt: NOW.getTime() });
      await ChannelWake.noteCompactStart("A1", "CONE", run, NOW.getTime());
      await ChannelWake.noteCompactSettled("A1", run, { ok: true, costUsd: 0.25 }, NOW.getTime());
      const t = await status();
      // 45000 plus 2500 characters at the default 2.5 per token.
      expect(t).toContain("<#CONE>: no wake yet; session about 46,000 tokens, 1 compactions ($0.25 in all), last 2026-10-26 12:00 UTC");
      expect(t).toContain("<#CTWO>: no wake yet; session about 0 tokens, 0 compactions ($0.00 in all), last never");
    });
    test("the week's compactions: count, median, highest, failures; a refused one is not counted", async () => {
      await ledger("channel-compact", 0.1, "ok");
      await ledger("channel-compact", 0.3, "ok");
      await ledger("channel-compact", 0.2, "error");
      await ledger("channel-compact", 0, "skipped-budget");
      const t = await status();
      expect(t).toContain("Last 7 days: 3 compactions, median $0.20, highest $0.30, 1 failed");
    });
  });
  test("one shared budget; a global Enabled: yes alone lists no channel", async () => {
    __setProactiveSoulSource(() => "## Proactive\n- Enabled: yes\n");
    const t = await status({ budget: { limitUsd: 1, timeZone: "UTC" } });
    expect(t).toContain("one shared budget");
    expect(t).toContain("No channel has proactive on.");
  });
  test("no manager: says that no wake runs", async () => {
    const t = await status({ managerId: null });
    expect(t).toContain("no manager");
  });
});

describe("the wake session sweep", () => {
  test("removes only old wake sessions, never a real thread", async () => {
    const mk = (thread: string) => Sessions.createForThread({ thread: { team_id: "T", channel_id: "U0MANAGER", thread_ts: thread, persona_id: "default" }, model: "", working_dir: "/tmp/w", permission_mode: "default" } as never);
    const old = await mk("wake:A1:old");
    const fresh = await mk("wake:A1:new");
    const real = await mk("1700.100");
    await db.run("UPDATE sessions SET updated_at = ? WHERE id = ?", [1000, old.id]);
    await db.run("UPDATE sessions SET updated_at = ? WHERE id = ?", [1000, real.id]);
    expect(await Sessions.deleteWakeSessionsBefore(5000)).toBe(1);
    expect(await Sessions.findById(old.id)).toBeNull();
    expect(await Sessions.findById(real.id)).not.toBeNull();
    expect(await Sessions.findById(fresh.id)).not.toBeNull();
  });
});

describe("/heartbeat status: thread hand-overs", () => {
  async function handover(thread: string, note: string, cost: number, outcome: Runs.RunOutcome | null, at = NOW.getTime()) {
    const id = await Runs.start({ agentId: "A1", pass: "thread-handover", scope: handoverScope("CONE", thread, note), day: "2026-10-26", startedAt: at });
    if (outcome) await Runs.finish(id, { tokens: T, costUsd: cost, outcome });
  }
  test("none in the last day: no line", async () => {
    await handover("1.1", "old", 0.1, "ok", NOW.getTime() - 2 * 86_400_000);
    expect(await status()).not.toContain("Thread hand-overs");
  });
  test("a line with the count and cost, then one per hand-over with its thread, note, result and cost", async () => {
    await handover("1700000000.000100", "they asked for the numbers", 0.25, "ok", NOW.getTime() - 3_600_000);
    await handover("1700000000.000200", "promise due", 0.5, "stopped-budget", NOW.getTime() - 1_800_000);
    await handover("1700000000.000300", "still going", 0, null);
    await handover("1700000000.000400", "refused by budget", 0, "skipped-budget");
    const t = await status();
    expect(t).toContain("*Thread hand-overs* (last day): 3 hand-overs, $0.75");
    expect(t).toContain('<#CONE> thread 1700000000.000100: "they asked for the numbers" (ok, $0.25,');
    expect(t).toContain('"promise due" (stopped by a cap, $0.50,');
    expect(t).toContain('"still going" (running, $0.00,');
    expect(t).not.toContain("refused by budget");
    // It counts in the proactive pool.
    expect(t).toContain("proactive $0.75 of $3.00");
  });
  test("a note cannot inject a tag or a mention, and a long list is cut", async () => {
    await handover("1.1", "<!channel> look <@U0ATTACKER> " + "x".repeat(300), 0, "ok");
    for (let i = 2; i <= 7; i++) await handover(`1.${i}`, `n${i}`, 0, "ok", NOW.getTime() - i * 1000);
    const t = await status();
    expect(t).not.toContain("<!channel>");
    expect(t).not.toContain("<@U0ATTACKER>");
    expect(t).toContain("and 2 more");
  });
});
