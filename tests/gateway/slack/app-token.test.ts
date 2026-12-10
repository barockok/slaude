import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { WebClient } from "@slack/web-api";
import { AppTokenSource, type AppTokenOptions } from "../../../src/gateway/slack/app-token";

// Obvious fakes, shaped like the real prefixes without matching a live token.
const ENV_ACCESS = "xoxe.xapp-1-TEST-env-access";
const ENV_REFRESH = "xoxe-1-TEST-env-refresh";
const seedOf = (refresh: string) => createHash("sha256").update(refresh).digest("hex");

const dirs: string[] = [];
const servers: Array<{ stop: (force?: boolean) => unknown }> = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  while (servers.length) servers.pop()!.stop(true);
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "slaude-app-token-"));
  dirs.push(d);
  return d;
}

type Call = { url: string; body: URLSearchParams };

/** A fake oauth.v2.access: each call redeems `n` and answers pair n+1. */
function fakeSlack(opts: { expiresIn?: number; fail?: () => Record<string, unknown> | "throw" | null } = {}) {
  const calls: Call[] = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: new URLSearchParams(String(init?.body)) });
    const failure = opts.fail?.();
    if (failure === "throw") throw new TypeError("network down");
    if (failure) return Response.json(failure);
    const n = calls.length;
    return Response.json({
      ok: true,
      access_token: `xoxe.xapp-1-TEST-access-${n}`,
      refresh_token: `xoxe-1-TEST-refresh-${n}`,
      token_type: "app_level",
      expires_in: opts.expiresIn ?? 43_200,
      scope: "connections:write",
      app_id: "A0TEST",
    });
  }) as unknown as typeof fetch;
  return { fetch: f, calls };
}

/** Timers captured, never run by the clock. */
function fakeTimers() {
  const pending: Array<{ fn: () => void; ms: number }> = [];
  return {
    pending,
    setTimer: (fn: () => void, ms: number) => {
      const t = { fn, ms };
      pending.push(t);
      return t;
    },
    clearTimer: (h: unknown) => {
      const i = pending.indexOf(h as { fn: () => void; ms: number });
      if (i >= 0) pending.splice(i, 1);
    },
  };
}

const quiet = { log: () => {}, warn: () => {}, error: () => {} };

function source(over: Partial<AppTokenOptions> & { statePath: string }) {
  return new AppTokenSource({
    accessToken: ENV_ACCESS,
    refreshToken: ENV_REFRESH,
    clientId: "111.222",
    clientSecret: "csecret",
    log: quiet,
    ...over,
  });
}

describe("static token (no SLACK_APP_REFRESH_TOKEN)", () => {
  test("is inert: no request, no file, no timer, no client credentials needed", async () => {
    const dir = tmp();
    const slack = fakeSlack();
    const timers = fakeTimers();
    const s = new AppTokenSource({ accessToken: "xapp-1-TEST-static", statePath: join(dir, "t.json"), fetch: slack.fetch, ...timers });
    expect(s.rotating).toBe(false);
    await s.start();
    await s.ensureFresh();
    expect(s.current()).toBe("xapp-1-TEST-static");
    expect(s.expiresAt()).toBe(0);
    expect(slack.calls).toHaveLength(0);
    expect(timers.pending).toHaveLength(0);
    expect(existsSync(join(dir, "t.json"))).toBe(false);
  });
});

describe("rotating token", () => {
  test("refuses to construct without the app's client id and secret", () => {
    const dir = tmp();
    expect(() => source({ statePath: join(dir, "t.json"), clientId: "", clientSecret: "x" })).toThrow(/SLACK_CLIENT_ID and SLACK_CLIENT_SECRET/);
    expect(() => source({ statePath: join(dir, "t.json"), clientSecret: " " })).toThrow(/SLACK_CLIENT_ID and SLACK_CLIENT_SECRET/);
  });

  test("first boot redeems the environment's refresh token, stores the new pair 0600 and schedules the next refresh", async () => {
    const dir = tmp();
    const path = join(dir, "state", "t.json");
    const slack = fakeSlack();
    const timers = fakeTimers();
    const now = 1_000_000_000_000;
    const results: Array<[string, number | undefined]> = [];
    const s = source({ statePath: path, fetch: slack.fetch, now: () => now, apiUrl: "https://slack.test/api/", onRefresh: (r, e) => results.push([r, e]), ...timers });

    await s.start();

    expect(slack.calls).toHaveLength(1);
    expect(slack.calls[0]!.url).toBe("https://slack.test/api/oauth.v2.access");
    expect(Object.fromEntries(slack.calls[0]!.body)).toEqual({
      client_id: "111.222",
      client_secret: "csecret",
      grant_type: "refresh_token",
      refresh_token: ENV_REFRESH,
    });
    expect(s.current()).toBe("xoxe.xapp-1-TEST-access-1");
    expect(s.expiresAt()).toBe(now + 43_200_000);
    expect(results).toEqual([["ok", now + 43_200_000]]);

    const stored = JSON.parse(readFileSync(path, "utf8"));
    expect(stored).toEqual({
      v: 1,
      seed: seedOf(ENV_REFRESH),
      accessToken: "xoxe.xapp-1-TEST-access-1",
      refreshToken: "xoxe-1-TEST-refresh-1",
      expiresAt: now + 43_200_000,
      refreshAt: now + 43_200_000 - 3_600_000,
    });
    expect(statSync(path).mode & 0o777).toBe(0o600);

    // One timer, one hour before expiry.
    expect(timers.pending.map((t) => t.ms)).toEqual([43_200_000 - 3_600_000]);
    s.stop();
    expect(timers.pending).toHaveLength(0);
  });

  test("a restart adopts the stored pair and does not spend a refresh token", async () => {
    const dir = tmp();
    const path = join(dir, "t.json");
    let now = 1_000_000_000_000;
    const first = fakeSlack();
    const a = source({ statePath: path, fetch: first.fetch, now: () => now, ...fakeTimers() });
    await a.start();
    a.stop();

    now += 60 * 60_000; // one hour later, well before refreshAt
    const second = fakeSlack();
    const timers = fakeTimers();
    const b = source({ statePath: path, fetch: second.fetch, now: () => now, ...timers });
    await b.start();

    expect(second.calls).toHaveLength(0);
    expect(b.current()).toBe("xoxe.xapp-1-TEST-access-1");
    expect(timers.pending.map((t) => t.ms)).toEqual([43_200_000 - 3_600_000 - 60 * 60_000]);
  });

  test("a restart after the token came due refreshes with the STORED refresh token, not the spent one in the environment", async () => {
    const dir = tmp();
    const path = join(dir, "t.json");
    let now = 1_000_000_000_000;
    const first = fakeSlack();
    const a = source({ statePath: path, fetch: first.fetch, now: () => now, ...fakeTimers() });
    await a.start();
    a.stop();

    now += 13 * 60 * 60_000; // past expiry
    const second = fakeSlack();
    const b = source({ statePath: path, fetch: second.fetch, now: () => now, ...fakeTimers() });
    await b.start();

    expect(second.calls).toHaveLength(1);
    expect(second.calls[0]!.body.get("refresh_token")).toBe("xoxe-1-TEST-refresh-1");
    expect(JSON.parse(readFileSync(path, "utf8")).refreshToken).toBe("xoxe-1-TEST-refresh-1"); // the second fake numbers from 1 again
    expect(b.expiresAt()).toBe(now + 43_200_000);
  });

  test("a new refresh token in the environment wins over an older state file", async () => {
    const dir = tmp();
    const path = join(dir, "t.json");
    const now = 1_000_000_000_000;
    const a = source({ statePath: path, fetch: fakeSlack().fetch, now: () => now, ...fakeTimers() });
    await a.start();
    a.stop();

    const slack = fakeSlack();
    const b = source({ statePath: path, refreshToken: "xoxe-1-TEST-operator-new", fetch: slack.fetch, now: () => now, ...fakeTimers() });
    await b.start();

    expect(slack.calls).toHaveLength(1);
    expect(slack.calls[0]!.body.get("refresh_token")).toBe("xoxe-1-TEST-operator-new");
    expect(JSON.parse(readFileSync(path, "utf8")).seed).toBe(seedOf("xoxe-1-TEST-operator-new"));
  });

  test("a corrupt state file is treated as absent", async () => {
    const dir = tmp();
    const path = join(dir, "t.json");
    writeFileSync(path, "{not json");
    const slack = fakeSlack();
    const s = source({ statePath: path, fetch: slack.fetch, ...fakeTimers() });
    await s.start();
    expect(slack.calls[0]!.body.get("refresh_token")).toBe(ENV_REFRESH);
    expect(JSON.parse(readFileSync(path, "utf8")).v).toBe(1);
  });

  test("refuses to start, before redeeming anything, when the state file cannot be written", async () => {
    const dir = tmp();
    const blocker = join(dir, "not-a-dir");
    writeFileSync(blocker, "x");
    const slack = fakeSlack();
    const s = source({ statePath: join(blocker, "t.json"), fetch: slack.fetch, ...fakeTimers() });
    await expect(s.start()).rejects.toThrow(/SLAUDE_SLACK_APP_TOKEN_STATE/);
    expect(slack.calls).toHaveLength(0);
  });

  test("a refused refresh at boot keeps the environment token and retries on a short timer", async () => {
    const dir = tmp();
    const path = join(dir, "t.json");
    const slack = fakeSlack({ fail: () => ({ ok: false, error: "invalid_refresh_token" }) });
    const timers = fakeTimers();
    const results: string[] = [];
    const errors: string[] = [];
    const s = source({
      statePath: path,
      fetch: slack.fetch,
      onRefresh: (r) => results.push(r),
      log: { ...quiet, error: (m: string) => errors.push(m) },
      ...timers,
    });

    await s.start(); // must not throw

    expect(s.current()).toBe(ENV_ACCESS);
    expect(existsSync(path)).toBe(false);
    expect(results).toEqual(["error"]);
    expect(timers.pending.map((t) => t.ms)).toEqual([30_000]);
    expect(errors.join("\n")).toContain("invalid_refresh_token");
    // Nothing secret reaches the log.
    expect(errors.join("\n")).not.toContain("TEST-env");
    expect(errors.join("\n")).not.toContain("csecret");
  });

  test("an error code that is not a plain Slack code is not echoed", async () => {
    const dir = tmp();
    const errors: string[] = [];
    const slack = fakeSlack({ fail: () => ({ ok: false, error: `bad ${ENV_REFRESH} <script>` }) });
    const s = source({ statePath: join(dir, "t.json"), fetch: slack.fetch, log: { ...quiet, error: (m: string) => errors.push(m) }, ...fakeTimers() });
    await s.start();
    expect(errors.join("\n")).toContain("Slack answered unknown");
    expect(errors.join("\n")).not.toContain("script");
  });

  test("a refresh token that yields a bot token is refused", async () => {
    const dir = tmp();
    const path = join(dir, "t.json");
    const slack = fakeSlack({ fail: () => ({ ok: true, access_token: "xoxe.xoxb-1-TEST", refresh_token: "xoxe-1-TEST-b", token_type: "bot", expires_in: 43_200 }) });
    const errors: string[] = [];
    const s = source({ statePath: path, fetch: slack.fetch, log: { ...quiet, error: (m: string) => errors.push(m) }, ...fakeTimers() });
    await s.start();
    expect(s.current()).toBe(ENV_ACCESS);
    expect(existsSync(path)).toBe(false);
    expect(errors.join("\n")).toContain("not_an_app_level_token");
  });

  test("the timer refreshes, reschedules, and backs off while Slack is unreachable", async () => {
    const dir = tmp();
    let now = 1_000_000_000_000;
    let down = false;
    const slack = fakeSlack({ expiresIn: 1200, fail: () => (down ? "throw" : null) });
    const timers = fakeTimers();
    const s = source({ statePath: join(dir, "t.json"), fetch: slack.fetch, now: () => now, ...timers });
    await s.start();
    // Lifetime 20 min: lead is a quarter of it (5 min), so refresh at 15 min.
    expect(timers.pending.map((t) => t.ms)).toEqual([900_000]);

    const fire = async () => {
      const t = timers.pending.shift()!;
      now += t.ms;
      t.fn();
      await new Promise((r) => setTimeout(r, 5));
    };

    await fire();
    expect(s.current()).toBe("xoxe.xapp-1-TEST-access-2");
    expect(timers.pending.map((t) => t.ms)).toEqual([900_000]);

    down = true;
    await fire();
    expect(s.current()).toBe("xoxe.xapp-1-TEST-access-2"); // kept
    expect(timers.pending.map((t) => t.ms)).toEqual([30_000]);
    await fire();
    expect(timers.pending.map((t) => t.ms)).toEqual([60_000]);

    down = false;
    await fire();
    expect(s.current()).toBe("xoxe.xapp-1-TEST-access-5");
    expect(timers.pending.map((t) => t.ms)).toEqual([900_000]);
  });

  test("concurrent callers share one refresh: a single-use token is redeemed once", async () => {
    const dir = tmp();
    let now = 1_000_000_000_000;
    const slack = fakeSlack();
    const s = source({ statePath: join(dir, "t.json"), fetch: slack.fetch, now: () => now, ...fakeTimers() });
    await s.start();
    now += 12 * 60 * 60_000;
    await Promise.all([s.ensureFresh(), s.ensureFresh(), s.ensureFresh()]);
    expect(slack.calls).toHaveLength(2);
  });

  test("a refresh that cannot be stored still takes effect in memory and says so", async () => {
    const dir = tmp();
    const stateDir = join(dir, "state");
    const path = join(stateDir, "t.json");
    let now = 1_000_000_000_000;
    const errors: string[] = [];
    const s = source({ statePath: path, fetch: fakeSlack().fetch, now: () => now, log: { ...quiet, error: (m: string) => errors.push(m) }, ...fakeTimers() });
    await s.start();
    chmodSync(stateDir, 0o500); // the volume goes read-only
    try {
      now += 12 * 60 * 60_000;
      await s.ensureFresh();
      expect(s.current()).toBe("xoxe.xapp-1-TEST-access-2");
      expect(errors.join("\n")).toContain("could not be written");
    } finally {
      chmodSync(stateDir, 0o700);
    }
  });
});

describe("interceptor with the real WebClient", () => {
  test("apps.connections.open carries the current token, and a due token is refreshed first", async () => {
    const dir = tmp();
    const seen: string[] = [];
    let n = 0;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path.endsWith("/oauth.v2.access")) {
          n += 1;
          return Response.json({ ok: true, access_token: `xoxe.xapp-1-TEST-live-${n}`, refresh_token: `xoxe-1-TEST-live-${n}`, token_type: "app_level", expires_in: 43_200 });
        }
        seen.push(req.headers.get("authorization") ?? "");
        return Response.json({ ok: true, url: "wss://slack.test/link" });
      },
    });
    servers.push(server);
    const apiUrl = `http://127.0.0.1:${server.port}/api/`;
    let now = 1_000_000_000_000;
    const s = source({ statePath: join(dir, "t.json"), apiUrl, now: () => now, ...fakeTimers() });
    await s.start();

    // Built the way @slack/socket-mode builds its client: the constructor-time
    // token baked into a static header, plus the options Bolt passes through.
    const client = new WebClient("", {
      slackApiUrl: apiUrl,
      headers: { Authorization: `Bearer ${ENV_ACCESS}` },
      requestInterceptor: s.interceptor as any,
      retryConfig: { retries: 0 },
    });

    await client.apps.connections.open({});
    now += 12 * 60 * 60_000; // due: the next call refreshes before it is sent
    await client.apps.connections.open({});

    expect(seen).toEqual(["Bearer xoxe.xapp-1-TEST-live-1", "Bearer xoxe.xapp-1-TEST-live-2"]);
  });
});
