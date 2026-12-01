import { describe, expect, test, afterEach, beforeEach } from "bun:test";
import { startHealthServer, healthRoutes, deployHandlerForRole, brainImportHandlerForRole, syncRevisionForRole } from "../src/health";

let server: ReturnType<typeof startHealthServer> = null;

afterEach(() => {
  server?.stop();
  server = null;
});

describe("startHealthServer", () => {
  test("port=0 disables", () => {
    process.env.SLAUDE_HEALTH_PORT = "0";
    const s = startHealthServer({ liveSessions: () => 0 });
    expect(s).toBeNull();
  });

  test("invalid port disables", () => {
    process.env.SLAUDE_HEALTH_PORT = "abc";
    const s = startHealthServer({ liveSessions: () => 0 });
    expect(s).toBeNull();
  });

  test("/readyz returns 503 when db query throws", async () => {
    const port = 19000 + Math.floor(Math.random() * 500);
    process.env.SLAUDE_HEALTH_PORT = String(port);
    server = startHealthServer({ liveSessions: () => 0 });
    // Monkey-patch db.query to throw on next /readyz call
    const dbMod = await import("../src/db/schema");
    const orig = dbMod.db.query;
    (dbMod.db as any).query = async () => {
      throw new Error("db down");
    };
    try {
      const r = await fetch(`http://127.0.0.1:${port}/readyz`);
      expect(r.status).toBe(503);
      const body = (await r.json()) as any;
      expect(body.error).toContain("db down");
    } finally {
      (dbMod.db as any).query = orig;
    }
  });

  test("/healthz, /readyz, 404 path", async () => {
    process.env.SLAUDE_HEALTH_PORT = "0"; // disabled — but we need a real port
    delete process.env.SLAUDE_HEALTH_PORT;
    process.env.SLAUDE_HEALTH_PORT = String(0); // bun picks free port? no — need a real number
    // pick random high port
    const port = 18000 + Math.floor(Math.random() * 1000);
    process.env.SLAUDE_HEALTH_PORT = String(port);

    server = startHealthServer({ liveSessions: () => 7 });
    expect(server).not.toBeNull();

    const h = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json() as Promise<any>);
    expect(h.status).toBe("ok");
    expect(h.sessions_live).toBe(7);
    expect(typeof h.uptime_ms).toBe("number");

    const r = await fetch(`http://127.0.0.1:${port}/readyz`);
    expect(r.status).toBe(200);
    const body = (await r.json()) as any;
    expect(body.status).toBe("ready");

    const nf = await fetch(`http://127.0.0.1:${port}/whatever`);
    expect(nf.status).toBe(404);

    const mr = await fetch(`http://127.0.0.1:${port}/metrics`);
    expect(mr.status).toBe(200);
    expect(mr.headers.get("content-type")).toContain("text/plain");
    const metricsBody = await mr.text();
    expect(typeof metricsBody).toBe("string");
  });
});

describe("/deploy mount by role", () => {
  const served = async () => new Response("deployed", { status: 200 });
  const hit = async (role: string) => {
    const routes = healthRoutes({ liveSessions: () => 0, deploy: deployHandlerForRole(role, served) });
    return routes(new Request("http://x/deploy/personas", { method: "POST" }));
  };

  test("gateway serves /deploy", async () => {
    expect((await hit("gateway"))?.status).toBe(200);
  });

  test("mono and node fall through (404 at the transport)", async () => {
    expect(await hit("mono")).toBeNull();
    expect(await hit("node")).toBeNull();
  });
});

describe("/brain-import mount by role", () => {
  const served = async () => new Response("imported", { status: 200 });
  const hit = async (role: string) => {
    const routes = healthRoutes({ liveSessions: () => 0, brainImport: brainImportHandlerForRole(role, served) });
    return routes(new Request("http://x/brain-import/v1/personas/ana", { method: "POST" }));
  };

  test("mono and gateway serve it", async () => {
    expect((await hit("mono"))?.status).toBe(200);
    expect((await hit("gateway"))?.status).toBe(200);
  });

  test("a node never mounts it", async () => {
    expect(await hit("node")).toBeNull();
  });
  test("any other or future role fails closed", async () => {
    for (const role of ["worker", "", "Gateway", "future-role"]) expect(await hit(role)).toBeNull();
  });
});

describe("/healthz build info", () => {
  test("keeps the old keys and adds build", async () => {
    const { __resetBuildInfoForTests } = await import("../src/build-info");
    __resetBuildInfoForTests();
    const routes = healthRoutes({ liveSessions: () => 3 });
    const res = await routes(new Request("http://x/healthz"));
    const body = (await res!.json()) as any;
    expect(body.status).toBe("ok");
    expect(body.sessions_live).toBe(3);
    expect(typeof body.uptime_ms).toBe("number");
    expect(body.build.version).toBeString();
    expect(Object.keys(body.build).sort()).toEqual(
      ["bundle", "bundle_verified", "commit", "image", "lock", "revision", "source", "stage", "version"],
    );
  });
  test("a gateway reports the stored sync revision as build.revision; a failed read reports none; other roles have no reader", async () => {
    const { __resetBuildInfoForTests } = await import("../src/build-info");
    __resetBuildInfoForTests();
    const rev = async (read: () => Promise<{ revision: string } | null>) => {
      const routes = healthRoutes({ liveSessions: () => 0, syncRevision: syncRevisionForRole("gateway", read) });
      return ((await (await routes(new Request("http://x/healthz")))!.json()) as any).build.revision;
    };
    expect(await rev(async () => ({ revision: "abc123" }))).toBe("abc123");
    expect(await rev(async () => null)).toBeNull();
    expect(await rev(async () => { throw new Error("no table"); })).toBeNull();
    for (const role of ["mono", "node"]) expect(syncRevisionForRole(role, async () => null)).toBeUndefined();
  });
});
