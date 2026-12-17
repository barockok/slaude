/**
 * The identity mark: the setting, the two forms (a footnote text with an emoji, or a reaction), the payload forms
 * (slackMessage), each posting path with a locked and an unlocked thread, runtime UI without it, inbound text
 * skipping the footnote and ignoring the reaction, a failed lookup, a failing reaction, and the reply rules not
 * seeing it.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { ensureHome } from "../src/config/home";
import { __clearGuardrailsForTests, applyGuardrailChange } from "../src/db/guardrails";
import { __resetGuardrailSnapshotsForTests, refreshGuardrails } from "../src/guardrails/snapshot";
import * as OneOnOne from "../src/db/one-on-one";
import { FOOTNOTE_BLOCK_ID, MARKDOWN_BLOCK_MAX, SECTION_TEXT_MAX, SLACK_MAX_TEXT, slackMessage, slackMessageChunks } from "../src/gateway/slack/format";
import { cardPoster } from "../src/background/proposal-cards";
import { AGENT_FOOTNOTE, PROACTIVE_FOOTNOTE, PROACTIVE_REACTION, __resetIdentityMarkWarningsForTests, __settleIdentityReactionsForTests, identityFootnote, identityMarkFor, identityReaction, proactiveMarkFor } from "../src/gateway/slack/identity-mark";
import { __resetHeldDecisionsForTests, deliver, PROFILES, setOutboundApprover, type OutboundKind } from "../src/gateway/slack/outbound";
import { messageToText } from "../src/gateway/slack/message-text";
import { onProactiveReaction } from "../src/proactive/feedback";
import { SlackSurface } from "../src/gateway/slack/surface";
import { slackHandlers, type SlackContext } from "../src/gateway/slack/mcp-tools";
import { proactiveBody, sendProactive, type ProactivePostArgs, type ProactivePostContext } from "../src/proactive/post";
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
const AGENT = ctxBlock(":robot_face: Agent identity");
const LOCK = ctxBlock(":lock: 1on1 with <@U0PERSON>");

describe("the footnote text", () => {
  test("an emoji and minimal words, unlocked and locked", () => {
    expect(identityFootnote()).toBe(":robot_face: Agent identity");
    expect(identityFootnote(null)).toBe(":robot_face: Agent identity");
    expect(identityFootnote("U0LOCKED")).toBe(":lock: 1on1 with <@U0LOCKED>");
    expect(AGENT_FOOTNOTE).toBe(":robot_face: Agent identity");
  });
  test("the reaction names the kind of identity and nobody", () => {
    expect(identityReaction(null)).toBe("robot_face");
    expect(identityReaction("U0LOCKED")).toBe("lock");
  });
});

describe("the setting", () => {
  test("off by default; on and text mean text; reaction and emoji mean reaction; anything else is off", async () => {
    const { env } = await import("../src/config/env");
    const read = (v?: string) => {
      if (v === undefined) delete process.env[FOOT];
      else process.env[FOOT] = v;
      return env.slackIdentityFootnote();
    };
    expect(read()).toBe("off");
    for (const v of ["on", "1", "true", "yes", "text", " TEXT "]) expect(read(v)).toBe("text");
    for (const v of ["reaction", " Reaction ", "emoji", " Emoji "]) expect(read(v)).toBe("reaction");
    for (const v of ["off", "0", "", "emoticon"]) expect(read(v)).toBe("off");
  });
});

describe("slackMessage", () => {
  const FN = ":robot_face: Agent identity";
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
    expect(m.text).toBe("a".repeat(SECTION_TEXT_MAX + 1) + "\n\n:robot_face: _Agent identity_");
  });
  test("flag on: markdown block plus context", () => {
    expect(slackMessage("**hi**", { flag: true, footnote: FN })).toEqual({ text: "**hi**", blocks: [{ type: "markdown", text: "**hi**" }, AGENT] });
  });
  test("flag on, over the markdown limit: converted text, short enough for a section or italic line", () => {
    const m = slackMessage("**b** " + "a".repeat(MARKDOWN_BLOCK_MAX), { flag: true, footnote: FN });
    expect(m.blocks).toBeUndefined();
    expect(m.text.startsWith("*b* ")).toBe(true);
    expect(m.text.endsWith("\n\n:robot_face: _Agent identity_")).toBe(true);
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
    expect(slackMessage("", { flag: false, footnote: FN })).toEqual({ text: ":robot_face: _Agent identity_" });
  });
  test("the fallback line keeps the emoji outside the italics, locked or not, and an empty text is only the line", () => {
    const long = "a".repeat(SECTION_TEXT_MAX + 1);
    const locked = ":lock: 1on1 with <@U0LOCKED>";
    expect(slackMessage(long, { flag: false, footnote: locked })).toEqual({ text: `${long}\n\n:lock: _1on1 with <@U0LOCKED>_` });
    expect(slackMessage("", { flag: false, footnote: locked })).toEqual({ text: ":lock: _1on1 with <@U0LOCKED>_" });
    expect(slackMessage(long, { flag: false, update: true, footnote: locked }).blocks).toEqual([]);
    // a footnote with no leading shortcode is italic as a whole
    expect(slackMessage("", { flag: false, footnote: "plain note" })).toEqual({ text: "_plain note_" });
  });
  test("in blocks the footnote is one context element, emoji and words verbatim", () => {
    expect(slackMessage("hi", { flag: true, footnote: ":lock: 1on1 with <@U0LOCKED>" })).toEqual({ text: "hi", blocks: [{ type: "markdown", text: "hi" }, ctxBlock(":lock: 1on1 with <@U0LOCKED>")] });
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
  test("only the agent's chat messages declare the mark; only a post, not an edit, declares the reaction", () => {
    const ids = (f: "identity" | "reaction") => (Object.keys(PROFILES) as OutboundKind[]).filter((k) => PROFILES[k][f]).sort();
    expect(ids("identity")).toEqual(["edit", "post_message", "reply"]);
    expect(ids("reaction")).toEqual(["post_message", "reply"]);
  });
  test("off by default, and the decision needs the setting", async () => {
    const T = { channel: "C1", threadTs: "1.1" };
    expect(await identityMarkFor("reply", "1.1", T)).toEqual({ form: "none" });
    process.env[FOOT] = "on";
    expect(await identityMarkFor("reply", "1.1", T)).toEqual({ form: "footnote", text: AGENT_FOOTNOTE });
    expect(await identityMarkFor("edit", "1.1", T)).toEqual({ form: "footnote", text: AGENT_FOOTNOTE });
    expect(await identityMarkFor("runtime", "1.1", T)).toEqual({ form: "none" });
    expect(await identityMarkFor("proactive_post", "1.1", T)).toEqual({ form: "none" }); // a proactive post never also gets the identity mark
    expect(await identityMarkFor("canvas", "1.1")).toEqual({ form: "none" });
  });
  test("reaction mode: a robot for the agent's own identity, a lock for a locked thread, no footnote, none on an edit", async () => {
    process.env[FOOT] = "reaction";
    const T = { channel: "C0EMOJI", threadTs: "7.7" };
    expect(await identityMarkFor("reply", "7.7", T)).toEqual({ form: "reaction", name: "robot_face" });
    expect(await identityMarkFor("post_message", "7.7", null)).toEqual({ form: "reaction", name: "robot_face" });
    expect(await identityMarkFor("reply", undefined, T)).toEqual({ form: "none" });
    expect(await identityMarkFor("edit", "7.7", T)).toEqual({ form: "none" });
    expect(await identityMarkFor("runtime", "7.7", T)).toEqual({ form: "none" });
    const find = spyOn(OneOnOne, "find").mockResolvedValue({ locked_user: "U0LOCKED" } as never);
    try {
      expect(await identityMarkFor("reply", "7.7", T)).toEqual({ form: "reaction", name: "lock" });
    } finally {
      find.mockRestore();
    }
  });
  test("only a real thread_ts counts: a root, or a synthetic session key, has none", async () => {
    process.env[FOOT] = "on";
    const none = { form: "none" as const };
    expect(await identityMarkFor("reply", undefined, { channel: "C1", threadTs: "1.1" })).toEqual(none);
    expect(await identityMarkFor("reply", null)).toEqual(none);
    expect(await identityMarkFor("reply", "channel:C1")).toEqual(none);
    expect(await identityMarkFor("reply", "wake:abc")).toEqual(none);
    expect(await identityMarkFor("reply", "1.1", null)).toEqual({ form: "footnote", text: AGENT_FOOTNOTE });
  });
  test("a lookup failure gives no mark, in either form, and logs once", async () => {
    const find = spyOn(OneOnOne, "find").mockRejectedValue(new Error("db down"));
    const err = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const v of ["on", "reaction"]) {
        process.env[FOOT] = v;
        expect(await identityMarkFor("reply", "1.1", { channel: "C1", threadTs: "1.1" })).toEqual({ form: "none" });
        expect(await identityMarkFor("reply", "1.1", { channel: "C1", threadTs: "1.1" })).toEqual({ form: "none" });
      }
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
  const reacts: any[] = [];
  const client = {
    chat: {
      postMessage: async (a: any) => (posts.push(a), { ts: "100.0", channel: a.channel }),
      update: async (a: any) => (updates.push(a), {}),
      postEphemeral: async () => ({}),
    },
    reactions: { add: async (a: any) => void reacts.push(a) },
  } as any;
  return { client, posts, updates, reacts };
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
    expect(lastBlock(posts[1])).toEqual(LOCK);
    await s.edit({ ref: "100.0", text: "now **done**" });
    expect(lastBlock(updates[0])).toEqual(LOCK);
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
    expect(lastBlock(posts[1])).toEqual(LOCK);
  });
  test("a DM is locked by its message ts and posts as a thread: it has the footnote", async () => {
    process.env[FOOT] = "on";
    await OneOnOne.lock({ channelId: "D1", threadTs: "55.66", lockedUser: "U0PERSON", createdBy: "U0PERSON" });
    const { client, posts } = recorder();
    await new SlackSurface(client, { ...binding(), conversationId: "D1", threadRef: "55.66" }).reply({ text: "hi" });
    expect(lastBlock(posts[0])).toEqual(LOCK);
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
    expect(lastBlock(r.posts[1])).toEqual(LOCK);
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
    expect(lastBlock(r.posts[0])).toEqual(LOCK);
    expect(lastBlock(r.updates[0])).toEqual(LOCK);
  });
});

describe("proactive post", () => {
  const args = (n = 0): ProactivePostArgs => ({ audience: "channel", recipient: `C0CHAN${n}`, topic: `t${n}`, text: "all clear", evidence: "page-slug" }) as ProactivePostArgs;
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
  test("text form: a root post carries the proactive footnote and nothing else", async () => {
    process.env[FOOT] = "text";
    const sink: any[] = [];
    const r = await sendProactive(args(1), ctx(sink), { posts: 0 });
    expect(r.ok).toBe(true);
    expect(sink[0].text).toBe("all clear");
    expect(sink[0].blocks).toEqual([{ type: "section", text: { type: "mrkdwn", text: "all clear" } }, ctxBlock(":zap: Proactive message")]);
    expect(sink[0].react).toBeUndefined();
  });
  test("text form with markdown blocks: markdown block then the footnote", async () => {
    process.env[FOOT] = "text";
    process.env[MD] = "1";
    const sink: any[] = [];
    await sendProactive(args(2), ctx(sink), { posts: 0 });
    expect(sink[0].blocks).toEqual([{ type: "markdown", text: "all clear" }, ctxBlock(PROACTIVE_FOOTNOTE)]);
  });
  test("text form: the DM to the manager carries it too, and never the identity footnote", async () => {
    process.env[FOOT] = "text";
    const sink: any[] = [];
    const r = await sendProactive({ audience: "manager", recipient: "U0MGR", topic: "m-dm", text: "a note", evidence: "page-slug" } as ProactivePostArgs, ctx(sink), { posts: 0 });
    expect(r.ok).toBe(true);
    const foots = sink[0].blocks.filter((b: any) => b.type === "context");
    expect(foots).toEqual([ctxBlock(":zap: Proactive message")]);
    expect(JSON.stringify(sink[0])).not.toContain("robot_face");
  });
  test("text too long for a block form: an italic last line and no blocks, the identity footnote's fallback", () => {
    const long = "x".repeat(SECTION_TEXT_MAX + 1);
    const b = proactiveBody(long, PROACTIVE_FOOTNOTE);
    expect(b.text).toBe(`${long}\n\n:zap: _Proactive message_`);
    expect(b.blocks).toEqual([{ type: "section", text: { type: "mrkdwn", text: b.text } }]);
  });
  test("reaction form: payload identical to setting off, with the reaction asked for", async () => {
    const off: any[] = [];
    await sendProactive(args(3), ctx(off), { posts: 0 });
    process.env[FOOT] = "reaction";
    const on: any[] = [];
    await sendProactive(args(90), ctx(on), { posts: 0 });
    const { react, ...rest } = on[0];
    expect(react).toBe("zap");
    const same = (m: any) => JSON.stringify({ ...m, channel: "x", metadata: undefined });
    expect(same(rest)).toBe(same(off[0]));
  });
  test("cardPoster adds the reaction after the post with the client that posted, not awaited, errors swallowed, payload unchanged", async () => {
    const calls: any[] = [];
    const reacts: any[] = [];
    const client: any = {
      chat: { postMessage: async (a: any) => (calls.push(a), { channel: a.channel, ts: "9.9" }) },
      reactions: { add: async (a: any) => (reacts.push(a), Promise.reject({ data: { error: "already_reacted" } })) },
    };
    const post = cardPoster({ client } as any);
    await post({ channel: "C0CHAN", text: "t", blocks: [], react: PROACTIVE_REACTION });
    await post({ channel: "C0CHAN", text: "t", blocks: [] });
    await settle();
    expect(reacts).toEqual([{ channel: "C0CHAN", timestamp: "9.9", name: "zap" }]);
    expect(calls[0]).toEqual(calls[1]);
  });
  test("setting off: no footnote, no reaction", async () => {
    const sink: any[] = [];
    await sendProactive(args(4), ctx(sink), { posts: 0 });
    expect(sink[0].react).toBeUndefined();
    expect(JSON.stringify(sink[0].blocks)).not.toContain("zap");
  });
  test("the mark decision follows the setting and the kind", () => {
    expect(proactiveMarkFor("proactive_post")).toEqual({ form: "none" });
    process.env[FOOT] = "text";
    expect(proactiveMarkFor("proactive_post")).toEqual({ form: "footnote", text: ":zap: Proactive message" });
    expect(proactiveMarkFor("reply")).toEqual({ form: "none" });
    process.env[FOOT] = "reaction";
    expect(proactiveMarkFor("proactive_post")).toEqual({ form: "reaction", name: "zap" });
  });
  test("setting off: the section alone", async () => {
    const sink: any[] = [];
    const r = await sendProactive({ ...args(91), text: "still clear" }, ctx(sink), { posts: 0 });
    expect(r.ok).toBe(true);
    expect(sink[0].blocks).toEqual([{ type: "section", text: { type: "mrkdwn", text: "still clear" } }]);
  });
});

describe("inbound text", () => {
  test("the footnote block is skipped; a message that is only a footnote is empty", () => {
    expect(messageToText({ text: "hello", blocks: [{ type: "section", text: { type: "mrkdwn", text: "hello" } }, AGENT] })).toBe("hello");
    expect(messageToText({ text: "", blocks: [AGENT] })).toBe("");
    const zap = ctxBlock(PROACTIVE_FOOTNOTE);
    expect(messageToText({ text: "hello", blocks: [{ type: "section", text: { type: "mrkdwn", text: "hello" } }, zap] })).toBe("hello");
    expect(messageToText({ text: "", blocks: [zap] })).toBe("");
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

// ---- the reaction form ----

/** A client whose `reactions.add` can be made to fail, and whose posts and edits are recorded. */
function reactor(add?: (a: any) => Promise<unknown> | unknown) {
  const r = recorder();
  if (add) r.client.reactions.add = async (a: any) => (r.reacts.push(a), add(a));
  return r;
}
const settle = () => __settleIdentityReactionsForTests();
const ctxFor = (r: ReturnType<typeof recorder>, over: Partial<SlackContext> = {}): SlackContext => ({ client: r.client, channel: "C1", threadTs: "123.456", inboundTs: "789.012", ...over }) as SlackContext;

describe("the reaction form", () => {
  beforeEach(() => {
    process.env[FOOT] = "reaction";
  });

  test("surface reply: one reaction on the posted message, robot then lock, and no block", async () => {
    const { client, posts, reacts } = recorder();
    const s = new SlackSurface(client, binding());
    await s.reply({ text: "hi" });
    await settle();
    expect(reacts).toEqual([{ channel: "C1", timestamp: "100.0", name: "robot_face" }]);
    expect(posts[0].blocks).toBeUndefined();
    await lockThread();
    await s.reply({ text: "again" });
    await settle();
    expect(reacts).toHaveLength(2);
    expect(reacts[1]).toEqual({ channel: "C1", timestamp: "100.0", name: "lock" });
    expect(JSON.stringify(reacts)).not.toContain("U0PERSON");
  });

  test("legacy reply tool: unlocked and locked", async () => {
    const r = recorder();
    await slackHandlers.reply(ctxFor(r), { text: "x" });
    await lockThread();
    await slackHandlers.reply(ctxFor(r), { text: "y" });
    await settle();
    expect(r.reacts.map((a) => a.name)).toEqual(["robot_face", "lock"]);
    expect(r.reacts[0]).toMatchObject({ channel: "C1", timestamp: "100.0" });
  });

  test("post_message into a thread: on the destination channel and the new ts, the session's identity", async () => {
    const r = recorder();
    await slackHandlers.post_message(ctxFor(r), { channel: "C9", text: "hello", thread_ts: "5.5" });
    await lockThread();
    await slackHandlers.post_message(ctxFor(r), { channel: "C9", text: "hello", thread_ts: "5.5" });
    await settle();
    expect(r.reacts).toEqual([
      { channel: "C9", timestamp: "100.0", name: "robot_face" },
      { channel: "C9", timestamp: "100.0", name: "lock" },
    ]);
  });

  test("the payload is byte-for-byte what it is with the setting off, on every path", async () => {
    const run = async (value: string | undefined, md: string | undefined) => {
      for (const [k, v] of [[FOOT, value], [MD, md]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await lockThread();
      const r = recorder();
      const s = new SlackSurface(r.client, binding());
      await s.reply({ text: "**hi** there" });
      await s.edit({ ref: "100.0", text: "now **done**" });
      await slackHandlers.reply(ctxFor(r), { text: "x" });
      await slackHandlers.edit(ctxFor(r), { ts: "1.0", text: "y" });
      await slackHandlers.post_message(ctxFor(r), { channel: "C9", text: "z", thread_ts: "5.5" });
      await settle();
      await OneOnOne._wipeForTests();
      return JSON.stringify({ posts: r.posts, updates: r.updates });
    };
    for (const md of [undefined, "1"]) expect(await run("reaction", md)).toBe(await run(undefined, md));
  });

  test("no identity mark at a root, on runtime text and trackers, or on an edit; a proactive post gets only its own", async () => {
    await lockThread();
    const { client, reacts } = recorder();
    await new SlackSurface(client, { ...binding(), threadRef: undefined }).reply({ text: "at root" });
    const s = new SlackSurface(client, binding());
    await s.reply({ text: "status", runtime: true });
    await s.reply({ text: "- [ ] a", tracker: true });
    await s.edit({ ref: "1.0", text: "edited" });
    await s.edit({ ref: "1.0", text: "status 2", runtime: true });
    const r = recorder();
    await slackHandlers.post_message(ctxFor(r), { channel: "C9", text: "root post" });
    await slackHandlers.edit(ctxFor(r), { ts: "1.0", text: "y" });
    await slackHandlers.reply({ ...ctxFor(r), postTarget: "channel" }, { text: "channel session root" });
    const sink: any[] = [];
    const proactive = await sendProactive(
      { audience: "channel", recipient: "C0REACT", topic: "react-topic", text: "all quiet here", evidence: "other-page" } as ProactivePostArgs,
      {
        agentId: "U0AGENT", personaId: "default", managerId: "U0MGR",
        post: async (m: any) => (sink.push(m), { channel: m.channel, ts: "1.1" }),
        call: fakeBrain().call, now: () => new Date("2026-10-26T12:00:00Z"), timeZone: "UTC",
        config: () => ({ enabled: true, quietHours: null, maxPerPersonPerDay: 50, cooldownHours: 0, highest: "act" }),
      } as ProactivePostContext,
      { posts: 0 },
    );
    expect(proactive).toMatchObject({ ok: true });
    await settle();
    expect([...reacts, ...r.reacts]).toEqual([]);
    // a proactive post is marked by its own mark (zap, via the poster), never by the identity reaction
    expect(sink[0].blocks).toEqual([{ type: "section", text: { type: "mrkdwn", text: "all quiet here" } }]);
    expect(sink[0].react).toBe("zap");
  });

  test("a streamed reply (posted once, edited many times) is reacted to once, after the first post", async () => {
    const { client, posts, updates, reacts } = recorder();
    const s = new SlackSurface(client, binding());
    const { ref } = await s.reply({ text: "par" });
    await settle();
    for (const t of ["part", "partial", "partial answer"]) await s.edit({ ref, text: t });
    await settle();
    expect(posts).toHaveLength(1);
    expect(updates).toHaveLength(3);
    expect(reacts).toEqual([{ channel: "C1", timestamp: "100.0", name: "robot_face" }]);
  });

  test("a failing lock lookup: no reaction", async () => {
    const find = spyOn(OneOnOne, "find").mockRejectedValue(new Error("db down"));
    const err = spyOn(console, "error").mockImplementation(() => {});
    try {
      const { client, posts, reacts } = recorder();
      await new SlackSurface(client, binding()).reply({ text: "hi" });
      await settle();
      expect(reacts).toEqual([]);
      expect(posts[0]).toEqual({ channel: "C1", thread_ts: "123.456", text: "hi", mrkdwn: true });
    } finally {
      find.mockRestore();
      err.mockRestore();
    }
  });

  describe("a reaction that fails", () => {
    test("a throw: the post's result is unchanged and one line is logged per process", async () => {
      const err = spyOn(console, "error").mockImplementation(() => {});
      try {
        const ok = recorder();
        const want = await new SlackSurface(ok.client, binding()).reply({ text: "hi" });
        const bad = reactor(() => {
          throw new Error("boom");
        });
        const s = new SlackSurface(bad.client, binding());
        expect(await s.reply({ text: "hi" })).toEqual(want);
        await s.reply({ text: "again" });
        const legacy = await slackHandlers.reply(ctxFor(bad), { text: "x" });
        expect(legacy.isError).toBeFalsy();
        await settle();
        expect(bad.reacts).toHaveLength(3);
        expect(bad.posts).toHaveLength(3);
        expect(err).toHaveBeenCalledTimes(1);
      } finally {
        err.mockRestore();
      }
    });
    test("a rejected promise and a synchronous throw both count", async () => {
      const err = spyOn(console, "error").mockImplementation(() => {});
      try {
        const rejected = reactor(async () => {
          throw new Error("rejected");
        });
        await new SlackSurface(rejected.client, binding()).reply({ text: "hi" });
        const sync = recorder();
        sync.client.reactions.add = () => {
          throw new Error("sync");
        };
        await new SlackSurface(sync.client, binding()).reply({ text: "hi" });
        await settle();
        expect(sync.posts).toHaveLength(1);
        expect(err).toHaveBeenCalledTimes(1);
      } finally {
        err.mockRestore();
      }
    });
    test("already_reacted, a missing scope and a rate limit are ordinary: swallowed, not logged", async () => {
      const err = spyOn(console, "error").mockImplementation(() => {});
      try {
        for (const code of ["already_reacted", "missing_scope", "ratelimited"]) {
          const r = reactor(async () => {
            throw Object.assign(new Error(`An API error occurred: ${code}`), { data: { error: code } });
          });
          const res = await new SlackSurface(r.client, binding()).reply({ text: "hi" });
          expect(res.ref).toBe("100.0");
          await settle();
          expect(r.reacts).toHaveLength(1);
        }
        expect(err).not.toHaveBeenCalled();
      } finally {
        err.mockRestore();
      }
    });
    test("a reaction that never answers does not hold the post", async () => {
      let release = () => {};
      const r = reactor(() => new Promise<void>((resolve) => (release = resolve)));
      const res = await new SlackSurface(r.client, binding()).reply({ text: "hi" });
      expect(res.ref).toBe("100.0");
      expect(r.reacts).toHaveLength(1);
      release();
      await settle();
    });
  });

  describe("an approval hold", () => {
    beforeEach(async () => {
      __resetHeldDecisionsForTests();
      await __clearGuardrailsForTests();
      __resetGuardrailSnapshotsForTests();
      const md = "---\nname: replies\n---\n```rules\n- id: prices\n  on: reply\n  match: { text: '(?i)price is' }\n  action: approve\n  message: Needs an approver.\n```";
      await applyGuardrailChange("default", { upsert: [{ slug: "replies", md, source: "file" }], by: "t" });
      await refreshGuardrails("default");
    });
    afterEach(async () => {
      setOutboundApprover(undefined);
      await __clearGuardrailsForTests();
      __resetGuardrailSnapshotsForTests();
    });
    const approver = (approved: boolean) => setOutboundApprover({ approvers: async () => ["UAPPROVER"], ask: async () => ({ approved, by: "UAPPROVER" }) });
    test("the placeholder carries nothing; the approved text, which replaces it, carries exactly one", async () => {
      approver(true);
      const { client, posts, updates, reacts } = recorder();
      const res = await new SlackSurface(client, binding(), "default").reply({ text: "the price is 40" });
      await settle();
      expect(res.ref).toBe("100.0");
      expect(posts).toHaveLength(1);
      expect(posts[0].text).toContain("Waiting for approval");
      expect(updates).toHaveLength(1);
      expect(reacts).toEqual([{ channel: "C1", timestamp: "100.0", name: "robot_face" }]);
    });
    test("a denial leaves the notice with no reaction", async () => {
      approver(false);
      const { client, reacts } = recorder();
      await expect(new SlackSurface(client, binding(), "default").reply({ text: "the price is 40" })).rejects.toThrow();
      await settle();
      expect(reacts).toEqual([]);
    });
    test("the legacy reply tool: same", async () => {
      approver(true);
      const r = recorder();
      await slackHandlers.reply(ctxFor(r), { text: "the price is 40" });
      await settle();
      expect(r.reacts).toEqual([{ channel: "C1", timestamp: "100.0", name: "robot_face" }]);
    });
  });
});

describe("the reaction on the inbound side", () => {
  test("a reaction to a message that is not a proactive post is ignored, so the runtime's own mark triggers nothing", async () => {
    for (const reaction of ["robot_face", "lock"]) {
      expect(await onProactiveReaction({ channel: "C1", messageTs: "100.0", userId: "U0AGENT", reaction }, {} as never)).toBe("ignored");
    }
  });
  test("a message's text reads the same with or without it (a reaction is not in the message)", () => {
    expect(messageToText({ text: "hello", reactions: [{ name: "robot_face", count: 1, users: ["U0AGENT"] }] } as never)).toBe("hello");
  });
});
