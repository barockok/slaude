/**
 * The scheduled-run mark: a message posted in a cron turn says so (an alarm clock), next to the identity part
 * (agent identity, or the 1on1 lock owner of the job). It applies at a channel's root too, since a cron job's
 * session key is synthetic and has no lock row.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { ensureHome } from "../src/config/home";
import * as OneOnOne from "../src/db/one-on-one";
import { FOOTNOTE_BLOCK_ID } from "../src/gateway/slack/format";
import { SCHEDULED_FOOTNOTE, __resetIdentityMarkWarningsForTests, __settleIdentityReactionsForTests, agentMessage, identityMarkFor, proactiveMarkFor } from "../src/gateway/slack/identity-mark";
import { messageToText } from "../src/gateway/slack/message-text";
import { slackHandlers, type SlackContext } from "../src/gateway/slack/mcp-tools";
import { SlackSurface } from "../src/gateway/slack/surface";
import type { SessionBinding } from "../src/gateway/core/surface";
import { ensureGuardrailKeyForPg } from "./guardrails/helpers";

ensureGuardrailKeyForPg();

const FOOT = "SLAUDE_SLACK_IDENTITY_FOOTNOTE";
const MD = "SLAUDE_SLACK_MARKDOWN_BLOCKS";
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of [FOOT, MD]) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  __resetIdentityMarkWarningsForTests();
});
afterEach(async () => {
  for (const k of [FOOT, MD]) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await OneOnOne._wipeForTests();
});
beforeAll(() => ensureHome());

const ctxBlock = (t: string) => ({ type: "context", block_id: FOOTNOTE_BLOCK_ID, elements: [{ type: "mrkdwn", text: t }] });
const last = (m: any) => m.blocks?.[m.blocks.length - 1];
const settle = () => __settleIdentityReactionsForTests();
const AGENT_SCHED = ctxBlock(":robot_face: Agent identity | :alarm_clock: Sched");
const LOCK_SCHED = ctxBlock(":lock: 1on1 with <@U0OWNER> | :alarm_clock: Sched");

function recorder() {
  const posts: any[] = [];
  const updates: any[] = [];
  const reacts: any[] = [];
  const client = {
    chat: {
      postMessage: async (a: any) => (posts.push(a), { ts: "100.0", channel: a.channel }),
      update: async (a: any) => (updates.push(a), {}),
    },
    reactions: { add: async (a: any) => void reacts.push(a) },
  } as any;
  return { client, posts, updates, reacts };
}
const binding = (over: Partial<SessionBinding> = {}): SessionBinding => ({
  conversationId: "C1",
  threadRef: undefined,
  inboundRef: "789.012",
  requestApproval: async () => ({ approved: true, by: "U1" }),
  reloadSession: () => true,
  scheduled: {},
  ...over,
});
const cronCtx = (r: ReturnType<typeof recorder>, over: Partial<SlackContext> = {}): SlackContext =>
  ({ client: r.client, channel: "C1", threadTs: "cron:j1", inboundTs: "789.012", postTarget: "channel", origin: "cron", cronJobId: "j1", ...over }) as SlackContext;

describe("the footnote form", () => {
  beforeEach(() => {
    process.env[FOOT] = "text";
  });
  test("channel root, agent identity: both parts in one context block", async () => {
    const r = recorder();
    await new SlackSurface(r.client, binding()).reply({ text: "hi" });
    expect(last(r.posts[0])).toEqual(AGENT_SCHED);
    expect(SCHEDULED_FOOTNOTE).toBe(":alarm_clock: Sched");
  });
  test("channel root, job with a lock owner: lock plus mention", async () => {
    const r = recorder();
    await new SlackSurface(r.client, binding({ scheduled: { lockedUser: "U0OWNER" } })).reply({ text: "hi" });
    expect(last(r.posts[0])).toEqual(LOCK_SCHED);
  });
  test("a job with no owner in a thread that was locked later shows the lock owner", async () => {
    await OneOnOne.lock({ channelId: "C1", threadTs: "123.456", lockedUser: "U0OTHER", createdBy: "U0OTHER" });
    const r = recorder();
    await new SlackSurface(r.client, binding({ threadRef: "123.456" })).reply({ text: "hi" });
    expect(JSON.stringify(last(r.posts[0]))).toContain("1on1 with <@U0OTHER>");
  });
  test("the job's own owner wins over a lock row", async () => {
    await OneOnOne.lock({ channelId: "C1", threadTs: "123.456", lockedUser: "U0OTHER", createdBy: "U0OTHER" });
    const r = recorder();
    await new SlackSurface(r.client, binding({ threadRef: "123.456", scheduled: { lockedUser: "U0OWNER" } })).reply({ text: "hi" });
    expect(last(r.posts[0])).toEqual(LOCK_SCHED);
  });
  test("in a real thread: same rule", async () => {
    const r = recorder();
    await new SlackSurface(r.client, binding({ threadRef: "123.456", scheduled: { lockedUser: "U0OWNER" } })).reply({ text: "hi" });
    expect(last(r.posts[0])).toEqual(LOCK_SCHED);
  });
  test("an edit keeps the text, adds no reaction", async () => {
    const m = await agentMessage("x", { kind: "edit", sentThread: undefined, scheduled: {}, update: true });
    expect(last(m.message)).toEqual(AGENT_SCHED);
    expect(m.mark.form).toBe("footnote");
  });
  test("post_message at a root and the legacy reply tool, from the mcp context", async () => {
    const r = recorder();
    await slackHandlers.post_message(cronCtx(r, { cronOauthUser: "U0OWNER" }), { channel: "C9", text: "hello" });
    expect(last(r.posts[0])).toEqual(LOCK_SCHED);
    await slackHandlers.reply(cronCtx(r), { text: "x" });
    expect(last(r.posts[1])).toEqual(AGENT_SCHED);
  });
  test("a wake or other cron-origin turn with no cronJobId is not marked scheduled at a root", async () => {
    const r = recorder();
    await slackHandlers.reply(cronCtx(r, { cronJobId: undefined }), { text: "x" });
    expect(r.posts[0].blocks).toBeUndefined();
  });
  test("inbound text skips the block", async () => {
    const r = recorder();
    await new SlackSurface(r.client, binding()).reply({ text: "hi" });
    expect(messageToText(r.posts[0] as any)).not.toContain("Scheduled");
  });
  test("a text too long for a block: italic last line carries both parts", async () => {
    const r = recorder();
    await new SlackSurface(r.client, binding()).reply({ text: "a".repeat(3500) });
    expect(r.posts[0].blocks).toBeUndefined();
    expect(r.posts[0].text.endsWith("\n\n:robot_face: _Agent identity | :alarm_clock: Sched_")).toBe(true);
  });
});

describe("the reaction form", () => {
  beforeEach(() => {
    process.env[FOOT] = "reaction";
  });
  test("identity reaction and alarm_clock, no block", async () => {
    const r = recorder();
    await new SlackSurface(r.client, binding()).reply({ text: "hi" });
    await settle();
    expect(r.posts[0].blocks).toBeUndefined();
    expect(r.reacts.map((x) => x.name).sort()).toEqual(["alarm_clock", "robot_face"]);
    expect(r.reacts.every((x) => x.channel === "C1" && x.timestamp === "100.0")).toBe(true);
  });
  test("a lock owner: lock and alarm_clock", async () => {
    const r = recorder();
    await new SlackSurface(r.client, binding({ scheduled: { lockedUser: "U0OWNER" } })).reply({ text: "hi" });
    await settle();
    expect(r.reacts.map((x) => x.name).sort()).toEqual(["alarm_clock", "lock"]);
  });
  test("an edit adds no reaction", async () => {
    const m = await agentMessage("x", { kind: "edit", sentThread: undefined, scheduled: {}, update: true });
    expect(m.mark.form).toBe("none");
  });
  test("a failing reaction never fails the post", async () => {
    const r = recorder();
    r.client.reactions.add = async () => {
      throw { data: { error: "already_reacted" } };
    };
    await new SlackSurface(r.client, binding()).reply({ text: "hi" });
    await settle();
    expect(r.posts).toHaveLength(1);
  });
});

describe("unchanged paths", () => {
  test("setting off: payload identical with and without the scheduled input", async () => {
    const a = recorder();
    const b = recorder();
    await new SlackSurface(a.client, binding()).reply({ text: "hi" });
    await new SlackSurface(b.client, binding({ scheduled: undefined })).reply({ text: "hi" });
    expect(a.posts).toEqual(b.posts);
    expect(a.posts[0].blocks).toBeUndefined();
    await settle();
    expect(a.reacts).toHaveLength(0);
  });
  test("a normal turn at a root is still unmarked; in a thread it is the plain identity", async () => {
    process.env[FOOT] = "text";
    const r = recorder();
    await new SlackSurface(r.client, binding({ scheduled: undefined })).reply({ text: "hi" });
    expect(r.posts[0].blocks).toBeUndefined();
    await new SlackSurface(r.client, binding({ scheduled: undefined, threadRef: "123.456" })).reply({ text: "hi" });
    expect(last(r.posts[1])).toEqual(ctxBlock(":robot_face: Agent identity"));
  });
  test("proactive_post keeps its single zap mark and never the cron part", async () => {
    process.env[FOOT] = "text";
    expect(proactiveMarkFor("proactive_post")).toEqual({ form: "footnote", text: ":zap: Proactive message" });
    expect(await identityMarkFor("proactive_post", undefined, undefined, {})).toEqual({ form: "none" });
    expect(await identityMarkFor("proactive_post", "1.2", undefined, {})).toEqual({ form: "none" });
  });
  test("a kind without identity gets nothing even when scheduled", async () => {
    process.env[FOOT] = "text";
    expect(await identityMarkFor("runtime", undefined, undefined, {})).toEqual({ form: "none" });
  });
});
