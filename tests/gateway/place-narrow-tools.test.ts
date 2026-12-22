/** read_channel and list_cron_jobs under memory places (rc.47): this turn's channel and boundary only; unchanged otherwise. */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import * as CronJobs from "../../src/db/cron-jobs";
import * as Domain from "../../src/db/domain";
import { db } from "../../src/db/schema";
import { adminHandlers, type SlackContext } from "../../src/gateway/slack/mcp-tools";
import { readChannelTool, type WakeToolContext } from "../../src/proactive/wake-tools";
import { __setProactiveSoulSource } from "../../src/soul/proactive";
import { setSoulData, __resetSoulDataMemo } from "../../src/soul/extract";
import { SoulDataSchema } from "../../src/soul/data";
import { resetBoundaryState } from "../helpers/boundary-state";

const TEAM = "T0TEAM";
const SOUL = "## Proactive\n- Enabled: yes\n\n## Channel C0ONCHANNE\n### Proactive\n- Enabled: yes\n\n## Channel C0OTHERCHA\n### Proactive\n- Enabled: yes\n";
let boundaryA = "";
let boundaryB = "";

beforeAll(() => {
  process.env.SLAUDE_AGENT_ID ??= "AGENT1";
});
beforeEach(async () => {
  __setProactiveSoulSource(() => SOUL);
  setSoulData(SoulDataSchema.parse({ manager: { userId: "U0MGR" } }));
  await resetBoundaryState();
  await db.run("DELETE FROM cron_jobs");
  await db.run("DELETE FROM boundaries");
  boundaryA = (await Domain.ensureBoundary({ service: "slack", workspace: TEAM, value: "C0ONCHANNE", kind: "channel", state: "observed" })).boundary.id;
  boundaryB = (await Domain.ensureBoundary({ service: "slack", workspace: TEAM, value: "C0OTHERCHA", kind: "channel", state: "observed" })).boundary.id;
});
afterEach(async () => {
  delete process.env.SLAUDE_MEMORY_BOUNDARIES;
  __setProactiveSoulSource(null);
  __resetSoulDataMemo();
  await resetBoundaryState();
  await db.run("DELETE FROM cron_jobs");
});

const history = { messages: [{ ts: "1.0", user: "U1", text: "hello" }], has_more: false };
const readCtx = (channel: string): WakeToolContext => ({ client: { conversations: { history: async () => history, replies: async () => history } } as never, channel, teamId: TEAM });
const job = (channel: string, prompt: string) =>
  CronJobs.create({ slackTeamId: TEAM, slackChannelId: channel, slackThreadTs: "100.0", channelId: channel, threadTs: "100.0", createdBy: "U0MGR", cronExpr: "0 9 * * *", prompt, nextRunAt: Date.now() + 1000 });

describe("read_channel", () => {
  test("under on it answers only for the channel of the current turn", async () => {
    process.env.SLAUDE_MEMORY_BOUNDARIES = "on";
    expect((await readChannelTool(readCtx("C0ONCHANNE"), { channel: "C0ONCHANNE" })).isError).toBeUndefined();
    const other = await readChannelTool(readCtx("C0ONCHANNE"), { channel: "C0OTHERCHA" });
    expect(other.isError).toBe(true);
    expect(other.content[0]!.text).toContain("channel this turn is in");
  });
  test("under on a wake's own channel session is the current channel", async () => {
    process.env.SLAUDE_MEMORY_BOUNDARIES = "on";
    const c = { ...readCtx("U0MANAGER"), wake: { runId: "r", deps: {} as never, channelSession: "C0ONCHANNE" } };
    expect((await readChannelTool(c, { channel: "C0ONCHANNE" })).isError).toBeUndefined();
    expect((await readChannelTool(c, { channel: "C0OTHERCHA" })).isError).toBe(true);
  });
  test("a persona outside the canary list is unchanged", async () => {
    process.env.SLAUDE_MEMORY_BOUNDARIES = "on";
    process.env.SLAUDE_MEMORY_BOUNDARIES_PERSONAS = "someone-else";
    try {
      expect((await readChannelTool(readCtx("C0ONCHANNE"), { channel: "C0OTHERCHA" })).isError).toBeUndefined();
    } finally {
      delete process.env.SLAUDE_MEMORY_BOUNDARIES_PERSONAS;
    }
  });
  for (const mode of ["off", "shadow", undefined]) {
    test(`mode ${mode ?? "unset"}: any channel the agent works in, as before`, async () => {
      if (mode) process.env.SLAUDE_MEMORY_BOUNDARIES = mode;
      expect((await readChannelTool(readCtx("C0ONCHANNE"), { channel: "C0OTHERCHA" })).isError).toBeUndefined();
      expect((await readChannelTool(readCtx("C0ONCHANNE"), { channel: "C0NOTWORKS" })).isError).toBe(true);
    });
  }
});

describe("list_cron_jobs", () => {
  const ctx = (channel: string) => ({ channel, userId: "U0MGR", teamId: TEAM, threadTs: "100.0" }) as SlackContext;
  test("under on it lists only the jobs of the current boundary", async () => {
    process.env.SLAUDE_MEMORY_BOUNDARIES = "on";
    await job("C0ONCHANNE", "alpha job");
    await job("C0OTHERCHA", "beta job");
    const text = (await adminHandlers.listCronJobs(ctx("C0ONCHANNE"))).content[0]!.text;
    expect(text).toContain("alpha job");
    expect(text).not.toContain("beta job");
    const other = (await adminHandlers.listCronJobs(ctx("C0OTHERCHA"))).content[0]!.text;
    expect(other).toContain("beta job");
    expect(other).not.toContain("alpha job");
    expect(boundaryA).not.toBe(boundaryB);
  });
  test("a job with no boundary (made from the console) is not listed in any place", async () => {
    process.env.SLAUDE_MEMORY_BOUNDARIES = "on";
    await CronJobs.create({ createdBy: "console", cronExpr: "0 9 * * *", prompt: "console job", channelId: "C0CONSOLE", nextRunAt: Date.now() + 1000 });
    expect((await adminHandlers.listCronJobs(ctx("C0ONCHANNE"))).content[0]!.text).toBe("No active cron jobs here.");
  });
  test("a turn whose place is unknown sees no jobs", async () => {
    process.env.SLAUDE_MEMORY_BOUNDARIES = "on";
    await job("C0ONCHANNE", "alpha job");
    expect((await adminHandlers.listCronJobs(ctx("C0UNSEEN"))).content[0]!.text).toBe("No active cron jobs here.");
  });
  for (const mode of ["off", "shadow"]) {
    test(`mode ${mode}: every active job, as before`, async () => {
      process.env.SLAUDE_MEMORY_BOUNDARIES = mode;
      await job("C0ONCHANNE", "alpha job");
      await job("C0OTHERCHA", "beta job");
      const text = (await adminHandlers.listCronJobs(ctx("C0ONCHANNE"))).content[0]!.text;
      expect(text).toContain("*Active cron jobs*");
      expect(text).toContain("alpha job");
      expect(text).toContain("beta job");
    });
  }
});

describe("cron job tools by id", () => {
  // placeFor keeps an answer for minutes and the boundaries are recreated per test, so each test asks from its own thread.
  let turn = 0;
  beforeEach(() => void turn++);
  const ctx = (channel: string) => ({ channel, userId: "U0MGR", teamId: TEAM, threadTs: `200.${turn}` }) as SlackContext;
  const tools: [string, (c: SlackContext, jobId: string) => ReturnType<typeof adminHandlers.removeCronJob>][] = [
    ["edit", (c, jobId) => adminHandlers.editCronJob(c, { jobId, prompt: "changed" })],
    ["pause", (c, jobId) => adminHandlers.pauseCronJob(c, { jobId })],
    ["resume", (c, jobId) => adminHandlers.resumeCronJob(c, { jobId })],
    ["remove", (c, jobId) => adminHandlers.removeCronJob(c, { jobId })],
  ];
  /** Rewrites a job's id so two jobs can share an 8-character prefix. */
  const withId = async (channel: string, id: string) => {
    const made = await job(channel, `job ${id}`);
    await db.run("UPDATE cron_jobs SET id = ? WHERE id = ?", [id, made.id]);
    return id;
  };

  for (const [name, run] of tools) {
    test(`under on ${name} treats another boundary's job as missing, by full id and by prefix`, async () => {
      process.env.SLAUDE_MEMORY_BOUNDARIES = "on";
      const hidden = await job("C0OTHERCHA", "beta job");
      const before = await CronJobs.findById(hidden.id);
      for (const id of [hidden.id, hidden.id.slice(0, 8)]) {
        const res = await run(ctx("C0ONCHANNE"), id);
        expect(res.isError).toBe(true);
        expect(res.content[0]!.text).toBe(`Job \`${id}\` not found.`);
      }
      expect(await CronJobs.findById(hidden.id)).toEqual(before);
    });

    test(`under on ${name} works on this boundary's job`, async () => {
      process.env.SLAUDE_MEMORY_BOUNDARIES = "on";
      const mine = await job("C0ONCHANNE", "alpha job");
      expect((await run(ctx("C0ONCHANNE"), mine.id.slice(0, 8))).isError).toBeUndefined();
    });
  }

  test("under on a turn whose place is unknown can act on no job", async () => {
    process.env.SLAUDE_MEMORY_BOUNDARIES = "on";
    const mine = await job("C0ONCHANNE", "alpha job");
    expect((await adminHandlers.removeCronJob(ctx("C0UNSEEN"), { jobId: mine.id })).isError).toBe(true);
    expect((await CronJobs.findById(mine.id))!.active).toBe(1);
  });

  test("under on a prefix shared with a hidden job resolves to the visible one", async () => {
    process.env.SLAUDE_MEMORY_BOUNDARIES = "on";
    const mine = await withId("C0ONCHANNE", "abcdef12-0000-0000-0000-000000000001");
    const hidden = await withId("C0OTHERCHA", "abcdef12-0000-0000-0000-000000000002");
    expect((await adminHandlers.removeCronJob(ctx("C0ONCHANNE"), { jobId: "abcdef12" })).isError).toBeUndefined();
    expect((await CronJobs.findById(mine))!.active).toBe(0);
    expect((await CronJobs.findById(hidden))!.active).toBe(1);
  });

  test("a prefix shared by two visible jobs is refused as ambiguous", async () => {
    process.env.SLAUDE_MEMORY_BOUNDARIES = "on";
    await withId("C0ONCHANNE", "abcdef12-0000-0000-0000-000000000001");
    await withId("C0ONCHANNE", "abcdef12-0000-0000-0000-000000000002");
    const res = await adminHandlers.removeCronJob(ctx("C0ONCHANNE"), { jobId: "abcdef12" });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain("matches multiple jobs");
    expect(await CronJobs.listActive()).toHaveLength(2);
  });

  test("a removed job is not found again, since the list no longer shows it", async () => {
    const mine = await job("C0ONCHANNE", "alpha job");
    await CronJobs.deactivate(mine.id);
    const res = await adminHandlers.resumeCronJob(ctx("C0ONCHANNE"), { jobId: mine.id });
    expect(res.content[0]!.text).toBe(`Job \`${mine.id}\` not found.`);
  });

  for (const mode of ["off", "shadow"]) {
    test(`mode ${mode}: any listed job can be removed, as before`, async () => {
      process.env.SLAUDE_MEMORY_BOUNDARIES = mode;
      const other = await job("C0OTHERCHA", "beta job");
      expect((await adminHandlers.removeCronJob(ctx("C0ONCHANNE"), { jobId: other.id.slice(0, 8) })).isError).toBeUndefined();
    });
  }
});
