import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { writeFileSync } from "node:fs";
import { surfaceTools } from "../../../src/gateway/core/surface-mcp";
import type { Surface } from "../../../src/gateway/core/surface";
import {
  buildSessionState,
  formatSessionState,
  formatSessionStateBlock,
  type SessionStateDeps,
  type SessionStateInput,
} from "../../../src/gateway/core/session-state";
import { ApprovalGate } from "../../../src/gateway/slack/approval-gate";
import * as OneOnOne from "../../../src/db/one-on-one";
import * as Sessions from "../../../src/db/sessions";
import { __setGrantsReader } from "../../../src/access/role";
import { envelopeTrust } from "../../../src/soul/per-persona";
import { setSoulData, soulData } from "../../../src/soul/extract";
import { paths } from "../../../src/config/home";
import { db } from "../../../src/db/schema";
import { writeSoulFixture, WORLD } from "../../../src/gateway/sim/soul-fixture";
import { ensureGuardrailKeyForPg } from "../../guardrails/helpers";

ensureGuardrailKeyForPg();

const gate = new ApprovalGate({ action: () => {}, client: {} } as never, [], { gateBus: null });
const deps: SessionStateDeps = { approvers: (r) => gate.describeApprovers(r), model: (row) => row.model || "model-default" };

const input = (o: Partial<SessionStateInput> = {}): SessionStateInput => ({
  channelId: "C0TEAM",
  threadTs: "1.1",
  teamId: "T",
  channelType: "channel",
  userId: "U0MEMBER",
  origin: "slack",
  surface: "slack",
  ...o,
});
const state = (o: Partial<SessionStateInput> = {}) => buildSessionState(input(o), deps);

beforeEach(async () => {
  await db.run("DELETE FROM sessions");
  writeSoulFixture({ ...WORLD, channelOverrides: [{ channel: "C0PUB", approvers: ["U0CHAN"], mandate: "Answer only." }] });
});
afterEach(async () => {
  await OneOnOne._wipeForTests();
});

describe("people", () => {
  it("names the manager, the backup manager and the approvers here", async () => {
    const s = await state();
    expect(s.people.manager).toBe("<@U0MGR>");
    expect(s.people.backupManager).toBe("<@U0BACKUP>");
    expect(s.people.approvers).toContain("<@U0APP>");
    expect(s.people.speaker).toBe("<@U0MEMBER>");
  });

  it.each([
    ["U0MGR", "manager", "no"],
    ["U0BACKUP", "backup manager", "no"],
    ["U0APP", "approver", "yes"],
    ["U0MEMBER", "member", "no"],
  ] as const)("%s is %s, can approve: %s", async (userId, role, can) => {
    const s = await state({ userId });
    expect(s.people.speakerRole).toBe(role);
    expect(s.people.canApprove).toBe(can);
  });

  it("a manager can approve where the channel's card list names them, not by role alone", async () => {
    // The global approvers do not include the managers; a channel block appends them.
    expect((await state({ userId: "U0MGR" })).people.approvers).toBe("<@U0APP>");
    expect((await state({ userId: "U0MGR", channelId: "C0PUB" })).people.canApprove).toBe("yes");
  });

  it("a manager grant that is neither of the soul's managers is not called backup", async () => {
    __setGrantsReader(async () => [{ subjectKind: "user", subjectId: "U0GRANT", role: "manager", deny: false, dmOnly: false, source: "console" }]);
    try {
      expect((await state({ userId: "U0GRANT" })).people.speakerRole).toBe("manager (grant)");
    } finally {
      __setGrantsReader(null);
    }
  });

  it("a user on no list, outside every listed channel, has no role", async () => {
    expect((await state({ channelId: "C0OTHER", userId: "U0NOBODY" })).people.speakerRole).toBe("none");
  });

  it("a channel's approvers replace the global ones, with the managers appended", async () => {
    const s = await state({ channelId: "C0PUB", userId: "U0APP" });
    expect(s.people.approvers).toContain("<@U0CHAN>");
    expect(s.people.approvers).toContain("<@U0MGR>");
    expect(s.people.approvers).toContain("<@U0BACKUP>");
    expect(s.people.approvers).not.toContain("<@U0APP>");
    expect(s.people.speakerRole).toBe("member");
    expect(s.people.canApprove).toBe("no");
    expect((await state({ channelId: "C0PUB", userId: "U0CHAN" })).people.speakerRole).toBe("approver");
  });

  it("says when nobody or anybody may approve", async () => {
    const none = await buildSessionState(input(), { ...deps, approvers: async () => ({ ids: [], anyone: false }) });
    expect(none.people.approvers).toBe("nobody");
    const any = await buildSessionState(input(), { ...deps, approvers: async () => ({ ids: [], anyone: true }) });
    expect(any.people.approvers).toContain("anyone");
  });

  it("an unattended turn names no speaker", async () => {
    const s = await state({ userId: "U0MGR", origin: "cron", unattended: true });
    expect(s.people.speakerRole).toBe("unattended");
    expect(s.people.speaker).toBeUndefined();
    expect(s.people.manager).toBe("<@U0MGR>");
  });

  it("a panel operator has no Slack role", async () => {
    const s = await state({ userId: "operator@example.test", origin: "panel" });
    expect(s.people.speakerRole).toBe("unknown");
    expect(s.surface).toBe("panel");
    expect(s.session.trust).toBe("restricted");
  });
});

describe("session", () => {
  it.each([
    ["C0TEAM", "channel", "trusted"],
    ["C0PUB", "channel", "allowed"],
    ["C0OTHER", "group", "restricted"],
    ["D0DM", "im", "restricted"],
  ] as const)("%s (%s) is %s", async (channelId, channelType, trust) => {
    expect((await state({ channelId, channelType })).session.trust).toBe(trust);
  });

  it("names the channel type, and only guesses a DM from the id", async () => {
    expect((await state({ channelType: "group" })).session.channelType).toBe("private");
    expect((await state({ channelType: "mpim" })).session.channelType).toBe("mpim");
    expect((await state({ channelType: undefined })).session.channelType).toBe("unknown");
    expect((await state({ channelType: undefined, channelId: "D0DM" })).session.channelType).toBe("dm");
  });

  it("tells a DM, a channel session and a thread session apart, with the row's model", async () => {
    expect((await state()).session.kind).toBe("thread session");
    expect((await state({ channelId: "D0DM", channelType: "im" })).session.kind).toBe("DM");
    expect((await state({ channelRoot: true })).session.kind).toBe("channel session");
    const row = await Sessions.createForThread({
      thread: { team_id: "T", channel_id: "C0TEAM", thread_ts: "channel:C0TEAM" },
      working_dir: "/tmp/x",
      model: "model-row",
    } as never);
    const s = await state({ sessionId: row.id });
    expect(s.session.kind).toBe("channel session");
    expect(s.agent.model).toBe("model-row");
  });

  it("1on1 is off, locked or open", async () => {
    expect((await state()).oneOnOne).toBe("off");
    await OneOnOne.lock({ channelId: "C0TEAM", threadTs: "1.1", lockedUser: "U0MEMBER", createdBy: "U0MEMBER", teamId: "T" });
    expect((await state()).oneOnOne).toBe("locked (to <@U0MEMBER>)");
    await OneOnOne.setOpen("C0TEAM", "1.1", "read only");
    expect((await state()).oneOnOne).toBe("open (owner <@U0MEMBER>)");
  });

  it("reports the channel settings, and the mandate's boundary without its text", async () => {
    const s = await state({ channelId: "C0PUB" });
    expect(s.channel.engage).toContain("mode");
    expect(s.channel.proactive).toBe("off");
    expect(s.channel.threads).toBeString();
    expect(s.channel.mandate).toContain("channel:C0PUB");
    expect(formatSessionState(s)).not.toContain("Answer only.");
    expect((await state()).channel.mandate).toBe("global only");
    const dm = await state({ channelId: "D0DM", channelType: "im" });
    expect(dm.channel.engage).toContain("not applicable");
    expect(dm.channel.threads).toContain("not applicable");
  });

  it("marks a voice turn", async () => {
    expect((await state({ voice: true })).surface).toBe("slack (voice call)");
  });

  it("memory places read off until they are on", async () => {
    expect((await state()).session.memoryPlace).toBe("off");
  });

  it("with memory places on, gives the place or why there is none", async () => {
    process.env.SLAUDE_MEMORY_BOUNDARIES = "on";
    try {
      expect((await state()).session.memoryPlace).toMatch(/^(mb-[0-9a-f]+|unknown \(.+\))$/);
    } finally {
      delete process.env.SLAUDE_MEMORY_BOUNDARIES;
    }
  });
});

describe("unknowns", () => {
  it("a lookup that fails reads unknown instead of throwing", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const find = spyOn(OneOnOne, "find").mockRejectedValue(new Error("down"));
    try {
      const s = await buildSessionState(input({ userId: undefined }), {
        approvers: async () => { throw new Error("down"); },
        model: () => "",
      });
      expect(s.oneOnOne).toBe("unknown");
      expect(s.people.approvers).toBe("unknown");
      expect(s.people.speakerRole).toBe("unknown");
      expect(s.agent.model).toBe("unknown");
    } finally {
      find.mockRestore();
      warn.mockRestore();
    }
  });
});

describe("session_state tool", () => {
  const surface: Surface = {
    id: "slack",
    capabilities: new Set() as never,
    reply: async () => ({ ref: "r" }),
    getHistory: async () => ({ messages: [], hasMore: false }),
    requestApproval: async () => ({ approved: true, by: "U0MGR" }),
  };

  it("is mounted only with a builder, and returns its text for the surface", async () => {
    expect(surfaceTools(surface).map((t) => t.name)).not.toContain("session_state");
    const tool = surfaceTools(surface, {
      sessionState: async (id) => formatSessionState(await state({ surface: id, userId: "U0MGR" })),
    }).find((t) => t.name === "session_state")!;
    const r = await tool.handler({});
    expect(r.content[0]!.text).toContain("surface: slack");
    expect(r.content[0]!.text).toContain("manager: <@U0MGR>");
    expect(r.content[0]!.text).toContain("speaker: <@U0MGR> (manager)");
    expect(r.content[0]!.text).toContain("agent id:");
  });

  it("the /session block cannot be closed or made to ping by a value", async () => {
    const s = await state({ userId: "U0MGR" });
    const block = formatSessionStateBlock(s, { users: new Map([["U0MGR", "```<!channel>\nJane & co"]]), channel: "#a````b" });
    expect(block.match(/```/g)).toHaveLength(2);
    expect(block).toContain("speaker: '''&lt;!channel&gt; Jane &amp; co (U0MGR) (manager)");
    expect(block).toContain("channel: #a''''b (");
    const long = formatSessionStateBlock({ ...s, oneOnOne: "x".repeat(50_000) }, { users: new Map() });
    expect(long.length).toBeLessThan(40_000);
    expect(long.endsWith("\n(cut)\n```")).toBe(true);
  });

  it("a builder that throws is a tool error", async () => {
    const tool = surfaceTools(surface, { sessionState: async () => { throw new Error("boom"); } }).find((t) => t.name === "session_state")!;
    const r = (await tool.handler({})) as { isError?: boolean; content: { text: string }[] };
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain("boom");
  });
});

describe("describeApprovers on the approval gate", () => {
  const req = { channel: "C0TEAM", threadTs: "1.1", summary: "", app: { teamId: "T" } };
  const gateWith = (env: string[]) => new ApprovalGate({ action: () => {}, client: {} } as never, env, { gateBus: null });
  /** A default persona with no structured approvers: its file, then the env list, decide. */
  const legacy = (soulMd: string) => {
    setSoulData({ ...soulData(), approvers: [], channelOverrides: [] });
    writeFileSync(paths.soul, soulMd, "utf8");
  };

  it("names ids", async () => {
    expect(await gateWith([]).describeApprovers(req)).toEqual({ ids: ["U0APP"], anyone: false, scoped: [] });
  });

  it("says anyone when nothing names an approver", async () => {
    legacy("# SOUL\n");
    expect(await gateWith([]).describeApprovers(req)).toEqual({ ids: [], anyone: true, scoped: [] });
    expect((await state()).people.approvers).toContain("anyone");
    expect((await state()).people.canApprove).toBe("yes");
  });

  it("says nobody when every named approver is denied", async () => {
    legacy("# SOUL\n");
    setSoulData({ ...soulData(), blockedUsers: ["U0ENV"] });
    expect(await gateWith(["U0ENV"]).describeApprovers(req)).toEqual({ ids: [], anyone: false, scoped: [] });
    const s = await buildSessionState(input({ userId: "U0ENV" }), { ...deps, approvers: (r) => gateWith(["U0ENV"]).describeApprovers(r) });
    expect(s.people.approvers).toBe("nobody");
    expect(s.people.canApprove).toBe("no");
  });

  it("lists scoped approvers apart from the catch-all ones", async () => {
    setSoulData({
      ...soulData(),
      approvers: [
        { userId: "U0ANY", scope: "anything", catchall: true },
        { userId: "U0SQL", scope: "database migrations", catchall: false },
      ],
    });
    const s = await state({ userId: "U0SQL" });
    expect(s.people.approvers).toBe("<@U0ANY>");
    expect(s.people.scopedApprovers).toBe("<@U0SQL> (database migrations)");
    expect(s.people.canApprove).toBe("yes, only for a plan in their scope (database migrations)");
    expect(formatSessionState(s)).toContain("scoped approvers (only for a plan in their area): <@U0SQL>");
  });

  it("with scoped approvers only, says there is no catch-all", async () => {
    legacy("# SOUL\n\n## Approvers\n- <@U0SQL>: database migrations\n");
    const s = await state();
    expect(s.people.approvers).toContain("no catch-all");
    expect(s.people.scopedApprovers).toBe("<@U0SQL> (database migrations)");
  });

  it("lists legacy categories as scoped", async () => {
    legacy('# SOUL\n\n```approvers\n{"default": ["U0DEF"], "deploy": ["U0DEP"]}\n```\n');
    expect(await gateWith([]).describeApprovers(req)).toEqual({ ids: ["U0DEF"], anyone: false, scoped: [{ id: "U0DEP", scope: "category deploy" }] });
  });

  it("someone on the env list can approve without becoming an approver by role", async () => {
    legacy("# SOUL\n");
    const s = await buildSessionState(input({ userId: "U0ENV" }), { ...deps, approvers: (r) => gateWith(["U0ENV"]).describeApprovers(r) });
    expect(s.people.approvers).toBe("<@U0ENV>");
    expect(s.people.speakerRole).toBe("member");
    expect(s.people.canApprove).toBe("yes");
  });
});

describe("envelopeTrust", () => {
  it("a DM is restricted whatever its id looks like", () => {
    expect(envelopeTrust("default", "C0TEAM", true)).toBe("restricted");
    expect(envelopeTrust("default", "C0TEAM", false)).toBe("trusted");
  });

  it("session state takes a DM from the channel type, else from the id", async () => {
    expect((await state({ channelId: "C0TEAM", channelType: "im" })).session.trust).toBe("restricted");
    const uncached = await state({ channelId: "C0TEAM", channelType: undefined });
    expect(uncached.session.trust).toBe("trusted");
    expect(uncached.session.channelType).toBe("unknown");
    expect((await state({ channelId: "C0OTHER", channelType: undefined })).session.trust).toBe("restricted");
  });
});
