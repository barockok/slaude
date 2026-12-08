import { describe, expect, mock, test } from "bun:test";

// createSlackTransport() constructs a bolt App. Building a *real* App leaks a
// background Slack auth call (invalid_auth) that surfaces as an unhandled
// rejection between tests under full-suite timing. Mock @slack/bolt with a fake
// App so the factory + its delegations are exercised entirely offline.
//
// The mock spreads the real module (preserving LogLevel etc.) and only swaps
// App for the fake. mock.module can leak across files, but the only other bolt
// consumers (adapter.ts, transport.ts) are never constructed-with-network by
// any other test, so a leaked inert FakeApp is harmless.

const calls = {
  actions: [] as unknown[],
  events: [] as unknown[],
  uses: 0,
  started: 0,
  stopped: 0,
  ctorOpts: null as any,
};

class FakeApp {
  client = { chat: { postMessage: async () => ({ ok: true }) } };
  constructor(opts: any) {
    calls.ctorOpts = opts;
  }
  action(id: unknown, _h: unknown) {
    calls.actions.push(id);
  }
  event(name: unknown, _h: unknown) {
    calls.events.push(name);
  }
  use(_mw: unknown) {
    calls.uses += 1;
  }
  start() {
    calls.started += 1;
    return Promise.resolve();
  }
  stop() {
    calls.stopped += 1;
    return Promise.resolve();
  }
}

const realBolt = await import("@slack/bolt");
mock.module("@slack/bolt", () => ({ ...realBolt, App: FakeApp }));

// Query string forces transport.ts to re-evaluate so its `import { App }` binds
// the mock even when an earlier file already imported the real module.
// @ts-expect-error — the ?query suffix is a runtime cache-buster bun resolves; TS can't type it.
const { createSlackTransport } = await import("../../../src/gateway/slack/transport.ts?bolt-mock");

describe("createSlackTransport", () => {
  test("builds a Transport over bolt offline and wires every delegation", async () => {
    process.env.SLACK_BOT_TOKEN = "xoxb-test-token";
    process.env.SLACK_APP_TOKEN = "xapp-1-A111-1-deadbeef";
    delete process.env.SLACK_APP_REFRESH_TOKEN;

    const t = createSlackTransport();

    // A static app token: Bolt is built with no request interceptor.
    expect(calls.ctorOpts.installerOptions).toBeUndefined();

    // App constructed in Socket Mode from the env tokens.
    expect(calls.ctorOpts.socketMode).toBe(true);
    expect(calls.ctorOpts.token).toBe("xoxb-test-token");
    expect(calls.ctorOpts.appToken).toBe("xapp-1-A111-1-deadbeef");

    // client is the bolt App's WebClient, exposed as WebClientLike.
    expect(typeof (t.client as any).chat?.postMessage).toBe("function");

    // registration wrappers delegate to the App (string + regex action ids).
    t.action("approve_btn", async () => {});
    t.action(/dyn_.*/ as any, async () => {});
    t.event("message", async () => {});
    t.use(async () => {});
    expect(calls.actions.length).toBe(2);
    expect(calls.events).toEqual(["message"]);
    expect(calls.uses).toBe(1);

    // start/stop resolve to undefined via the App (no socket opened here).
    await expect(t.start()).resolves.toBeUndefined();
    await expect(t.stop()).resolves.toBeUndefined();
    expect(calls.started).toBe(1);
    expect(calls.stopped).toBe(1);
  });

  test("a rotating app token: refreshed before the socket starts and handed to Bolt through an interceptor", async () => {
    const { existsSync, rmSync } = await import("node:fs");
    const { paths } = await import("../../../src/config/home");
    const server = Bun.serve({
      port: 0,
      fetch: () => Response.json({ ok: true, access_token: "xoxe.xapp-1-TEST-refreshed", refresh_token: "xoxe-1-TEST-next", token_type: "app_level", expires_in: 43_200 }),
    });
    const saved = { ...process.env };
    process.env.SLACK_BOT_TOKEN = "xoxb-test-token";
    process.env.SLACK_APP_TOKEN = "xoxe.xapp-1-TEST-from-env";
    process.env.SLACK_APP_REFRESH_TOKEN = "xoxe-1-TEST-from-env";
    process.env.SLACK_CLIENT_ID = "111.222";
    process.env.SLACK_CLIENT_SECRET = "csecret";
    process.env.SLAUDE_SLACK_API_URL = `http://127.0.0.1:${server.port}/api`;
    rmSync(paths.slackAppToken, { force: true });
    const startedBefore = calls.started;
    try {
      const t = createSlackTransport();
      expect(calls.ctorOpts.appToken).toBe("xoxe.xapp-1-TEST-from-env");
      const interceptor = calls.ctorOpts.installerOptions.clientOptions.requestInterceptor;
      expect(typeof interceptor).toBe("function");

      await t.start();
      expect(calls.started).toBe(startedBefore + 1);
      expect(existsSync(paths.slackAppToken)).toBe(true);
      const config = await interceptor({ headers: {} });
      expect(config.headers.Authorization).toBe("Bearer xoxe.xapp-1-TEST-refreshed");
      await t.stop();
    } finally {
      rmSync(paths.slackAppToken, { force: true });
      for (const k of ["SLACK_APP_REFRESH_TOKEN", "SLACK_CLIENT_ID", "SLACK_CLIENT_SECRET", "SLAUDE_SLACK_API_URL"]) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      server.stop(true);
    }
  });
});
