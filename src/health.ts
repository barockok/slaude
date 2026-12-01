import { db } from "./db/schema";
import { metrics } from "./metrics";
import { getBuildInfo } from "./build-info";

export type HealthDeps = {
  /** Number of currently live SDK sessions. */
  liveSessions: () => number;
  /** Optional node-facing REST /v1 handler (GatewayHandle.fetchV1). Mounted
   *  only when provided — src/server.ts passes it for mono/gateway roles and
   *  omits it for nodes. Returns null for paths it doesn't own. */
  v1?: (req: Request) => Promise<Response | null>;
  /** Optional pipeline /deploy handler (GatewayHandle.fetchDeploy). Mounted for
   *  the gateway role only (never node or mono; see deployHandlerForRole); it 404s every path while neither
   *  SLAUDE_DEPLOY_TOKEN nor SLAUDE_DEPLOY_PREVIEW_TOKEN is set. */
  deploy?: (req: Request) => Promise<Response | null>;
  /** The revision the gateway's persona sync last applied (null: none yet). Reported as `build.revision`; absent off a gateway. */
  syncRevision?: () => Promise<string | null>;
  /** Optional persona-memory migration handler (GatewayHandle.fetchBrainImport).
   *  Mounted for mono and gateway, never node (see brainImportHandlerForRole); it
   *  404s every path while SLAUDE_BRAIN_IMPORT_TOKEN is unset. */
  brainImport?: (req: Request) => Promise<Response | null>;
  /** Optional operator control-panel handler (GatewayHandle.fetchPanel).
   *  Mounted only when provided — src/server.ts passes it for mono/gateway
   *  roles with SLAUDE_PANEL enabled, and omits it otherwise. Returns null for
   *  paths it doesn't own. */
  panel?: (req: Request) => Promise<Response | null>;
  /** Optional end-user portal handler (GatewayHandle.fetchPortal). Mounted for
   *  mono/gateway roles; it returns null for every request while SLAUDE_PORTAL
   *  is off, so mounting it costs nothing when disabled. */
  portal?: (req: Request) => Promise<Response | null>;
};

/**
 * The /deploy handler is mounted for the gateway role only. A node never
 * serves it, and neither does mono: there the agent child is the same OS user
 * and a descendant of the process holding the deploy token, so no environment
 * scrub can keep the token from it. Mono is managed through the panel instead.
 */
export function deployHandlerForRole(
  role: string,
  handler: (req: Request) => Promise<Response | null>,
): ((req: Request) => Promise<Response | null>) | undefined {
  return role === "gateway" ? handler : undefined;
}

/** `build.revision` for a gateway: the stored sync revision of the default tenant. A read failure reports none, never an error. */
export function syncRevisionForRole(role: string, read: () => Promise<{ revision: string } | null>): (() => Promise<string | null>) | undefined {
  if (role !== "gateway") return undefined;
  return async () => {
    try {
      return (await read())?.revision ?? null;
    } catch {
      return null;
    }
  };
}

/**
 * /brain-import writes straight into the brain, so it is never mounted on a
 * node (its token is gateway-only and a node refuses to boot holding it).
 * Unlike /deploy it also serves mono, whose brain is the one being migrated.
 *
 * On mono the agent child runs as the same OS user as the token-holding process,
 * so a token set there is readable by the agent: set SLAUDE_BRAIN_IMPORT_TOKEN
 * only for the duration of an import and unset it afterwards.
 */
export function brainImportHandlerForRole(
  role: string,
  handler: (req: Request) => Promise<Response | null>,
): ((req: Request) => Promise<Response | null>) | undefined {
  return role === "gateway" || role === "mono" ? handler : undefined;
}

/**
 * Route handler for the observability endpoints, shared between the
 * standalone health server (socket mode) and the HTTP Slack transport
 * (http mode serves /healthz, /readyz, /metrics and /slack/* on one port).
 *
 *   GET /healthz  → 200 always, JSON {status:"ok", uptime, sessions}
 *   GET /readyz   → 200 if DB reachable, else 503
 *   GET /metrics  → Prometheus text
 *   /v1/*         → gateway REST for nodes, when `deps.v1` is provided
 *
 * Returns null for any other path so the caller can keep routing.
 */
export function healthRoutes(deps: HealthDeps, startedAt = Date.now()) {
  return async (req: Request, url = new URL(req.url)): Promise<Response | null> => {
    if (url.pathname === "/healthz") {
      return Response.json({
        status: "ok",
        uptime_ms: Date.now() - startedAt,
        sessions_live: deps.liveSessions(),
        build: deps.syncRevision ? { ...getBuildInfo(), revision: await deps.syncRevision() } : getBuildInfo(),
      });
    }
    if (url.pathname === "/metrics") {
      return new Response(metrics.render(), {
        status: 200,
        headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8" },
      });
    }
    if (url.pathname === "/readyz") {
      try {
        await db.query("SELECT 1");
        return Response.json({ status: "ready" });
      } catch (e: any) {
        return Response.json(
          { status: "unready", error: e?.message ?? String(e) },
          { status: 503 },
        );
      }
    }
    if (deps.v1 && (url.pathname === "/v1" || url.pathname.startsWith("/v1/"))) {
      const res = await deps.v1(req);
      if (res) return res;
    }
    if (deps.deploy && (url.pathname === "/deploy" || url.pathname.startsWith("/deploy/"))) {
      const res = await deps.deploy(req);
      if (res) return res;
    }
    if (deps.brainImport && (url.pathname === "/brain-import" || url.pathname.startsWith("/brain-import/"))) {
      const res = await deps.brainImport(req);
      if (res) return res;
    }
    if (deps.panel && (url.pathname === "/panel" || url.pathname.startsWith("/panel/"))) {
      const res = await deps.panel(req);
      if (res) return res;
    }
    if (deps.portal && (url.pathname === "/portal" || url.pathname.startsWith("/portal/"))) {
      const res = await deps.portal(req);
      if (res) return res;
    }
    return null;
  };
}

/**
 * Tiny HTTP server for liveness/readiness checks. Bun's native `serve()`.
 * Port: SLAUDE_HEALTH_PORT (default 8080). Set to 0 to disable.
 */
export function startHealthServer(deps: HealthDeps) {
  const portRaw = process.env.SLAUDE_HEALTH_PORT ?? "8080";
  const port = Number(portRaw);
  if (!Number.isFinite(port) || port <= 0) {
    console.log("[slaude] health server disabled");
    return null;
  }

  const routes = healthRoutes(deps);

  const server = Bun.serve({
    port,
    // /v1/pending long-polls hold a request open for up to 30s; Bun's default
    // idleTimeout (10s) would kill them mid-poll. 0 = no idle timeout.
    idleTimeout: 0,
    async fetch(req) {
      const r = await routes(req);
      return r ?? new Response("not found", { status: 404 });
    },
  });

  console.log(`[slaude] health server on :${server.port}`);
  return server;
}
