/**
 * The pipeline's door. Its own prefix and its own token, deliberately not /v1:
 * /v1 authenticates with SLAUDE_NODE_TOKEN, which every node holds, and a shared
 * prefix or token would leave nodes one misrouted handler away from rewriting
 * identity.
 *
 *   POST /deploy/v1/tenants/:tenant/personas[?dryRun=1][&strict=1][&allowOlder=1]
 *
 * SLAUDE_DEPLOY_TOKEN applies or previews; SLAUDE_DEPLOY_PREVIEW_TOKEN previews
 * only (dryRun=1). A dry run makes no model call. strict=1 refuses (422, listing
 * them) a sync whose references would create a domain record; with dryRun=1 it
 * is the pipeline's check. The report's `records` lists what was or would be created.
 */
import { env } from "../../config/env";
import { timingSafeStringEqual } from "../api/auth";
import { json, readBodyCapped } from "../api/http";
import { resolveDbConfig } from "../../db/client";
import { PERSONA_SYNC_NEEDS_PG } from "../../db/personas";
import { runSync, SyncFailure } from "../../persona/sync/run";
import { publishConfigReload } from "../core/config-reload";
import type { PubSub } from "../../queue/pubsub";

/** The largest sync payload /deploy buffers. The preview token deliberately
 *  sits in workflows that run unreviewed pull-request code, so an unbounded
 *  body is reachable from them; souls are text, and 4 MiB is far above any
 *  realistic persona set. */
export const DEPLOY_MAX_BODY_BYTES = 4 * 1024 * 1024;

export interface DeployApiOptions {
  pubsub: PubSub | null;
  env?: () => Record<string, string | undefined>;
  /** The labels live nodes carry; a persona on a label none carries is a
   *  warning in the report. Absent = no such check (mono). */
  liveLabels?: () => Promise<ReadonlySet<string>>;
}

export function createDeployApi(opts: DeployApiOptions) {
  async function fetch(req: Request): Promise<Response | null> {
    const url = new URL(req.url);
    if (url.pathname !== "/deploy" && !url.pathname.startsWith("/deploy/")) return null;
    // Unconfigured: the endpoint does not exist, for every path and method,
    // before anything else is looked at.
    const deployToken = env.deployToken();
    const previewToken = env.deployPreviewToken();
    if (!deployToken && !previewToken) return json(404, { error: "not found" });

    // The deploy token may apply or preview. The preview token may only preview:
    // presented without dryRun=1 it fails exactly like a wrong token.
    const dryRun = url.searchParams.get("dryRun") === "1";
    const m = (req.headers.get("authorization") ?? "").match(/^Bearer\s+(.+)$/i);
    const presented = m?.[1] ?? "";
    const asDeploy = !!m && !!deployToken && timingSafeStringEqual(presented, deployToken);
    const asPreview = !!m && !!previewToken && timingSafeStringEqual(presented, previewToken);
    if (!asDeploy && !(asPreview && dryRun)) {
      return json(401, { error: "invalid or missing deploy token" });
    }

    const seg = url.pathname.split("/").filter(Boolean); // deploy v1 tenants :t personas
    if (!(seg.length === 5 && seg[1] === "v1" && seg[2] === "tenants" && seg[4] === "personas")) {
      return json(404, { error: "not found" });
    }
    if (req.method !== "POST") return json(405, { error: "method not allowed" });

    let tenant: string;
    try {
      tenant = decodeURIComponent(seg[3]!);
    } catch {
      return json(404, { error: "not found" });
    }
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(tenant)) return json(404, { error: "not found" });
    // The persona tables are Postgres-only (sqlite has no persona sync).
    if (resolveDbConfig().dialect === "sqlite") return json(409, { error: PERSONA_SYNC_NEEDS_PG });
    const text = await readBodyCapped(req, DEPLOY_MAX_BODY_BYTES);
    if (text === null) return json(413, { error: `body exceeds ${DEPLOY_MAX_BODY_BYTES} bytes` });
    let raw: unknown;
    try {
      raw = text.trim() ? JSON.parse(text) : {};
    } catch {
      return json(422, { error: "body must be JSON" });
    }

    try {
      const report = await runSync(tenant, raw, {
        dryRun,
        strict: url.searchParams.get("strict") === "1",
        allowOlder: url.searchParams.get("allowOlder") === "1",
        by: "pipeline",
        env: (opts.env ?? (() => process.env))(),
        ...(opts.liveLabels ? { liveLabels: opts.liveLabels } : {}),
      });
      if (!dryRun) await publishConfigReload(opts.pubsub, tenant);
      return json(200, report);
    } catch (e) {
      if (e instanceof SyncFailure) return json(e.status, { error: e.message });
      // Message only: the payload carries resolved secrets.
      console.error(`[deploy] sync failed tenant=${tenant}:`, (e as Error).message);
      return json(500, { error: "internal" });
    }
  }
  return { fetch };
}
