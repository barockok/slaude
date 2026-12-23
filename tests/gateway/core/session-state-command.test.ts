import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { db } from "../../../src/db/schema";
import { AgentManager } from "../../../src/agent/manager";
import { parseSlashCommand } from "../../../src/gateway/slack/commands";
import { writeSoulFixture, WORLD } from "../../../src/gateway/sim/soul-fixture";
import { BOT, makeGw, nextTs, threadMsg, tick, type Gw } from "./private-harness";

const as = (g: Gw, user: string, text: string, thread: string) => {
  const m = threadMsg(g, text, thread);
  return { ...m, event: { ...m.event, channel: "C0TEAM", user } };
};

describe("/session", () => {
  beforeEach(async () => {
    await db.run("DELETE FROM sessions");
    await db.run("DELETE FROM seen_events");
    writeSoulFixture(WORLD);
  });
  afterEach(() => {
    delete process.env.SLAUDE_PRIVATE_NOTICES;
  });

  it("is parsed bare; with words it stays a message", () => {
    expect(parseSlashCommand("/session")).toEqual({ kind: "session" });
    expect(parseSlashCommand("/session notes please")).toBeNull();
  });

  const run = async (g: Gw, user: string) => {
    await g.emit("message", as(g, user, `<@${BOT}> /session`, nextTs()));
    await tick();
    return String(g.ephemerals.at(-1)?.text ?? "");
  };

  it("answers the caller privately, creates no session and runs no turn", async () => {
    const g = makeGw();
    const text = await run(g, "U0MEMBER");
    expect(g.ephemerals).toHaveLength(1);
    expect(g.ephemerals[0].user).toBe("U0MEMBER");
    expect(g.posts).toHaveLength(0);
    expect(g.sends).toHaveLength(0);
    expect(await db.query("SELECT id FROM sessions")).toHaveLength(0);
    expect(text.startsWith("```\nagent:\n")).toBe(true);
    expect(text.endsWith("\n```")).toBe(true);
    expect(text).not.toContain("<@");
    expect(text).toContain("manager: U0MGR");
    expect(text).toContain("speaker: U0MEMBER (member)");
    expect(text).toContain("trust: trusted");
    expect(text).toContain("(channel)");
  });

  const named = (userInfo: (a: { user: string }) => Promise<unknown>) =>
    makeGw({
      gateway: {
        lookupClientFactory: () => ({
          conversations: { info: async () => ({ channel: { name: "team-room" } }) },
          users: { info: userInfo },
        }),
      },
    });

  describe("names beside ids", () => {
    const SAVED = process.env.SLACK_BOT_TOKEN;
    beforeEach(() => {
      process.env.SLACK_BOT_TOKEN = "test-bot-token";
    });
    afterEach(() => {
      if (SAVED === undefined) delete process.env.SLACK_BOT_TOKEN;
      else process.env.SLACK_BOT_TOKEN = SAVED;
    });

    it("renders people as name (id) and the channel as #name (id)", async () => {
      const g = named(async ({ user }) => ({ user: { real_name: `Person ${user}` } }));
      const text = await run(g, "U0MEMBER");
      expect(text).toContain("manager: Person U0MGR (U0MGR)");
      expect(text).toContain("speaker: Person U0MEMBER (U0MEMBER) (member)");
      expect(text).toContain("channel: #team-room (C0TEAM)");
    });

    it("falls back to the id when a lookup fails", async () => {
      const g = named(async ({ user }) => {
        if (user === "U0MGR") throw new Error("user_not_found");
        return { user: { real_name: "Jane Doe" } };
      });
      const text = await run(g, "U0MEMBER");
      expect(text).toContain("manager: U0MGR\n");
      expect(text).toContain("speaker: Jane Doe (U0MEMBER) (member)");
    });

    it("does not wait for a slow lookup", async () => {
      const g = named(() => new Promise((r) => setTimeout(() => r({ user: { real_name: "Late" } }), 3_000)));
      const started = Date.now();
      await g.emit("message", as(g, "U0MEMBER", `<@${BOT}> /session`, nextTs()));
      for (let i = 0; i < 100 && !g.ephemerals.length; i++) await tick();
      expect(String(g.ephemerals.at(-1)?.text ?? "")).toContain("speaker: U0MEMBER (member)");
      expect(Date.now() - started).toBeLessThan(2_000);
    }, 10_000);
  });

  it("gives a member every field, ids included", async () => {
    const g = makeGw();
    const member = await run(g, "U0MEMBER");
    for (const label of ["agent id:", "session id:", "memory place:", "can approve cards here: no"]) expect(member).toContain(label);
  });

  it("is never posted to the channel, even with SLAUDE_PRIVATE_NOTICES off", async () => {
    process.env.SLAUDE_PRIVATE_NOTICES = "off";
    const g = makeGw();
    await run(g, WORLD.manager);
    expect(g.posts).toHaveLength(0);
    expect(g.ephemerals).toHaveLength(1);
  });

  it.each([
    ["channel", "channel"],
    ["group", "private"],
    ["mpim", "mpim"],
    ["im", "dm"],
  ])("maps the message's channel_type %s to %s", async (channelType, shown) => {
    const g = makeGw();
    const m = as(g, WORLD.manager, `<@${BOT}> /session`, nextTs());
    await g.emit("message", { ...m, event: { ...m.event, channel_type: channelType } });
    await tick();
    // In a DM the answer is a post into it, not an ephemeral.
    const text = String((channelType === "im" ? g.posts : g.ephemerals).at(-1)?.text ?? "");
    expect(text).toContain(`channel: C0TEAM (${shown})`);
  });

  it("the session_state tool of a live turn says the same", async () => {
    const g = makeGw();
    let resolver: ((id: string) => Promise<Record<string, any> | undefined>) | undefined;
    const g2 = (() => {
      const original = Object.getPrototypeOf(g.agent).setMcpResolver;
      Object.getPrototypeOf(g.agent).setMcpResolver = function (this: unknown, fn: any) { resolver = fn; return original.call(this, fn); };
      try {
        return makeGw();
      } finally {
        Object.getPrototypeOf(g.agent).setMcpResolver = original;
      }
    })();
    await g2.emit("message", as(g2, "U0APP", `<@${BOT}> who is your manager?`, nextTs()));
    await tick();
    const sessionId = g2.sends.at(-1)!.id;
    const servers = await resolver!(sessionId);
    const tool = servers!.slaude_surface.instance._registeredTools.session_state;
    const r = await tool.handler({}, {});
    const text = String(r.content[0].text);
    expect(text).toContain(`session id: ${sessionId}`);
    expect(text).toContain("speaker: <@U0APP> (approver)");
    expect(text).toContain("(channel)");
  });
});

/** An app_mention carries no channel_type: it is asked of Slack, through the cached lookup. */
describe("channel type of an app_mention", () => {
  const SAVED = process.env.SLACK_BOT_TOKEN;
  beforeEach(async () => {
    process.env.SLACK_BOT_TOKEN = "test-bot-token";
    await db.run("DELETE FROM sessions");
    await db.run("DELETE FROM seen_events");
    writeSoulFixture(WORLD);
  });
  afterEach(() => {
    if (SAVED === undefined) delete process.env.SLACK_BOT_TOKEN;
    else process.env.SLACK_BOT_TOKEN = SAVED;
  });

  /** The /session answer and the live turn's tool text for one mention, against a `conversations.info` stub. */
  async function mention(info: () => Promise<unknown>, text: string) {
    let resolver: ((id: string) => Promise<Record<string, any> | undefined>) | undefined;
    const proto = Object.getPrototypeOf(new AgentManager());
    const original = proto.setMcpResolver;
    proto.setMcpResolver = function (this: unknown, fn: any) { resolver = fn; return original.call(this, fn); };
    let g: Gw;
    try {
      g = makeGw({ gateway: { lookupClientFactory: () => ({ conversations: { info }, users: { info: async () => ({}) } }) } });
    } finally {
      proto.setMcpResolver = original;
    }
    const m = as(g, WORLD.manager, `<@${BOT}> ${text}`, nextTs());
    const { channel_type: _none, ...event } = m.event;
    await g.emit("app_mention", { ...m, event: { ...event, type: "app_mention" } });
    for (let i = 0; i < 100 && (text === "/session" ? !g.ephemerals.length : !g.sends.length); i++) await tick();
    if (text === "/session") return String(g.ephemerals.at(-1)?.text ?? "");
    const servers = await resolver!(g.sends.at(-1)!.id);
    const r = await servers!.slaude_surface.instance._registeredTools.session_state.handler({}, {});
    return String(r.content[0].text);
  }

  it.each([
    ["a public channel", { is_private: false }, "channel"],
    ["a private channel", { is_private: true }, "private"],
    ["a group DM", { is_private: true, is_mpim: true }, "mpim"],
  ])("%s", async (_what, channel, shown) => {
    const info = async () => ({ ok: true, channel });
    expect(await mention(info, "hello")).toContain(`channel: C0TEAM (${shown})`);
    expect(await mention(info, "/session")).toContain(`channel: C0TEAM (${shown})`);
  });

  it("a message event tells the type, so a following app_mention needs no lookup for it", async () => {
    let asked = 0;
    const info = async () => { asked++; throw new Error("not expected"); };
    const g = makeGw({ gateway: { lookupClientFactory: () => ({ conversations: { info }, users: { info: async () => ({}) } }) } });
    // Not addressed to the agent: dropped, but its channel_type is kept.
    const chatter = as(g, "U0MEMBER", "lunch?", nextTs());
    await g.emit("message", { ...chatter, event: { ...chatter.event, channel_type: "group" } });
    const m = as(g, WORLD.manager, `<@${BOT}> /session`, nextTs());
    const { channel_type: _none, ...event } = m.event;
    await g.emit("app_mention", { ...m, event: { ...event, type: "app_mention" } });
    await tick();
    expect(String(g.ephemerals.at(-1)?.text ?? "")).toContain("channel: C0TEAM (private)");
    // The one call is /session asking for the channel's name; the type needed none.
    expect(asked).toBe(1);
  });

  it("a failed lookup reads unknown", async () => {
    const info = async () => { throw new Error("missing_scope"); };
    expect(await mention(info, "hello")).toContain("channel: C0TEAM (unknown)");
  });

  it("a lookup slower than the deadline does not hold the turn", async () => {
    const started = Date.now();
    const info = () => new Promise((r) => setTimeout(() => r({ channel: { is_private: true } }), 3_000));
    expect(await mention(info, "/session")).toContain("channel: C0TEAM (unknown)");
    expect(Date.now() - started).toBeLessThan(2_000);
  }, 10_000);
});
