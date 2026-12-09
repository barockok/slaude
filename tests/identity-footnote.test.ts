/**
 * The identity footnote: the text, the payload forms (slackMessage), each posting path with a locked and an
 * unlocked thread, runtime UI without it, inbound text skipping it, a failed lookup, and the reply rules not
 * seeing it.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { ensureHome } from "../src/config/home";
import { __clearGuardrailsForTests, applyGuardrailChange } from "../src/db/guardrails";
import { __resetGuardrailSnapshotsForTests, refreshGuardrails } from "../src/guardrails/snapshot";
import * as OneOnOne from "../src/db/one-on-one";
import { FOOTNOTE_BLOCK_ID, MARKDOWN_BLOCK_MAX, SECTION_TEXT_MAX, SLACK_MAX_TEXT, slackMessage, slackMessageChunks } from "../src/gateway/slack/format";
import { AGENT_EMOJI, AGENT_FOOTNOTE, LOCKED_EMOJI, __resetFootnoteWarningForTests, footnoteFor, identityFootnote } from "../src/gateway/slack/identity-footnote";
import { __resetHeldDecisionsForTests, deliver, PROFILES, setOutboundApprover, type OutboundKind } from "../src/gateway/slack/outbound";
import { messageToText } from "../src/gateway/slack/message-text";
import { SlackSurface } from "../src/gateway/slack/surface";
import { slackHandlers, type SlackContext } from "../src/gateway/slack/mcp-tools";
import { sendProactive, type ProactivePostArgs, type ProactivePostContext } from "../src/proactive/post";
import { fakeBrain } from "./memory/fake-brain";
import { ensureGuardrailKeyForPg } from "./guardrails/helpers";
import type { SessionBinding } from "../src/gateway/core/surface";

ensureGuardrailKeyForPg();

const FOOT = "SLAUDE_SLACK_IDENTITY_FOOTNOTE";
const MD = "SLAUDE_SLACK_MARKDOWN_BLOCKS";
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of [FOOT, MD]) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  __resetFootnoteWarningForTests();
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
const AGENT = ctxBlock("Agent identity");

describe("the footnote text", () => {
  test("unlocked and locked", () => {
    expect(identityFootnote()).toBe("Agent identity");
    expect(identityFootnote(null)).toBe("Agent identity");
    expect(identityFootnote("U0LOCKED")).toBe("1on1 with <@U0LOCKED>");
  });
  test("as an emoji it tells the two identities apart and names nobody", () => {
    expect(identityFootnote(null, "emoji")).toBe(":robot_face:");
    expect(identityFootnote("U0LOCKED", "emoji")).toBe(":lock:");
    expect(identityFootnote("U0LOCKED", "emoji")).not.toContain("U0LOCKED");
    expect(AGENT_EMOJI).not.toBe(LOCKED_EMOJI);
  });
});

describe("the setting", () => {
  test("off by default; on and text mean text; emoji is its own mode; anything else is off", async () => {
    const { env } = await import("../src/config/env");
    const read = (v?: string) => {
      if (v === undefined) delete process.env[FOOT];
      else process.env[FOOT] = v;
      return env.slackIdentityFootnote();
    };
    expect(read()).toBe("off");
    for (const v of ["on", "1", "true", "yes", "text", " TEXT "]) expect(read(v)).toBe("text");
    for (const v of ["emoji", " Emoji "]) expect(read(v)).toBe("emoji");
    for (const v of ["off", "0", "", "emoticon"]) expect(read(v)).toBe("off");
  });
});

describe("slackMessage", () => {
  const FN = "Agent identity";
  test("without a footnote, payloads are exactly today's (table)", () => {
    const long = "**b** " + "a".repeat(MARKDOWN_BLOCK_MAX);
    const cases: { text: string; opts: { flag: boolean; update?: boolean }; want: unknown }[] = [
      { text: "*hi*", opts: { flag: false }, want: { text: "*hi*" } },
      { text: "*hi*", opts: { flag: false, update: true }, want: { text: "*hi*" } },
      { text: "x".repeat(5000), opts: { flag: false }, want: { text: "x".repeat(5000) } },
      { text: "**hi**", opts: { flag: true }, want: { text: "**hi**", blocks: [{ type: "markdown", text: "**hi**" }] } },
      { text: long, opts: { flag: true }, want: { text: "*b* " + "a".repeat(MARKDOWN_BLOCK_MAX) } },
      { text: long, opts: { flag: true, update: true }, want: { text: "*b* " + "a".repeat(MARKDOWN_BLOCK_MAX), blocks: [] } },
    ];
    for (const c of cases) {
      expect(slackMessage(c.text, c.opts)).toEqual(c.want as any);
      expect(slackMessage(c.text, { ...c.opts, footnote: null })).toEqual(c.want as any);
    }
  });
  test("flag off, short: section plus context, same text as fallback", () => {
    expect(slackMessage("*hi*", { flag: false, footnote: FN })).toEqual({ text: "*hi*", blocks: [{ type: "section", text: { type: "mrkdwn", text: "*hi*" } }, AGENT] });
  });
  test("flag off, at 3000: still blocks; over 3000: italic last line, no blocks", () => {
    expect(slackMessage("a".repeat(SECTION_TEXT_MAX), { flag: false, footnote: FN }).blocks).toHaveLength(2);
    const m = slackMessage("a".repeat(SECTION_TEXT_MAX + 1), { flag: false, footnote: FN });
    expect(m.blocks).toBeUndefined();
    expect(m.text).toBe("a".repeat(SECTION_TEXT_MAX + 1) + "\n\n_Agent identity_");
  });
  test("flag on: markdown block plus context", () => {
    expect(slackMessage("**hi**", { flag: true, footnote: FN })).toEqual({ text: "**hi**", blocks: [{ type: "markdown", text: "**hi**" }, AGENT] });
  });
  test("flag on, over the markdown limit: converted text, short enough for a section or italic line", () => {
    const m = slackMessage("**b** " + "a".repeat(MARKDOWN_BLOCK_MAX), { flag: true, footnote: FN });
    expect(m.blocks).toBeUndefined();
    expect(m.text.startsWith("*b* ")).toBe(true);
    expect(m.text.endsWith("\n\n_Agent identity_")).toBe(true);
  });
  test("an update on the text path clears stale blocks; a block form replaces them", () => {
    expect(slackMessage("a".repeat(SECTION_TEXT_MAX + 1), { flag: false, update: true, footnote: FN }).blocks).toEqual([]);
    expect(slackMessage("x".repeat(MARKDOWN_BLOCK_MAX + 1), { flag: true, update: true, footnote: FN }).blocks).toEqual([]);
    expect(slackMessage("hi", { flag: true, update: true, footnote: FN }).blocks).toHaveLength(2);
  });
  test("a footnote that would break the element limit is appended, never a failing block", () => {
    const m = slackMessage("hi", { flag: true, footnote: "f".repeat(SECTION_TEXT_MAX + 1) });
    expect(m.blocks).toBeUndefined();
    expect(m.text.startsWith("hi\n\n_")).toBe(true);
  });
  test("an empty text is only the italic line (a section cannot be empty)", () => {
    expect(slackMessage("", { flag: false, footnote: FN })).toEqual({ text: "_Agent identity_" });
  });
  test("an emoji footnote is a context block like the text one, and stands alone (no italics) when it must be a line", () => {
    expect(slackMessage("hi", { flag: true, footnote: ":lock:" })).toEqual({ text: "hi", blocks: [{ type: "markdown", text: "hi" }, ctxBlock(":lock:")] });
    const long = "a".repeat(SECTION_TEXT_MAX + 1);
    expect(slackMessage(long, { flag: false, footnote: ":robot_face:" })).toEqual({ text: `${long}\n\n:robot_face:` });
    expect(slackMessage("", { flag: false, footnote: ":lock:" })).toEqual({ text: ":lock:" });
  });
  test("chunks: the footnote goes on the last chunk only", () => {
    const text = "a".repeat(25) + "b".repeat(25) + "c".repeat(5);
    const parts = slackMessageChunks(text, { flag: false, footnote: FN }, 25);
    expect(parts).toHaveLength(3);
    expect(parts[0]).toEqual({ text: "a".repeat(25) });
    expect(parts[1]).toEqual({ text: "b".repeat(25) });
    expect(parts[2]!.blocks).toHaveLength(2);
    expect(slackMessageChunks("x", { flag: false, footnote: FN }, SLACK_MAX_TEXT)).toHaveLength(1);
  });
});

describe("profiles", () => {
  test("only the agent's chat messages declare a footnote", () => {
    const declared = (Object.keys(PROFILES) as OutboundKind[]).filter((k) => PROFILES[k].footnote).sort();
    expect(declared).toEqual(["edit", "post_message", "reply"]);
  });
  test("off by default, and footnoteFor needs the setting", async () => {
    const T = { channel: "C1", threadTs: "1.1" };
    expect(await footnoteFor("reply", "1.1", T)).toBeNull();
    process.env[FOOT] = "on";
    expect(await footnoteFor("reply", "1.1", T)).toBe(AGENT_FOOTNOTE);
    expect(await footnoteFor("runtime", "1.1", T)).toBeNull();
    expect(await footnoteFor("proactive_post", "1.1", T)).toBeNull();
    expect(await footnoteFor("canvas", "1.1")).toBeNull();
  });
  test("emoji mode: a robot for the agent's own identity, a lock for a locked thread, and no mention", async () => {
    process.env[FOOT] = "emoji";
    const T = { channel: "C0EMOJI", threadTs: "7.7" };
    expect(await footnoteFor("reply", "7.7", T)).toBe(":robot_face:");
    expect(await footnoteFor("reply", "7.7", null)).toBe(":robot_face:");
    expect(await footnoteFor("reply", undefined, T)).toBeNull();
    const find = spyOn(OneOnOne, "find").mockResolvedValue({ locked_user: "U0LOCKED" } as never);
    try {
      expect(await footnoteFor("reply", "7.7", T)).toBe(":lock:");
    } finally {
      find.mockRestore();
    }
  });
  test("only a real thread_ts counts: a root, or a synthetic session key, has none", async () => {
    process.env[FOOT] = "on";
    expect(await footnoteFor("reply", undefined, { channel: "C1", threadTs: "1.1" })).toBeNull();
    expect(await footnoteFor("reply", null)).toBeNull();
    expect(await footnoteFor("reply", "channel:C1")).toBeNull();
    expect(await footnoteFor("reply", "wake:abc")).toBeNull();
    expect(await footnoteFor("reply", "1.1", null)).toBe(AGENT_FOOTNOTE);
  });
  test("a lookup failure gives no footnote and logs once", async () => {
    process.env[FOOT] = "on";
    const find = spyOn(OneOnOne, "find").mockRejectedValue(new Error("db down"));
    const err = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await footnoteFor("reply", "1.1", { channel: "C1", threadTs: "1.1" })).toBeNull();
      expect(await footnoteFor("reply", "1.1", { channel: "C1", threadTs: "1.1" })).toBeNull();
      expect(err).toHaveBeenCalledTimes(1);
    } finally {
      find.mockRestore();
      err.mockRestore();
    }
  });
});

function recorder() {
  const posts: any[] = [];
  const updates: any[] = [];
  const client = {
    chat: {
      postMessage: async (a: any) => (posts.push(a), { ts: "100.0", channel: a.channel }),
      update: async (a: any) => (updates.push(a), {}),
      postEphemeral: async () => ({}),
    },
  } as any;
  return { client, posts, updates };
}
const binding = (): SessionBinding => ({
  conversationId: "C1",
  threadRef: "123.456",
  inboundRef: "789.012",
  requestApproval: async () => ({ approved: true, by: "U1" }),
  reloadSession: () => true,
});
const lockThread = () => OneOnOne.lock({ channelId: "C1", threadTs: "123.456", lockedUser: "U0PERSON", createdBy: "U0PERSON" });
const lastBlock = (m: any) => m.blocks?.[m.blocks.length - 1];

describe("the surface", () => {
  test("setting off: payloads have no blocks, locked or not", async () => {
    await lockThread();
    const { client, posts } = recorder();
    await new SlackSurface(client, binding()).reply({ text: "hi" });
    expect(posts[0]).toEqual({ channel: "C1", thread_ts: "123.456", text: "hi", mrkdwn: true });
  });
  test("reply, unlocked then locked, then an edit of the same message", async () => {
    process.env[FOOT] = "on";
    const { client, posts, updates } = recorder();
    const s = new SlackSurface(client, binding());
    await s.reply({ text: "hi" });
    expect(lastBlock(posts[0])).toEqual(AGENT);
    await lockThread();
    await s.reply({ text: "hi again" });
    expect(lastBlock(posts[1])).toEqual(ctxBlock("1on1 with <@U0PERSON>"));
    await s.edit({ ref: "100.0", text: "now **done**" });
    expect(lastBlock(updates[0])).toEqual(ctxBlock("1on1 with <@U0PERSON>"));
    expect(updates[0].text).toBe("now *done*");
  });
  test("a thread reply has it; a reply at the channel's root (no thread_ts sent) has none, locked or not", async () => {
    process.env[FOOT] = "on";
    await lockThread();
    const { client, posts, updates } = recorder();
    const root = new SlackSurface(client, { ...binding(), threadRef: undefined });
    await root.reply({ text: "at root" });
    await root.edit({ ref: "1.0", text: "at root, edited" });
    expect(posts[0]).toEqual({ channel: "C1", thread_ts: undefined, text: "at root", mrkdwn: true });
    expect(updates[0].blocks).toBeUndefined();
    await new SlackSurface(client, binding()).reply({ text: "in thread" });
    expect(lastBlock(posts[1])).toEqual(ctxBlock("1on1 with <@U0PERSON>"));
  });
  test("a DM is locked by its message ts and posts as a thread: it has the footnote", async () => {
    process.env[FOOT] = "on";
    await OneOnOne.lock({ channelId: "D1", threadTs: "55.66", lockedUser: "U0PERSON", createdBy: "U0PERSON" });
    const { client, posts } = recorder();
    await new SlackSurface(client, { ...binding(), conversationId: "D1", threadRef: "55.66" }).reply({ text: "hi" });
    expect(lastBlock(posts[0])).toEqual(ctxBlock("1on1 with <@U0PERSON>"));
  });
  test("runtime and tracker text, and an ephemeral, carry no footnote", async () => {
    process.env[FOOT] = "on";
    const { client, posts, updates } = recorder();
    const s = new SlackSurface(client, binding());
    await s.reply({ text: "status", runtime: true });
    await s.reply({ text: "- [ ] a", tracker: true });
    await s.edit({ ref: "1.0", text: "status 2", runtime: true });
    await s.edit({ ref: "1.0", text: "- [x] a", tracker: true });
    for (const m of [...posts, ...updates]) expect(m.blocks).toBeUndefined();
  });
  test("a failing lock lookup posts without a footnote", async () => {
    process.env[FOOT] = "on";
    const find = spyOn(OneOnOne, "find").mockRejectedValue(new Error("db down"));
    const err = spyOn(console, "error").mockImplementation(() => {});
    try {
      const { client, posts } = recorder();
      await new SlackSurface(client, binding()).reply({ text: "hi" });
      expect(posts[0]).toEqual({ channel: "C1", thread_ts: "123.456", text: "hi", mrkdwn: true });
    } finally {
      find.mockRestore();
      err.mockRestore();
    }
  });
  test("markdown blocks on: [markdown, context]", async () => {
    process.env[FOOT] = "on";
    process.env[MD] = "1";
    const { client, posts } = recorder();
    await new SlackSurface(client, binding()).reply({ text: "**hi**" });
    expect(posts[0].blocks).toEqual([{ type: "markdown", text: "**hi**" }, AGENT]);
  });
});

describe("post_message", () => {
  const ctxFor = (r: ReturnType<typeof recorder>): SlackContext => ({ client: r.client, channel: "C1", threadTs: "123.456", inboundTs: "789.012" }) as SlackContext;
  test("into a thread elsewhere: carries the session's identity, not the destination's", async () => {
    process.env[FOOT] = "on";
    const r = recorder();
    await slackHandlers.post_message(ctxFor(r), { channel: "C9", text: "hello", thread_ts: "5.5" });
    expect(lastBlock(r.posts[0])).toEqual(AGENT);
    await lockThread();
    await slackHandlers.post_message(ctxFor(r), { channel: "C9", text: "hello", thread_ts: "5.5" });
    expect(lastBlock(r.posts[1])).toEqual(ctxBlock("1on1 with <@U0PERSON>"));
  });
  test("to a channel's root: no footnote, even from a locked session", async () => {
    process.env[FOOT] = "on";
    await lockThread();
    const r = recorder();
    await slackHandlers.post_message(ctxFor(r), { channel: "C9", text: "hello" });
    expect(r.posts[0].blocks).toBeUndefined();
  });
  test("a channel session's reply at root has none; post_message into a thread has the agent's", async () => {
    process.env[FOOT] = "on";
    const r = recorder();
    const ctx = { ...ctxFor(r), postTarget: "channel" as const };
    await slackHandlers.reply(ctx, { text: "x" });
    expect(r.posts[0].blocks).toBeUndefined();
    await slackHandlers.post_message(ctx, { channel: "C9", text: "y", thread_ts: "5.5" });
    expect(lastBlock(r.posts[1])).toEqual(AGENT);
  });
  test("setting off: unchanged", async () => {
    await lockThread();
    const r = recorder();
    await slackHandlers.post_message(ctxFor(r), { channel: "C9", text: "hello" });
    expect(r.posts[0].blocks).toBeUndefined();
  });
  test("the legacy reply and edit tools carry it too", async () => {
    process.env[FOOT] = "on";
    await lockThread();
    const r = recorder();
    await slackHandlers.reply(ctxFor(r), { text: "x" });
    await slackHandlers.edit(ctxFor(r), { ts: "1.0", text: "y" });
    expect(lastBlock(r.posts[0])).toEqual(ctxBlock("1on1 with <@U0PERSON>"));
    expect(lastBlock(r.updates[0])).toEqual(ctxBlock("1on1 with <@U0PERSON>"));
  });
});

describe("proactive post", () => {
  const args = (): ProactivePostArgs => ({ audience: "channel", recipient: "C0CHAN", topic: "t", text: "all clear", evidence: "page-slug" }) as ProactivePostArgs;
  const ctx = (sink: any[]): ProactivePostContext => ({
    agentId: "U0AGENT",
    personaId: "default",
    managerId: "U0MGR",
    post: async (m) => (sink.push(m), { channel: m.channel, ts: "1.1" }),
    call: fakeBrain().call,
    now: () => new Date("2026-10-26T12:00:00Z"),
    timeZone: "UTC",
    config: () => ({ enabled: true, quietHours: null, maxPerPersonPerDay: 50, cooldownHours: 0, highest: "act" }),
  });
  test("posts at the root, so it never carries a footnote, even with the setting on", async () => {
    process.env[FOOT] = "on";
    const sink: any[] = [];
    const r = await sendProactive(args(), ctx(sink), { posts: 0 });
    expect(r.ok).toBe(true);
    expect(sink[0].blocks).toEqual([{ type: "section", text: { type: "mrkdwn", text: "all clear" } }]);
    expect(sink[0].text).toBe("all clear");
  });
  test("setting off: the section alone", async () => {
    const sink: any[] = [];
    const r = await sendProactive({ ...args(), recipient: "C0OTHER", topic: "other", text: "still clear" }, ctx(sink), { posts: 0 });
    expect(r.ok).toBe(true);
    expect(sink[0].blocks).toEqual([{ type: "section", text: { type: "mrkdwn", text: "still clear" } }]);
  });
});

describe("inbound text", () => {
  test("the footnote block is skipped; a message that is only a footnote is empty", () => {
    expect(messageToText({ text: "hello", blocks: [{ type: "section", text: { type: "mrkdwn", text: "hello" } }, AGENT] })).toBe("hello");
    expect(messageToText({ text: "", blocks: [AGENT] })).toBe("");
    expect(messageToText({ blocks: [{ type: "context", elements: [{ type: "mrkdwn", text: "other note" }] }] })).toBe("other note");
  });
});

describe("the reply rules", () => {
  beforeEach(async () => {
    __resetHeldDecisionsForTests();
    await __clearGuardrailsForTests();
    __resetGuardrailSnapshotsForTests();
    const md = "---\nname: replies\n---\n```rules\n- id: no-footnote\n  on: reply\n  match: { text: '(?i)agent identity|1on1 with' }\n  action: deny\n  message: Never.\n```";
    await applyGuardrailChange("default", { upsert: [{ slug: "replies", md, source: "file" }], by: "t" });
    await refreshGuardrails("default");
  });
  afterAll(async () => {
    setOutboundApprover(undefined);
    await __clearGuardrailsForTests();
    __resetGuardrailSnapshotsForTests();
  });
  test("a rule matching the footnote's words does not fire on a footnoted post, and still fires on the agent's text", async () => {
    process.env[FOOT] = "on";
    const { client, posts } = recorder();
    const s = new SlackSurface(client, binding(), "default");
    await s.reply({ text: "hello" });
    expect(lastBlock(posts[0])).toEqual(AGENT);
    await expect(s.reply({ text: "my agent identity is secret" })).rejects.toThrow("Never.");
  });
});
