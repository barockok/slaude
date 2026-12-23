import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { db } from "../../../src/db/schema";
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
    expect(text).toContain("manager: <@U0MGR>");
    expect(text).toContain("speaker: <@U0MEMBER> (member)");
    expect(text).toContain("trust: trusted");
    expect(text).toContain("(channel)");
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
