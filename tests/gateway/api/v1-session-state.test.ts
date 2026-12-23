/** session_state as a node calls it: POST /v1/tools/surface/session_state on a job token. */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createGateway } from "../../../src/gateway/core/gateway";
import { AgentManager } from "../../../src/agent/manager";
import type { Transport } from "../../../src/gateway/core/transport";
import { JOB_HEADER, mintJobToken, type JobClaims } from "../../../src/gateway/api/auth";
import { writeSoulFixture, WORLD } from "../../../src/gateway/sim/soul-fixture";
import { ensureHome } from "../../../src/config/home";

const NODE_TOKEN = "session-state-node-token";
let fetchV1: (req: Request) => Promise<Response | null>;

beforeAll(() => {
  process.env.SLAUDE_NODE_TOKEN = NODE_TOKEN;
  process.env.SLAUDE_JOB_SECRET = "session-state-job-secret";
  ensureHome();
  writeSoulFixture(WORLD);
  const t: Transport = {
    client: { auth: { test: async () => ({ user_id: "U_SLAUDE", bot_id: "B_SLAUDE", team: "T", url: "x" }) } } as any,
    action: () => {}, event: () => {}, use: () => {}, start: async () => {}, stop: async () => {},
  };
  const handle = createGateway(new AgentManager(), t);
  fetchV1 = (req) => handle.fetchV1(req);
});

afterAll(() => {
  delete process.env.SLAUDE_NODE_TOKEN;
  delete process.env.SLAUDE_JOB_SECRET;
});

async function call(extra: Partial<JobClaims>): Promise<string> {
  const token = mintJobToken({
    tenant: "default", persona: "default", session: "S-state", team: "T1", channel: "C0TEAM", thread: "300.0",
    initiator: WORLD.manager, scope: "turn", ...extra,
  });
  const res = await fetchV1(new Request("http://gw/v1/tools/surface/session_state", {
    method: "POST",
    headers: { authorization: `Bearer ${NODE_TOKEN}`, [JOB_HEADER]: token },
    body: "{}",
  }));
  expect(res!.status).toBe(200);
  const body = (await res!.json()) as { isError?: boolean; content: { text: string }[] };
  expect(body.isError).not.toBe(true);
  return body.content[0]!.text;
}

describe("session_state on the /v1 tool plane", () => {
  it("an interactive turn names its speaker", async () => {
    const text = await call({ origin: "slack" });
    expect(text).toContain(`speaker: <@${WORLD.manager}> (manager)`);
    expect(text).toContain("can approve cards here: no");
    expect(text).toContain("session id: S-state");
  });

  it("reports the channel type the job token carries", async () => {
    expect(await call({ origin: "slack", channelType: "group" })).toContain("channel: C0TEAM (private)");
    expect(await call({ origin: "slack" })).toContain("channel: C0TEAM (unknown)");
  });

  it("a cron turn is unattended", async () => {
    const text = await call({ origin: "cron" });
    expect(text).toContain("speaker: unattended");
    expect(text).not.toContain("can approve cards here");
    expect(text).toContain(`manager: <@${WORLD.manager}>`);
  });

  it("a wake may call it and is unattended", async () => {
    const text = await call({ wake: true, bgRun: "run-1", thread: "channel:C0TEAM", origin: "cron" });
    expect(text).toContain("speaker: unattended");
    expect(text).toContain("approvers here:");
    expect(text).toContain("channel: C0TEAM (unknown)");
  });
});
