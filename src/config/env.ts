import { existsSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { paths } from "./home";
import { flag } from "./security-switches";

/** Never taken from a .env file. `$SLAUDE_HOME/.env` sits on the volume agent
 *  turns write, and this variable names the location trusted to say which plugin
 *  servers get offered with no approval: only the real process environment may
 *  set it. */
const DOTENV_REFUSED = new Set(["SLAUDE_PLUGIN_ROOT"]);

// Load a .env file if present (does not override existing process.env)
/**
 * The SLAUDE_BOX_UNBOXED value rule (`allow`, the default, or `refuse`),
 * shared by `env.box.unboxedFallback()` and the sync. It says what happens to
 * an agent that names a box and cannot be boxed (its provider credential is of
 * a form no box can use): `allow` runs it unboxed, `refuse` does not run it.
 * An unknown value is an error, never read as `allow`.
 */
export function boxUnboxedFallbackValue(raw: string | undefined): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "" || v === "allow") return true;
  if (v === "refuse") return false;
  throw new Error("SLAUDE_BOX_UNBOXED must be allow or refuse");
}

/** A whole number of at least 0 from the environment; anything else is the default. */
function nonNegativeInt(name: string, dflt: number): number {
  const raw = (process.env[name] ?? "").trim();
  if (!raw) return dflt;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : dflt;
}

/** The SLAUDE_BOX switch's value rule (`on` or `off`, default off), shared by `env.box.enabled()` and the sync. */
export function boxFlagValue(raw: string | undefined): boolean {
  const v = (raw ?? "off").trim().toLowerCase();
  return v === "on" || v === "1" || v === "true" || v === "yes";
}

/** The SLAUDE_REMOTE switch's value rule, shared by `env.remote.enabled()` and the sync (which reads the deployment's variables from a record). */
export function remoteFlagValue(raw: string | undefined): boolean {
  const v = (raw ?? "0").toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

export function loadDotenv(path: string) {
  if (!existsSync(path)) return;
  const raw = readFileSync(path, "utf8");
  for (const line of raw.split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (!m || !m[1]) continue;
    const key: string = m[1];
    if (DOTENV_REFUSED.has(key)) continue;
    let val: string = m[2] ?? "";
    if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
    if (val.startsWith("'") && val.endsWith("'")) val = val.slice(1, -1);
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

/**
 * Whether this process reads $SLAUDE_HOME/.env. A node does not: agent turns can
 * write that volume, so a file there could set SLAUDE_GATEWAY_URL,
 * NODE_TLS_REJECT_UNAUTHORIZED and the like on the next start. A node's settings
 * come from its real environment. The entry mark (src/node/first-import.ts) makes
 * this hold even when SLAUDE_ROLE is not set in the real environment.
 */
export function readsHomeDotenv(
  realEnv: Record<string, string | undefined> = process.env,
  nodeEntry: boolean = !!(globalThis as Record<symbol, unknown>)[Symbol.for("slaude.nodeEntry")],
): boolean {
  return !nodeEntry && realEnv.SLAUDE_ROLE?.trim().toLowerCase() !== "node";
}

if (readsHomeDotenv()) loadDotenv(paths.env);
else if (existsSync(paths.env)) console.warn("[node] ignoring $SLAUDE_HOME/.env: a node takes its settings from its real environment only");

function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing env ${name}`);
  return v;
}

let poolWarned = false;

/** A whole number from 1 to `max`; anything else is the default. */
function posInt(raw: string, fallback: number, max: number): number {
  const n = Number(raw.trim());
  return raw.trim() !== "" && Number.isInteger(n) && n >= 1 ? Math.min(n, max) : fallback;
}

function opt(name: string, fallback = ""): string {
  return process.env[name] ?? fallback;
}

/** A positive integer variable; unset or empty means the default. */
function positiveInt(name: string, fallback: number): number {
  const raw = (process.env[name] ?? "").trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`${name} must be a positive integer (got '${raw}')`);
  return n;
}

/** A positive integer variable that falls back to the default (unset, empty or invalid) rather than throwing. */
function numberAtLeastZero(name: string, fallback: number): number {
  const raw = opt(name, "").trim();
  const n = raw === "" ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** A non-negative integer variable; unset, empty or invalid falls back. */
function intAtLeastZero(name: string, fallback: number): number {
  const raw = (process.env[name] ?? "").trim();
  const n = raw === "" ? NaN : Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : fallback;
}

const warnedThreadsMode = new Set<string>();

function intAtLeastOne(name: string, fallback: number): number {
  const raw = (process.env[name] ?? "").trim();
  const n = raw === "" ? NaN : Number(raw);
  return Number.isSafeInteger(n) && n >= 1 ? n : fallback;
}

/** Parse a duration: a bare number of seconds, or a number with an `s`, `m`,
 *  `h` or `d` suffix. Returns null for anything else or a non-positive value. */
export function parseDurationSec(raw: string): number | null {
  const m = raw.trim().match(/^(\d+)([smhd]?)$/);
  if (!m) return null;
  const n = Number(m[1]) * ({ "": 1, s: 1, m: 60, h: 3600, d: 86400 } as const)[m[2] as "" | "s" | "m" | "h" | "d"];
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** Boot check for the job-token caps: each set value must parse. Messages name
 *  the variable. A bad value would otherwise surface as a 500 on every token
 *  refresh and reissue. */
export function jobAgeEnvViolations(e: Record<string, string | undefined>): string[] {
  const out: string[] = [];
  for (const name of ["SLAUDE_JOB_TOKEN_MAX_AGE", "SLAUDE_JOB_MAX_AGE"]) {
    const raw = (e[name] ?? "").trim();
    if (raw && parseDurationSec(raw) === null) {
      out.push(`${name} must be a positive number of seconds or a duration like 6h (got '${raw}')`);
    }
  }
  return out;
}

/** Boot check for the MCP bridge's variables (gateway and mono roles): each set
 *  value must parse, so a typo stops the boot naming the variable instead of
 *  failing every bridged call. */
export function mcpBridgeEnvViolations(e: Record<string, string | undefined>): string[] {
  const out: string[] = [];
  for (const name of [
    "SLAUDE_MCP_BRIDGE_TIMEOUT_MS",
    "SLAUDE_MCP_BRIDGE_OWNER_CONCURRENCY",
    "SLAUDE_MCP_BRIDGE_SESSION_CONCURRENCY",
    "SLAUDE_MCP_BRIDGE_IDLE_MS",
    "SLAUDE_MCP_BRIDGE_MAX_REQUEST_BYTES",
    "SLAUDE_MCP_BRIDGE_MAX_RESULT_BYTES",
    "SLAUDE_MCP_BRIDGE_MAX_LIST_BYTES",
    "SLAUDE_MCP_BRIDGE_MAX_TOOLS",
  ]) {
    const raw = (e[name] ?? "").trim();
    if (raw && !(Number.isSafeInteger(Number(raw)) && Number(raw) >= 1)) out.push(`${name} must be a positive integer (got '${raw}')`);
  }
  const flag = (e.SLAUDE_MCP_BRIDGE_ALLOW_FILE_CONFIG ?? "").trim();
  if (flag !== "" && flag !== "0" && flag !== "1") out.push(`SLAUDE_MCP_BRIDGE_ALLOW_FILE_CONFIG must be 0 or 1 (got '${flag}')`);
  for (const n of (e.SLAUDE_MCP_BRIDGE_ENV_ALLOW ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    if (!/^[A-Z0-9_]+$/.test(n)) out.push(`SLAUDE_MCP_BRIDGE_ENV_ALLOW entries must be variable names (A-Z, 0-9, _): '${n}'`);
  }
  return out;
}

function durationEnvSec(name: string, dflt: number): number {
  const raw = opt(name).trim();
  if (!raw) return dflt;
  const n = parseDurationSec(raw);
  if (n === null) throw new Error(`${name} must be seconds or a duration like 6h (got '${raw}')`);
  return n;
}

/** Split a comma-separated env list into trimmed, non-empty entries. */
function csv(raw: string): string[] {
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

/** A pipeline token equal to the node token is treated as unset: every node
 *  holds the node token, so the pipeline credential would be on every node.
 *  Warns once per variable; the message names the variable, never a value. */
const warnedSameAsNode = new Set<string>();
function sameAsNodeToken(token: string, name: string): boolean {
  // SLAUDE_NODE_TOKEN is what a node presents; SLAUDE_NODE_LEGACY_TOKEN is the
  // gateway's copy of the shared token every legacy node presents as its own.
  for (const nodeVar of ["SLAUDE_NODE_TOKEN", "SLAUDE_NODE_LEGACY_TOKEN"]) {
    const node = (opt(nodeVar) ?? "").trim();
    if (!node || token !== node) continue;
    if (!warnedSameAsNode.has(name)) {
      warnedSameAsNode.add(name);
      console.warn(`[deploy] ${name} equals ${nodeVar}, which every node holds; treating ${name} as unset`);
    }
    return true;
  }
  return false;
}
/** Test helper: let the same-as-node-token warning fire again. */
export function __resetDeployTokenWarnings() { warnedSameAsNode.clear(); }

/** The persona name rule, the same as `PERSONA_NAME_RE` in persona/sync/payload.ts (a test holds them equal; that module cannot be imported here). */
const DEFAULT_PERSONA_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const env = {
  voice: {
    enabled: (): boolean => {
      const raw = opt("SLAUDE_VOICE_ENABLED", "0").toLowerCase();
      return raw === "1" || raw === "true" || raw === "yes";
    },
    model: (): string => opt("SLAUDE_VOICE_MODEL", "openai/gpt-realtime"),
    voiceName: (): string | undefined => opt("SLAUDE_VOICE_NAME", "") || undefined,
    apiKey: (): string | undefined => opt("SLAUDE_VOICE_API_KEY", "") || undefined,
    /** The audio-origin allowlist, raw (src/voice/audio-acl.ts); undefined
     *  when unset. Unset or empty means deny: voice stays off. Set but empty
     *  is a deliberate deny that the deprecated alias does not override. */
    audioAllowedOrigins: (): string | undefined => process.env.SLAUDE_VOICE_AUDIO_ALLOWED_ORIGINS?.trim(),
    audioAllowedHeaders: (): string => opt("SLAUDE_VOICE_AUDIO_ALLOWED_HEADERS", "X-Browser-Session"),
    audioRequiredHeaders: (): string => opt("SLAUDE_VOICE_AUDIO_REQUIRED_HEADERS", "X-Browser-Session"),
    /** Deprecated alias: its origin seeds the allowlist when that is unset. */
    deprecatedWorkbenchUrl: (): string | undefined => opt("SLAUDE_VOICE_WORKBENCH_URL", "").trim() || undefined,
    maxMinutes: (): number => positiveInt("SLAUDE_VOICE_MAX_MINUTES", 120),
    staleSeq: (): number => positiveInt("SLAUDE_VOICE_STALE_SEQ", 6),
    /** Tenant ids allowed to receive voice config in their runtime bundle. "*"
     *  means all tenants. Unset or empty means no tenants. */
    tenants: (): string[] | "*" => {
      const raw = opt("SLAUDE_VOICE_TENANTS", "").trim();
      if (raw === "*") return "*";
      return csv(raw);
    },
  },
  slack: {
    /**
     * Slack ingress mode (spec §5 / milestone M3):
     *   socket (default) — Bolt Socket Mode, single app from SLACK_BOT_TOKEN.
     *   http             — Events API receiver on SLAUDE_HTTP_PORT, apps
     *                      resolved per-request from the Postgres slack_apps
     *                      registry (requires SLAUDE_DB=pg + SLAUDE_MASTER_KEY).
     */
    mode: (): "socket" | "http" => {
      const raw = opt("SLAUDE_SLACK_MODE", "socket").trim().toLowerCase();
      if (raw !== "socket" && raw !== "http") {
        throw new Error(`SLAUDE_SLACK_MODE must be 'socket' or 'http' (got '${raw}')`);
      }
      return raw;
    },
    /**
     * Listen port for the HTTP Slack transport (default 8080). In http mode
     * this single port also serves /healthz, /readyz and /metrics — the
     * standalone SLAUDE_HEALTH_PORT server is not started.
     */
    httpPort: (): number => {
      const raw = opt("SLAUDE_HTTP_PORT", "8080");
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0 || n > 65535) {
        throw new Error(`SLAUDE_HTTP_PORT must be a port number (got '${raw}')`);
      }
      return n;
    },
    /**
     * Max accepted request-body size on /slack/* (bytes, default 1_000_000).
     * Oversize requests are refused with 413 before signature verification.
     * Slack event payloads are far below 1MB; raise only if a custom proxy
     * inflates envelopes.
     */
    httpMaxBodyBytes: (): number => {
      const raw = opt("SLAUDE_HTTP_MAX_BODY_BYTES", "1000000");
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`SLAUDE_HTTP_MAX_BODY_BYTES must be a positive integer (got '${raw}')`);
      }
      return n;
    },
    /**
     * Override for the Slack Web API base URL. Unset (the default) means the
     * SDK's own https://slack.com/api/. Used by the end-to-end suite to point the
     * gateway at a fake Slack; production never sets it. Normalised to end in "/"
     * because the SDK appends the method name directly.
     */
    apiUrl: (): string | undefined => {
      const raw = opt("SLAUDE_SLACK_API_URL", "").trim();
      if (!raw) return undefined;
      return raw.endsWith("/") ? raw : `${raw}/`;
    },
    botToken: () => req("SLACK_BOT_TOKEN"),
    appToken: () => req("SLACK_APP_TOKEN"),
    /**
     * Refresh token of a rotating app-level token (`xoxe-1-...`, issued with an
     * `xoxe.xapp-` access token by a Slack app that has app-level token rotation
     * on). Set, the gateway refreshes SLACK_APP_TOKEN before it expires and keeps
     * the live pair in a state file; needs SLACK_CLIENT_ID and SLACK_CLIENT_SECRET.
     * Unset (a plain `xapp-` token), nothing changes.
     */
    appRefreshToken: () => opt("SLACK_APP_REFRESH_TOKEN").trim(),
    /**
     * OAuth install flow (spec §5 model B, one app installed to many
     * workspaces). Setting SLACK_CLIENT_ID enables GET /slack/oauth/start +
     * /slack/oauth/callback on the HTTP transport; unset, both 404. The
     * client secret signs the `state` token (shared across gateway replicas,
     * so a state minted on one replica verifies on another) and authenticates
     * the oauth.v2.access code exchange.
     */
    clientId: () => opt("SLACK_CLIENT_ID").trim(),
    clientSecret: () => opt("SLACK_CLIENT_SECRET").trim(),
    /** App-level signing secret stored on each OAuth-installed slack_apps row
     *  (oauth.v2.access does not return it — it is app config, identical for
     *  every workspace the app is installed to). */
    signingSecret: () => opt("SLACK_SIGNING_SECRET").trim(),
    /** Fixed redirect_uri registered on the Slack app. Empty → Slack uses the
     *  app's sole configured redirect URL (and no redirect_uri param is sent). */
    oauthRedirectUrl: () => opt("SLACK_OAUTH_REDIRECT_URL").trim(),
    /** Dedicated HMAC secret for the OAuth install `state` (must be identical
     *  on every gateway replica). Empty → the flow falls back to
     *  SLACK_CLIENT_SECRET with a one-line warning. */
    oauthStateSecret: () => opt("SLAUDE_OAUTH_STATE_SECRET").trim(),
    /**
     * Optional user token (xoxp). Historically used only for presence
     * (`users.profile.set`). Also the token used for post-as-user when
     * SLACK_POST_AS_USER is enabled.
     */
    userToken: () => opt("SLACK_USER_TOKEN"),
    /**
     * Opt-in: when "true" AND a user token is set, the agent posts/edits/reacts/
     * uploads AS the real Slack user (its own account) rather than the app bot.
     * App-bound interactivity (permission/approval gate buttons) always stays on
     * the bot token. Default off — existing deploys that set SLACK_USER_TOKEN
     * for presence keep posting as the bot, unchanged.
     *
     * The user token must carry write scopes (chat:write, reactions:write,
     * files:write) and, because reads also route through it in this mode, read
     * scopes (channels:history, groups:history, im:history, users:read).
     */
    postAsUser: () => opt("SLACK_POST_AS_USER").trim().toLowerCase() === "true",
    /**
     * Env-level fallback approver allowlist. Used only when SOUL.md has no
     * `## Approvers` section. Empty list = approval gate accepts any user —
     * useful only for solo / DM workspaces.
     */
    approvers: () =>
      opt("SLAUDE_APPROVERS")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
  },
  /**
   * Anthropic-compatible LLM provider. Any provider that speaks the Anthropic
   * Messages API works (Anthropic, OpenRouter, Z.ai, self-hosted gateway, etc.).
   *
   *   ANTHROPIC_BASE_URL      optional; defaults to https://api.anthropic.com
   *   ANTHROPIC_API_KEY       required when not using OAuth
   *   SLAUDE_MODEL            provider-qualified model id
   *   ANTHROPIC_AUTH_TOKEN    optional; used by some gateways instead of API key header
   *   CLAUDE_CODE_OAUTH_TOKEN optional; Claude Pro/Max subscription OAuth token
   *                            (produced by `claude setup-token`). When set, the
   *                            extractor uses Authorization: Bearer + the
   *                            anthropic-beta: oauth-2025-04-20 header, and the
   *                            SDK child inherits the token for subscription auth.
   */
  db: {
    /**
     * Bun.sql connection pool size for SLAUDE_DB=pg (default 10), which is also the most statements,
     * transactions and advisory-lock reservations this process hands to Postgres at once (the pool gate).
     * At least 2: a migration, reconcile or fill holds one connection for its advisory lock and needs a
     * second for its statements, so 1 would hang boot. A smaller value is raised to 2 with a warning.
     */
    pgPool: () => {
      const raw = opt("SLAUDE_PG_POOL", "10");
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`SLAUDE_PG_POOL must be a positive integer (got '${raw}')`);
      }
      if (n < 2) {
        if (!poolWarned) {
          poolWarned = true;
          console.warn(`[db] SLAUDE_PG_POOL=${n} raised to 2 (an advisory lock holds one connection and its statements need another)`);
        }
        return 2;
      }
      return n;
    },
    /** Most ms a statement may wait for a pool permit before it fails (default 0: wait, a wedge is visible in slaude_pg_gate_waiting). */
    pgAcquireTimeoutMs: () => numberAtLeastZero("SLAUDE_PG_ACQUIRE_TIMEOUT_MS", 0),
    /** Seconds a booting replica waits for the migration advisory lock.
     *  0 (default) = wait forever; > 0 fails the boot loudly on expiry. */
    migrateLockTimeoutSec: () => {
      const raw = opt("SLAUDE_MIGRATE_LOCK_TIMEOUT_SEC", "0");
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0) {
        throw new Error(`SLAUDE_MIGRATE_LOCK_TIMEOUT_SEC must be a non-negative integer (got '${raw}')`);
      }
      return n;
    },
    /** Run pending src/db/migrations/*.sql on every boot. Default on — this
     *  is what makes a fresh Postgres usable with no separate migrate step.
     *  Turn off only where migrations are applied out-of-band (a dedicated
     *  migrate job ahead of the rollout) and every replica skipping the
     *  advisory-lock wait on boot is worth the coordination it removes. */
    migrateOnBoot: () => {
      const raw = opt("SLAUDE_MIGRATE_ON_BOOT", "1").trim().toLowerCase();
      return raw === "1" || raw === "true" || raw === "yes";
    },
  },

  /**
   * Process role for the horizontal-scale split (spec §7):
   *   mono    (default) — today's single-process behavior; mounts /v1 for parity
   *   gateway — Slack ingress + control plane; mounts /v1 for nodes
   *   node    — queue worker; never mounts /v1 (it *calls* /v1)
   * Unknown values fall back to mono so existing deploys are unchanged.
   */
  role: (): "mono" | "gateway" | "node" => {
    const raw = opt("SLAUDE_ROLE", "mono").trim().toLowerCase();
    return raw === "gateway" || raw === "node" ? raw : "mono";
  },
  /** Static shared secret nodes present as `Authorization: Bearer <token>` on
   *  every /v1 request. Empty (default) = /v1 auth refuses all requests, so a
   *  mono deploy without the var exposes nothing. Rotate via env. */
  nodeToken: () => opt("SLAUDE_NODE_TOKEN"),
  /** Gateway: HS256 key for signed node credentials (WS-B §4.1). Its own key,
   *  never the job secret. Empty = signed credentials are not accepted. */
  nodeKey: () => opt("SLAUDE_NODE_KEY"),
  /** Gateway: the previous node key, still accepted when verifying so a key
   *  rotates without a flag day. */
  nodeKeyPrevious: () => opt("SLAUDE_NODE_KEY_PREVIOUS"),
  /** Gateway: the static shared token a legacy node presents. Falls back to
   *  SLAUDE_NODE_TOKEN (the old gateway reading, deprecated) when unset. */
  nodeLegacyToken: () => opt("SLAUDE_NODE_LEGACY_TOKEN"),
  /** Gateway: SLAUDE_NODE_LEGACY=off (any off spelling) closes the legacy door
   *  outright. An unknown value refuses the boot; read here, it fails closed. */
  nodeLegacyOff: (): boolean => !flag(opt("SLAUDE_NODE_LEGACY"), true, false),
  /** Gateway: accept a /v1/pending call with no job token from the legacy
   *  identity (old nodes send none). Default on for one release. */
  allowTokenlessPending: (): boolean => flag(opt("SLAUDE_NODE_ALLOW_TOKENLESS_PENDING"), true, false),
  /** Gateway-generated notices meant for one person go to that person privately (ephemeral, then a DM,
   *  never the channel). SLAUDE_PRIVATE_NOTICES=off restores the old public posts without a release. */
  privateNotices: (): boolean => flag(opt("SLAUDE_PRIVATE_NOTICES"), true, true),
  /** Cap on a job token's total life across refreshes, measured from its
   *  first issue (`iat0`). Seconds, or a duration like `6h`. Default 6h. */
  jobTokenMaxAgeSec: (): number => durationEnvSec("SLAUDE_JOB_TOKEN_MAX_AGE", 6 * 3600),
  /** Cap on a job's total age for token-reissue. Default 24h. */
  jobMaxAgeSec: (): number => durationEnvSec("SLAUDE_JOB_MAX_AGE", 24 * 3600),
  /** How long a label in use may have waiting jobs and no live node before it
   *  is reported unserved (node labels spec §4.7). Default 60s. */
  labelUnservedSec: (): number => durationEnvSec("SLAUDE_LABEL_UNSERVED_SECS", 60),
  /** Pipeline credential for /deploy. Unset → /deploy does not exist. Never the
   *  node token: every node holds that one, and "nodes can't change identity"
   *  is the point of this endpoint having its own. Returned TRIMMED, and ""
   *  (treated as unset, so /deploy 404s) when the trimmed value is under 32
   *  characters: a blank or trivially short token must never count as configured. */
  deployToken: () => {
    const t = (opt("SLAUDE_DEPLOY_TOKEN") ?? "").trim();
    if (t.length < 32) return "";
    return sameAsNodeToken(t, "SLAUDE_DEPLOY_TOKEN") ? "" : t;
  },
  /** Credential for /brain-import (persona memory migration). Unset → the route
   *  does not exist. Same trim, 32-character floor and node-token rule as the
   *  deploy token: every node holds the node token, so it can never be this one. */
  brainImportToken: () => {
    const t = (opt("SLAUDE_BRAIN_IMPORT_TOKEN") ?? "").trim();
    if (t.length < 32) return "";
    return sameAsNodeToken(t, "SLAUDE_BRAIN_IMPORT_TOKEN") ? "" : t;
  },
  /** Dry-run-only pipeline credential for /deploy, for pull-request jobs: it is
   *  accepted only with `?dryRun=1`, so a PR workflow holding it can preview a
   *  sync but never apply one. Same trim and 32-character floor as the deploy
   *  token; a value equal to the deploy token is "" (unset), since it would
   *  then be an apply credential under a preview name. */
  deployPreviewToken: () => {
    const t = (opt("SLAUDE_DEPLOY_PREVIEW_TOKEN") ?? "").trim();
    if (t.length < 32) return "";
    const d = (opt("SLAUDE_DEPLOY_TOKEN") ?? "").trim();
    if (t === d) return "";
    return sameAsNodeToken(t, "SLAUDE_DEPLOY_PREVIEW_TOKEN") ? "" : t;
  },
  /** HS256 secret for the short-lived per-job JWT (`X-Slaude-Job`) minted by
   *  the gateway enqueue path and verified on tool-plane + session endpoints.
   *  Empty (default) = job tokens can be neither minted nor verified. */
  jobSecret: () => opt("SLAUDE_JOB_SECRET"),
  /** Gateway base URL a node worker calls for /v1 (spec §6). */
  gatewayUrl: () => opt("SLAUDE_GATEWAY_URL", "http://localhost:8080"),
  /** Node: the stdio MCP manifest (node labels spec §4.10), read once at node
   *  start. An absent file means no stdio or plugin MCP server for any persona. */
  nodeManifestPath: () => opt("SLAUDE_NODE_MANIFEST", "/etc/slaude/node.json"),
  /** Node /healthz + /metrics port (spec §6). Default 8081; 0 disables. */
  nodePort: (): number => {
    const raw = opt("SLAUDE_NODE_PORT", "8081");
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0 || n > 65535) {
      throw new Error(`SLAUDE_NODE_PORT must be a port number (got '${raw}')`);
    }
    return n;
  },
  /**
   * SLAUDE_PROVIDER_ENV_FALLBACK (node, WS-A §5.4). `1` (default): a managed
   * persona whose bundle lacks a provider variable runs on the node's own,
   * with a one-time warning per persona. `0`: those variables are removed from
   * the agent child's environment, and a managed persona with no credential
   * fails its turn with PROVIDER_CREDENTIALS_UNAVAILABLE. Anything else is a
   * configuration error, so a typo never silently means "fall back".
   */
  providerEnvFallback: (): boolean => {
    const raw = opt("SLAUDE_PROVIDER_ENV_FALLBACK", "1").trim();
    if (raw !== "0" && raw !== "1") {
      throw new Error(`SLAUDE_PROVIDER_ENV_FALLBACK must be 0 or 1 (got '${raw}')`);
    }
    return raw === "1";
  },
  /**
   * The MCP bridge's limits (WS-C §4.2.8), read per call. The timeout is the
   * ceiling for one upstream call and must stay shorter than any ingress
   * timeout in front of the gateway; a server's own `timeout` can only lower
   * it. A malformed value is a configuration error, never a silent default.
   */
  mcpBridge: {
    timeoutMs: (): number => positiveInt("SLAUDE_MCP_BRIDGE_TIMEOUT_MS", 50_000),
    ownerConcurrency: (): number => positiveInt("SLAUDE_MCP_BRIDGE_OWNER_CONCURRENCY", 8),
    maxRequestBytes: (): number => positiveInt("SLAUDE_MCP_BRIDGE_MAX_REQUEST_BYTES", 1024 * 1024),
    maxResultBytes: (): number => positiveInt("SLAUDE_MCP_BRIDGE_MAX_RESULT_BYTES", 1024 * 1024),
    sessionConcurrency: (): number => positiveInt("SLAUDE_MCP_BRIDGE_SESSION_CONCURRENCY", 4),
    idleMs: (): number => positiveInt("SLAUDE_MCP_BRIDGE_IDLE_MS", 5 * 60_000),
    maxListBytes: (): number => positiveInt("SLAUDE_MCP_BRIDGE_MAX_LIST_BYTES", 1024 * 1024),
    maxTools: (): number => positiveInt("SLAUDE_MCP_BRIDGE_MAX_TOOLS", 500),
  },
  /** BullMQ worker concurrency per node process (spec §6). Default 8. */
  nodeConcurrency: (): number => {
    const raw = opt("SLAUDE_NODE_CONCURRENCY", "8");
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1) {
      throw new Error(`SLAUDE_NODE_CONCURRENCY must be a positive integer (got '${raw}')`);
    }
    return n;
  },

  /**
   * Session-lock timings (spec §2). The TTL is also the takeover delay: a
   * killed node never releases `lock:session:<id>`, so the turn re-delivered to
   * another node waits for the lock to expire before it can run. The default
   * tolerates a ten-minute stall inside a live node and costs that long a
   * takeover when one dies; a deployment that prefers fast takeover lowers
   * both. The TTL must stay comfortably above the renewal cadence, or a live
   * node's lock could lapse between renewals and its session change hands
   * mid-turn.
   */
  sessionLock: (): { ttlMs: number; extendEveryMs: number } => {
    const ms = (name: string, dflt: number): number => {
      const raw = opt(name, String(dflt));
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`${name} must be a positive integer of milliseconds (got '${raw}')`);
      }
      return n;
    };
    const extendEveryMs = ms("SLAUDE_SESSION_LOCK_EXTEND_MS", 60_000);
    const ttlMs = ms("SLAUDE_SESSION_LOCK_TTL_MS", 600_000);
    if (ttlMs < extendEveryMs * 3) {
      throw new Error(
        `SLAUDE_SESSION_LOCK_TTL_MS (${ttlMs}) must be at least 3x ` +
          `SLAUDE_SESSION_LOCK_EXTEND_MS (${extendEveryMs}), so a renewal that is late ` +
          `does not cost a live node its session`,
      );
    }
    return { ttlMs, extendEveryMs };
  },

  provider: {
    apiKey: () => opt("ANTHROPIC_API_KEY"),
    baseUrl: () => opt("ANTHROPIC_BASE_URL"),
    authToken: () => opt("ANTHROPIC_AUTH_TOKEN"),
    oauthToken: () => opt("CLAUDE_CODE_OAUTH_TOKEN"),
  },
  /**
   * Optional model override. Empty = let the Claude Code SDK / CLI pick its
   * own default model for the current auth mode. Required when pointing at
   * a non-Anthropic gateway (OpenRouter, Z.ai, self-hosted) — those endpoints
   * don't honour Anthropic's default model id, so you MUST set a
   * provider-qualified model id here. When using CLAUDE_CODE_OAUTH_TOKEN, you
   * usually want to leave this unset and inherit Claude Code's subscription
   * default; set it only to pin a specific tier-allowed model.
   */
  model: () => opt("SLAUDE_MODEL"),
  /**
   * `SLAUDE_DEFAULT_PERSONA`: the name of the directory under `personas/` that
   * holds the default persona's agent.yaml, so the directory and the file's
   * `name:` agree with the persona's name in both modes. Unset (or `default`):
   * the default persona is `$SLAUDE_HOME/agent.yaml`, as before. The persona's
   * internal id stays `default` either way. An invalid name is an error.
   */
  defaultPersona: (): string | undefined => {
    const v = (opt("SLAUDE_DEFAULT_PERSONA") ?? "").trim();
    if (v === "" || v === "default") return undefined;
    if (!DEFAULT_PERSONA_NAME_RE.test(v)) throw new Error("SLAUDE_DEFAULT_PERSONA must be a persona name: lowercase letters, digits and hyphens, starting with a letter or digit");
    return v;
  },
  /**
   * Default permission mode for new sessions. One of:
   *   default | acceptEdits | bypassPermissions | plan | dontAsk
   * Aliases (ask=default, bypass=bypassPermissions, accept-edits=acceptEdits,
   * yolo=bypassPermissions) are normalized.
   */
  defaultPermissionMode: () => {
    const raw = opt("SLAUDE_DEFAULT_MODE", "default").toLowerCase();
    const map: Record<string, string> = {
      ask: "default",
      default: "default",
      "accept-edits": "acceptEdits",
      acceptedits: "acceptEdits",
      edits: "acceptEdits",
      plan: "plan",
      bypass: "bypassPermissions",
      yolo: "bypassPermissions",
      bypasspermissions: "bypassPermissions",
      "dont-ask": "dontAsk",
      dontask: "dontAsk",
      deny: "dontAsk",
    };
    return map[raw] ?? "default";
  },
  /**
   * Idle timeout in minutes. After a session sees no new user message for
   * this long, the SDK Query is closed; the next inbound msg in the same
   * thread boots a fresh Query with `resume: <session-id>`. Default 15.
   * Set to 0 to disable (sessions live forever).
   */
  idleMs: () => {
    const raw = opt("SLAUDE_IDLE_MINUTES", "15");
    const n = Number(raw);
    const min = Number.isFinite(n) && n >= 0 ? n : 15;
    return min * 60 * 1000;
  },
  /**
   * Auto-evolve after each substantial user turn. When enabled, the manager
   * injects an internal `<runtime-check kind="auto-evolve">` wrapper
   * (containing an `<auto-evolve>` prompt) to make the agent decide
   * whether to save/refine a skill — independent of whether the persona
   * obeys the baseline directive. Set to "0" to disable.
   */
  autoEvolve: () => opt("SLAUDE_AUTO_EVOLVE", "1") !== "0",
  /**
   * Mount the deprecated kb_* aliases of the memory_* tools (kb_memoize,
   * kb_search, list_kbs, ...) on the slaude_kb MCP server, in-process and on
   * node shims. Set to "0" to offer only the memory_* names. The REST tool
   * plane accepts the old names either way (a node on an older build).
   */
  memoryToolAliases: () => opt("SLAUDE_MEMORY_TOOL_ALIASES", "1") !== "0",
  /**
   * Raw `SLAUDE_DECISION_CONFIG` JSON (decision gate, phase B); parsed and
   * validated by `parseDecisionConfig`. Gateway-only. Empty when unset.
   */
  decisionConfigRaw: () => opt("SLAUDE_DECISION_CONFIG"),
  /**
   * Deployment default engage level for a channel whose agent.yaml gives none:
   * mention (today), addressed or contribute. Anything else reads as mention.
   */
  engageDefault: (): "mention" | "addressed" | "contribute" => {
    const v = opt("SLAUDE_ENGAGE_DEFAULT", "mention").trim().toLowerCase();
    return v === "addressed" || v === "contribute" ? v : "mention";
  },
  /**
   * How long after the agent speaks the next message from the person it
   * answered still counts as addressed to it (`SLAUDE_ENGAGE_WINDOW_MINUTES`,
   * default 10). Also the last-speaker record's lifetime.
   */
  engageWindowMinutes: (): number => {
    const n = Number(opt("SLAUDE_ENGAGE_WINDOW_MINUTES", "10"));
    return Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), 24 * 60) : 10;
  },
  /**
   * Phase 1 classifier budgets (per channel, across apps and replicas).
   * `SLAUDE_ENGAGE_DAILY_BUDGET`: classifier calls per channel per UTC day
   * (default 2000). `SLAUDE_ENGAGE_MINUTE_CEILING`: calls per channel per minute
   * (default 20). Invalid values read as the default.
   */
  /**
   * `SLAUDE_ENGAGE_PROACTIVE_DEFAULT` (default on): a channel where the agent is
   * proactive and that sets no `engage.level` is `addressed`. `off` (also `0`,
   * `false`, `no`) restores the deployment default (SLAUDE_ENGAGE_DEFAULT) for
   * those channels.
   */
  engageProactiveDefault: (): boolean => !["off", "0", "false", "no"].includes(opt("SLAUDE_ENGAGE_PROACTIVE_DEFAULT").trim().toLowerCase()),
  engageDailyBudget: (): number => posInt(opt("SLAUDE_ENGAGE_DAILY_BUDGET"), 2000, 100_000),
  engageMinuteCeiling: (): number => posInt(opt("SLAUDE_ENGAGE_MINUTE_CEILING"), 20, 1_000),
  /**
   * Phase 2 kill switch: truthy (`1`, `true`, `yes`, `on`) forces every channel
   * to shadow behaviour whatever its engage mode. Read at decision time, never cached.
   */
  engageForceShadow: (): boolean => ["1", "true", "yes", "on"].includes(opt("SLAUDE_ENGAGE_FORCE_SHADOW").trim().toLowerCase()),
  /**
   * Slack replies as `markdown` blocks (`SLAUDE_SLACK_MARKDOWN_BLOCKS`, default off): the agent's raw markdown is
   * sent as one block and Slack renders it (tables, headings, links, lists), so `mdToMrkdwn` is skipped. A text
   * over the block's 12,000-character limit still goes out as mrkdwn. Read at post time.
   */
  slackMarkdownBlocks: (): boolean => ["1", "true", "yes", "on"].includes(opt("SLAUDE_SLACK_MARKDOWN_BLOCKS").trim().toLowerCase()),
  /**
   * An identity mark on the agent's thread messages (`SLAUDE_SLACK_IDENTITY_FOOTNOTE`): `off` (default), `text`
   * (`on`, `1`, `true` and `yes` mean the same: a small line under the message, an emoji and "Agent identity" or
   * "1on1 with <person>") or `reaction` (`emoji` means the same: no block, one reaction added to the message after it
   * is posted, a robot for the agent's own identity, a lock for a thread locked one-on-one, naming nobody). Added by
   * the posting code, never by the model. Read at post time.
   */
  slackIdentityFootnote: (): "off" | "text" | "reaction" => {
    const raw = opt("SLAUDE_SLACK_IDENTITY_FOOTNOTE").trim().toLowerCase();
    if (raw === "reaction" || raw === "emoji") return "reaction";
    return ["text", "on", "1", "true", "yes"].includes(raw) ? "text" : "off";
  },
  /** Phase 2: acted runs per channel per hour (`SLAUDE_ENGAGE_ACT_PER_HOUR`, default 12); past it a run decision is a pass. */
  engageActPerHour: (): number => posInt(opt("SLAUDE_ENGAGE_ACT_PER_HOUR"), 12, 10_000),
  /**
   * Raw `SLAUDE_PRICE_TABLE` (phase D): inline JSON, or a file path when the
   * value does not start with `{`. Parsed by `loadPriceTable`. Empty when unset.
   */
  priceTableRaw: () => opt("SLAUDE_PRICE_TABLE"),
  /**
   * Day-boundary timezone for background passes (`SLAUDE_BACKGROUND_TIMEZONE`,
   * IANA name). Empty when unset; the caller validates it and falls back to UTC.
   */
  backgroundTimezone: () => opt("SLAUDE_BACKGROUND_TIMEZONE").trim(),
  /**
   * Daily USD budget for background passes and the skill check
   * (`SLAUDE_BACKGROUND_BUDGET_USD`, default 1). A non-numeric or negative
   * value falls back to 1; 0 is allowed and disables background spend.
   */
  backgroundBudgetUsd: () => {
    const raw = opt("SLAUDE_BACKGROUND_BUDGET_USD", "1").trim();
    const n = raw === "" ? NaN : Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : 1;
  },
  /**
   * Daily USD limit of the proactive pool (heartbeat, promise checks, wakes)
   * per agent (`SLAUDE_PROACTIVE_BUDGET_USD`). Unset, empty or invalid: null,
   * one pool shared with learning passes under `backgroundBudgetUsd`. 0 is
   * allowed and stops proactive spend.
   */
  proactiveBudgetUsd: (): number | null => {
    const raw = opt("SLAUDE_PROACTIVE_BUDGET_USD", "").trim();
    const n = raw === "" ? NaN : Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : null;
  },
  /**
   * Quiet-moment pass thresholds (spec §9.1): a thread with at least
   * `SLAUDE_QUIET_MIN_TURNS` turns (N, default 8) that has been quiet for
   * `SLAUDE_QUIET_MINUTES` minutes (M, default 30) is reviewed, at most
   * `SLAUDE_QUIET_MAX_PER_DAY` times per agent per persona-local day (K,
   * default 5). A non-integer or a value below 1 falls back to the default.
   */
  /**
   * Promise checks (spec §10.1): an event-due commitment is re-checked every
   * `SLAUDE_PROMISE_POLL_MINUTES` (default 15) until it resolves or
   * `SLAUDE_PROMISE_EXPIRE_HOURS` (default 24) pass; a time-due one still open
   * after its check gets its last check that long after its due time.
   */
  promisePollMinutes: () => intAtLeastOne("SLAUDE_PROMISE_POLL_MINUTES", 15),
  promiseExpireHours: () => intAtLeastOne("SLAUDE_PROMISE_EXPIRE_HOURS", 24),
  /** Per-wake USD cap (`SLAUDE_WAKE_MAX_USD`, default 1). 0 turns it off; the day's pool still applies. */
  wakeMaxUsd: () => numberAtLeastZero("SLAUDE_WAKE_MAX_USD", 1),
  /** Per-wake turn cap (`SLAUDE_WAKE_MAX_TURNS`, default 40). 0 turns it off. */
  wakeMaxTurns: () => numberAtLeastZero("SLAUDE_WAKE_MAX_TURNS", 40),
  /** Per-wake wall clock in minutes (`SLAUDE_WAKE_MAX_MINUTES`, default 15). 0 turns it off; a node's turn timeout still applies. */
  wakeMaxMinutes: () => numberAtLeastZero("SLAUDE_WAKE_MAX_MINUTES", 15),
  /** How long a wake's session is kept (`SLAUDE_WAKE_KEEP_DAYS`, default 14). */
  wakeKeepDays: () => intAtLeastOne("SLAUDE_WAKE_KEEP_DAYS", 14),
  /** Earlier replies a session's first turn in an existing thread is shown, besides the thread root (`SLAUDE_THREAD_HEAD_MESSAGES`, default 10, at most 50; 0 turns the thread head off). */
  threadHeadMessages: () => Math.min(50, intAtLeastZero("SLAUDE_THREAD_HEAD_MESSAGES", 10)),
  /** Longest the thread head may delay a first turn, in milliseconds, covering the Slack read, the author checks and the name lookups (`SLAUDE_THREAD_HEAD_DEADLINE_MS`, default 1500). Past it the turn runs with no head. */
  threadHeadDeadlineMs: () => intAtLeastOne("SLAUDE_THREAD_HEAD_DEADLINE_MS", 1500),
  /** Directory for the guardrail signing key and high-water mark (`SLAUDE_GUARDRAIL_STATE_DIR`; empty means `$SLAUDE_HOME/guardrails`). */
  guardrailStateDir: () => (process.env.SLAUDE_GUARDRAIL_STATE_DIR ?? "").trim(),
  /** Whether a mono boot imports the bundle's guardrails (`SLAUDE_BUNDLE_GUARDRAILS`; default on, `off` skips it). */
  bundleGuardrails: (): boolean => (process.env.SLAUDE_BUNDLE_GUARDRAILS ?? "").trim().toLowerCase() !== "off",
  /** Most always-loaded owner guardrail prose per agent (`SLAUDE_GUARDRAIL_PROSE_MAX`, characters, default 4000). */
  guardrailProseMax: () => intAtLeastOne("SLAUDE_GUARDRAIL_PROSE_MAX", 4000),
  /** How long an inbound guardrail's reply stays quiet for the same person in the same thread (`SLAUDE_GUARDRAIL_REPLY_QUIET_SECS`, default 600). */
  guardrailReplyQuietSec: () => intAtLeastOne("SLAUDE_GUARDRAIL_REPLY_QUIET_SECS", 600),
  /** How long an owner guardrail's approval card waits, tool calls and held replies (`SLAUDE_GUARDRAIL_APPROVE_TIMEOUT_SEC`, default 600, at most 3600). */
  guardrailApproveTimeoutSec: () => Math.min(3600, intAtLeastOne("SLAUDE_GUARDRAIL_APPROVE_TIMEOUT_SEC", 600)),
  /** Largest file an agent may upload, in bytes (`SLAUDE_UPLOAD_MAX_BYTES`, default 1073741824, Slack's documented per-file maximum). Enforced at upload_begin on declared size. */
  uploadMaxBytes: () => intAtLeastOne("SLAUDE_UPLOAD_MAX_BYTES", 1_073_741_824),
  /** Largest file the co-located upload path may send, in bytes (`SLAUDE_UPLOAD_COLOCATED_MAX_BYTES`, default 104857600). That path reads the whole file into the gateway's memory (files.uploadV2). */
  uploadColocatedMaxBytes: () => intAtLeastOne("SLAUDE_UPLOAD_COLOCATED_MAX_BYTES", 104_857_600),
  /** How long audit events are kept (`SLAUDE_AUDIT_RETENTION_DAYS`, default 365). */
  auditRetentionDays: () => intAtLeastOne("SLAUDE_AUDIT_RETENTION_DAYS", 365),
  /** How often the gateway re-reads the skill roots into the version log, in minutes (`SLAUDE_SKILL_VERSION_RECONCILE_MINUTES`, default 5). */
  skillVersionReconcileMinutes: () => intAtLeastOne("SLAUDE_SKILL_VERSION_RECONCILE_MINUTES", 5),
  /** The longest a waking agent may sleep, in hours (`SLAUDE_WAKE_MAX_SLEEP_HOURS`, default 24). */
  wakeMaxSleepHours: () => intAtLeastOne("SLAUDE_WAKE_MAX_SLEEP_HOURS", 24),
  /** Heartbeat pass interval in minutes (`SLAUDE_HEARTBEAT_MINUTES`, default 30; spec §10.3). */
  heartbeatMinutes: () => intAtLeastOne("SLAUDE_HEARTBEAT_MINUTES", 30),
  quietMinTurns: () => intAtLeastOne("SLAUDE_QUIET_MIN_TURNS", 8),
  quietMinutes: () => intAtLeastOne("SLAUDE_QUIET_MINUTES", 30),
  quietMaxPerDay: () => intAtLeastOne("SLAUDE_QUIET_MAX_PER_DAY", 5),
  /**
   * Minimum substantive tool calls in a turn before auto-evolve fires (a
   * mutating tool is also required). `SLAUDE_AUTO_EVOLVE_MIN_TOOLS`, default
   * 4; a non-integer or a value below 1 falls back to 4.
   */
  autoEvolveMinTools: () => {
    const n = Number(opt("SLAUDE_AUTO_EVOLVE_MIN_TOOLS", "4"));
    return Number.isInteger(n) && n >= 1 ? n : 4;
  },
  /**
   * Git repo URL where runtime-created skills are pushed by the
   * mcp__slaude_skills__sync_manifest tool. Accepts "github:owner/repo"
   * shorthand or full https/ssh URL. If unset, sync_manifest records
   * skills as local-only entries (survive on PVC only).
   */
  skillsRepo: () => opt("SLAUDE_SKILLS_REPO"),
  /**
   * Fallback context-window size (tokens) used when the SDK `result` message
   * has no `modelUsage` entries to source the model's advertised cap from.
   * Override via `SLAUDE_FALLBACK_CONTEXT_WINDOW` (e.g. `1000000` for 1M-ctx
   * models). Defaults to 200000. Non-positive / non-finite values fall back
   * to the default.
   */
  tokenFallbackContextWindow: () => {
    const raw = opt("SLAUDE_FALLBACK_CONTEXT_WINDOW", "200000");
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : 200_000;
  },
  /**
   * Session control panel (operator web surface, gateway-tier only). Mounts
   * `/panel/*` on the gateway Bun.serve when enabled and the role is not
   * `node`. The panel is its own OIDC relying party: it authenticates the
   * operator against a single issuer and mints its own session tokens. It
   * stores no operator records — roles come from `rolesFile` or the env lists.
   */
  panel: {
    /** Enable the panel surface. Default off. */
    enabled: () => {
      const raw = opt("SLAUDE_PANEL", "0").toLowerCase();
      return raw === "1" || raw === "true" || raw === "yes";
    },
    /** OIDC issuer URL; endpoints are read from its discovery document. */
    oidcIssuer: () => opt("SLAUDE_PANEL_OIDC_ISSUER").trim().replace(/\/+$/, ""),
    oidcClientId: () => opt("SLAUDE_PANEL_OIDC_CLIENT_ID").trim(),
    oidcClientSecret: () => opt("SLAUDE_PANEL_OIDC_CLIENT_SECRET"),
    /** Public base URL of this panel; the redirect URI is derived from it and
     *  must match the provider registration exactly. */
    publicUrl: () => opt("SLAUDE_PANEL_PUBLIC_URL").trim().replace(/\/+$/, ""),
    /** HMAC key for the session and flow cookies. */
    secret: () => opt("SLAUDE_PANEL_SECRET"),
    /** Which ID-token claim becomes the operator identity. */
    userClaim: () => opt("SLAUDE_PANEL_USER_CLAIM", "email").trim(),
    /** Role list file; empty string means "use $SLAUDE_HOME/panel-roles.yaml". */
    rolesFile: () => opt("SLAUDE_PANEL_ROLES_FILE").trim(),
    /** Env fallbacks used only when the roles file is absent. */
    superadmins: () => csv(opt("SLAUDE_PANEL_SUPERADMIN")),
    operators: () => csv(opt("SLAUDE_PANEL_OPERATORS")),
  },
  portal: {
    /** Enable the end-user onboarding portal. Default off. It reuses the
     *  panel's OIDC client, public URL and signing secret on purpose: one
     *  deployment, one provider registration, one secret. */
    enabled: () => {
      const raw = opt("SLAUDE_PORTAL", "0").toLowerCase();
      return raw === "1" || raw === "true" || raw === "yes";
    },
  },
  access: {
    /**
     * Which answer the access seam (`src/access/decide.ts`) returns, read on every
     * call: `legacy` runs the string path only (no resolver); `shadow` (default)
     * returns the legacy answer and also computes the internal-id answer, counting
     * and logging every disagreement; `internal` returns the internal-id answer
     * and computes the legacy one in the background (reverse shadow). An unknown
     * value reads as `legacy`. The default stays `shadow`: the flip is a
     * deliberate configuration change, and `email:` and `user:` references are
     * accepted only while this is `internal`.
     */
    source: (): "legacy" | "shadow" | "internal" => {
      const raw = opt("SLAUDE_ACCESS_SOURCE", "shadow").trim().toLowerCase();
      return raw === "shadow" || raw === "internal" || raw === "legacy" ? raw : "legacy";
    },
    /**
     * D2: a direct `slack:user:` manager or approver entry also needs the acting
     * Slack binding verified (the portal link). Default off, so today's behaviour
     * holds for direct Slack entries; `email:` and `user:` entries always need it.
     * Only read while the source is `internal`.
     */
    /**
     * Most milliseconds one internal-source decision may wait for the records
     * (default 1500). A decision that takes longer is a resolver failure: ordinary
     * questions fall back to legacy, privileged ones are refused. 0 turns it off.
     */
    timeoutMs: (): number => {
      const n = Number(opt("SLAUDE_ACCESS_TIMEOUT_MS", "1500"));
      return Number.isFinite(n) && n >= 0 ? n : 1500;
    },
    privilegedNeedsVerified: (): boolean => {
      const raw = opt("SLAUDE_PRIVILEGED_NEEDS_VERIFIED", "0").trim().toLowerCase();
      return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
    },
  },
  merge: {
    /**
     * `SLAUDE_AUTO_MERGE` (default on): records merge automatically when a proof
     * (the portal link, a login with a proven email) lands on a record that holds
     * nothing verified. `off` turns every automatic merge into a proposal for the
     * console; nothing is moved. Read on every call.
     */
    auto: (): boolean => {
      const raw = opt("SLAUDE_AUTO_MERGE", "on").trim().toLowerCase();
      return !(raw === "off" || raw === "0" || raw === "false" || raw === "no");
    },
    /**
     * `SLAUDE_MERGE_NOTICE` (default on): the Slack notice a merge sends to the
     * person (and to the manager of a persona whose privileged grant activates).
     * `off` sends nothing and marks the ledger row `skipped`; the rollback switch
     * for the notice alone. Read on every call.
     */
    notice: (): boolean => {
      const raw = opt("SLAUDE_MERGE_NOTICE", "on").trim().toLowerCase();
      return !(raw === "off" || raw === "0" || raw === "false" || raw === "no");
    },
    /**
     * `SLAUDE_MERGE_POINTERS` (default on, slice F): a merge repoints the credential
     * bookkeeping pointers (`mcp_credentials.user_id`) from the loser to the survivor
     * before the loser row is deleted. Inert: no decision reads the pointer. `off`
     * skips the step and the reconciler repairs. Read on every call.
     */
    pointers: (): boolean => {
      const raw = opt("SLAUDE_MERGE_POINTERS", "on").trim().toLowerCase();
      return !(raw === "off" || raw === "0" || raw === "false" || raw === "no");
    },
  },
  boundary: {
    /**
     * `SLAUDE_BOUNDARY_WRITE` (default on): writers store `boundary_id` and
     * `locator` next to the Slack columns when the boundary is already cached.
     * `off` stores NULL pairs and turns the fill and the check into no-ops.
     * Read on every call.
     */
    write: (): boolean => {
      const raw = opt("SLAUDE_BOUNDARY_WRITE", "on").trim().toLowerCase();
      return !(raw === "off" || raw === "0" || raw === "false" || raw === "no");
    },
    /** Most milliseconds the resolver's async read may take (default 300). */
    timeoutMs: (): number => numberAtLeastZero("SLAUDE_BOUNDARY_TIMEOUT_MS", 300),
    /** Periodic fill cadence in ms (default 10 minutes); 0 disables it. */
    fillIntervalMs: (): number => numberAtLeastZero("SLAUDE_BOUNDARY_FILL_INTERVAL_MS", 600_000),
    /** Most rows one fill tick updates across tables (default 2000). */
    fillMaxRows: (): number => intAtLeastOne("SLAUDE_BOUNDARY_FILL_MAX_ROWS", 2000),
  },
  /**
   * Channel session auto-compaction (spec 2026-12-09). Read on every call.
   * `SLAUDE_CHANNEL_COMPACT`: `off` (default, anything else unknown), `shadow` (estimate sizes and count what
   * would run, run nothing) or `on`.
   */
  channelCompact: {
    mode: (): "off" | "shadow" | "on" => {
      const raw = opt("SLAUDE_CHANNEL_COMPACT", "off").trim().toLowerCase();
      return raw === "shadow" || raw === "on" ? raw : "off";
    },
    /** Soft threshold on the estimated context size (`SLAUDE_CHANNEL_COMPACT_TOKENS`, default 60000). */
    softTokens: (): number => numberAtLeastZero("SLAUDE_CHANNEL_COMPACT_TOKENS", 60_000),
    /** Hard threshold (`SLAUDE_CHANNEL_COMPACT_HARD_TOKENS`, default 120000). */
    hardTokens: (): number => numberAtLeastZero("SLAUDE_CHANNEL_COMPACT_HARD_TOKENS", 120_000),
    /** Least time between two compactions of one channel (`SLAUDE_CHANNEL_COMPACT_MIN_GAP_MINUTES`, default 30). */
    minGapMinutes: (): number => numberAtLeastZero("SLAUDE_CHANNEL_COMPACT_MIN_GAP_MINUTES", 30),
    /** Time limit of one compaction run (`SLAUDE_CHANNEL_COMPACT_MAX_MINUTES`, default 5). */
    maxMinutes: (): number => numberAtLeastZero("SLAUDE_CHANNEL_COMPACT_MAX_MINUTES", 5),
    /**
     * `SLAUDE_CHANNEL_STABLE_PREFIX`: `off` (default, anything else unknown) or `on`. On, a channel session's
     * request prefix (tools, then system prompt) is the same at every boot, so the provider's prompt cache
     * matches the whole transcript: the boot-time memory block stays out of the system prompt of a resumed boot.
     */
    stablePrefix: (): "off" | "on" => (opt("SLAUDE_CHANNEL_STABLE_PREFIX", "off").trim().toLowerCase() === "on" ? "on" : "off"),
  },
  /**
   * Thread handling of the channel wake (spec 2026-12-17). Read on every call.
   * `SLAUDE_CHANNEL_THREADS`: `legacy` (default, anything else unknown), `own` or `off`. A channel's own
   * `threads` setting wins over it.
   */
  channelThreads: {
    mode: (): "legacy" | "own" | "off" => {
      const raw = opt("SLAUDE_CHANNEL_THREADS", "legacy").trim().toLowerCase();
      if (raw === "own" || raw === "off") return raw;
      if (raw !== "legacy" && raw !== "" && !warnedThreadsMode.has(raw)) {
        warnedThreadsMode.add(raw);
        console.warn("[config] SLAUDE_CHANNEL_THREADS is not legacy, own or off; using legacy");
      }
      return "legacy";
    },
    /** Quiet time before a thread may be handed over, in whole minutes 1 to 1440 (`SLAUDE_THREAD_HANDOVER_QUIET_MINUTES`, default 30). A channel's `threadsQuietMinutes` wins over it. */
    quietMinutes: (): number => {
      const n = intAtLeastOne("SLAUDE_THREAD_HANDOVER_QUIET_MINUTES", 30);
      return n <= 1440 ? n : 30;
    },
    /** Hand-overs one wake may queue (`SLAUDE_THREAD_HANDOVER_MAX_PER_WAKE`, default 2). */
    maxPerWake: (): number => intAtLeastOne("SLAUDE_THREAD_HANDOVER_MAX_PER_WAKE", 2),
    /** Hand-overs one agent may claim in a day (`SLAUDE_THREAD_HANDOVER_MAX_PER_DAY`, default 20). */
    maxPerDay: (): number => intAtLeastOne("SLAUDE_THREAD_HANDOVER_MAX_PER_DAY", 20),
    /** One fired hand-over turn's USD cap (`SLAUDE_THREAD_HANDOVER_MAX_USD`, default 1). 0 turns it off; the day's pool still applies. */
    maxUsd: (): number => numberAtLeastZero("SLAUDE_THREAD_HANDOVER_MAX_USD", 1),
    /** One fired hand-over turn's turn cap (`SLAUDE_THREAD_HANDOVER_MAX_TURNS`, default 20). 0 turns it off. */
    maxTurns: (): number => numberAtLeastZero("SLAUDE_THREAD_HANDOVER_MAX_TURNS", 20),
    /** One fired hand-over turn's wall clock in minutes (`SLAUDE_THREAD_HANDOVER_MAX_MINUTES`, default 10). 0 turns it off; a node's turn timeout still applies. */
    maxMinutes: (): number => numberAtLeastZero("SLAUDE_THREAD_HANDOVER_MAX_MINUTES", 10),
  },
  memory: {
    /**
     * `SLAUDE_MEMORY_BOUNDARIES` (default `shadow`): the memory places design. `off`: no
     * place is computed and nothing is counted. `shadow`: where each write WOULD go is
     * computed and counted beside the write, which is unchanged. `on` (rc.46): saved pages, the checklist, commitments and place-scoped rules
     * are written to the place and read from it, for the personas `SLAUDE_MEMORY_BOUNDARIES_PERSONAS` names (every persona when empty); any other persona behaves as `shadow`. Read on every call. Anything else
     * reads as `shadow`.
     */
    boundaries: (): "off" | "shadow" | "on" => {
      const raw = opt("SLAUDE_MEMORY_BOUNDARIES", "shadow").trim().toLowerCase();
      return raw === "off" || raw === "on" ? raw : "shadow";
    },
    /**
     * `SLAUDE_MEMORY_BOUNDARIES_PERSONAS`: a comma list of persona names that narrows where
     * `SLAUDE_MEMORY_BOUNDARIES=on` applies (the canary). Empty or unset: every persona. A persona
     * outside the list behaves as in `shadow`. Names compare case-insensitively; the default
     * persona is `default`. Read on every call.
     */
    placePersonas: (): string[] => csv(opt("SLAUDE_MEMORY_BOUNDARIES_PERSONAS", "")).map((s) => s.toLowerCase()),
    /** True when the memory places are active for this persona's turns: the mode is `on` and the persona is in the canary list (or the list is empty). */
    placesOn: (persona: string | null | undefined): boolean => {
      if (env.memory.boundaries() !== "on") return false;
      const only = env.memory.placePersonas();
      return only.length === 0 || only.includes((persona || "default").toLowerCase());
    },
  },
  slices: {
    /**
     * `SLAUDE_PERSON_SLICES` (default `off`, slice F). `off`: no resolver call, every
     * scope decision is rc.21's. `shadow`: the legacy scope is returned and the
     * verified-only union is computed beside it and compared (counts and a
     * redacted log only). `union` (rc.23): READS also include the `user-` slices of the
     * speaker's other Slack ids that are verified (Rules P, Q, R, S, T of the slice F plan);
     * writes never change. Read on every call. Anything else reads as `off`.
     */
    mode: (): "off" | "shadow" | "union" => {
      const raw = opt("SLAUDE_PERSON_SLICES", "off").trim().toLowerCase();
      return raw === "shadow" || raw === "union" ? raw : "off";
    },
    /**
     * `SLAUDE_PERSON_SLICES_HOLD_HOURS` (default 24, `0` disables): a Slack binding joins a
     * union as an ADDED slice only once its own `verified_at` is older than this. The link
     * token is a 15 minute bearer token, so a mistaken link (the wrong person redeeming it)
     * must not give the account's other ids the linked id's whole slice at once: the hold is
     * the window to notice and revoke (unlink, undo, tombstone). Read from the binding row
     * itself; a binding with no `verified_at` is held. Read on every call.
     */
    holdHours: (): number => {
      const n = Number(opt("SLAUDE_PERSON_SLICES_HOLD_HOURS", "24"));
      return Number.isFinite(n) && n >= 0 ? n : 24;
    },
    /**
     * `SLAUDE_CREDENTIAL_POINTERS` (default `off`, slice F): record the bookkeeping pointer
     * `mcp_credentials.user_id` after a person's credential write and on login or link.
     * Off, no credential write does any extra work; `slaude domain reconcile --fill-pointers`
     * fills the pointers meanwhile. Nothing reads the pointer for a decision either way.
     */
    credentialPointers: (): boolean => {
      const raw = opt("SLAUDE_CREDENTIAL_POINTERS", "off").trim().toLowerCase();
      return raw === "on" || raw === "1" || raw === "true" || raw === "yes";
    },
  },
  box: {
    /**
     * `SLAUDE_BOX` (gateway, default `off`). `on`: a persona that names a box is
     * pinned to it and dispatched only to a node that offers a sandbox. `off`:
     * boxes are validated and stored by a sync, and nothing reads them.
     */
    enabled: (): boolean => boxFlagValue(opt("SLAUDE_BOX", "off")),
    /** `SLAUDE_BOX_DEFAULT` (gateway): the box of a persona that names none. Unset: such a persona stays unboxed. */
    defaultBox: (): string | null => {
      const v = opt("SLAUDE_BOX_DEFAULT", "").trim();
      return v ? v : null;
    },
    /**
     * `SLAUDE_BOX_UNBOXED` (gateway, default `allow`): whether an agent that
     * names a box but cannot be boxed runs unboxed (`allow`) or is refused
     * (`refuse`). Refuse is for a deployment that no longer offers tier `none`
     * to boxed agents.
     */
    unboxedFallback: (): boolean => boxUnboxedFallbackValue(opt("SLAUDE_BOX_UNBOXED", "allow")),
    /** `SLAUDE_BOX_DIR` (node, default `/var/lib/slaude-box`): images, live sessions, parked sessions, spool. */
    dir: (): string => opt("SLAUDE_BOX_DIR", "").trim() || "/var/lib/slaude-box",
    /**
     * `SLAUDE_BOXD_SOCKET` (node and supervisor, default `/run/slaude-box/boxd.sock`):
     * the box supervisor's control socket. Read only on a node whose
     * `SLAUDE_BOX_TIER` is not `none`.
     */
    boxdSocket: (): string => opt("SLAUDE_BOXD_SOCKET", "").trim() || "/run/slaude-box/boxd.sock",
    /**
     * `SLAUDE_BOX_IMAGE_BUDGET_MB` (node, default 15360): unpacked box images
     * kept on the node's disk. Above it the least recently used image that no
     * session needs is removed. 0: nothing is ever removed.
     */
    imageBudgetMb: (): number => nonNegativeInt("SLAUDE_BOX_IMAGE_BUDGET_MB", 15360),
    /**
     * `SLAUDE_BOX_REGISTRY_AUTH` (node, optional): `user:password` for the
     * registry box images are pulled from. A node secret: read by the node
     * process only, never passed to a box or to the agent's child.
     */
    registryAuth: (): string | undefined => opt("SLAUDE_BOX_REGISTRY_AUTH", "").trim() || undefined,
    /**
     * `SLAUDE_BOX_PREWARM_TIMEOUT_SEC` (node, default 120): how long a starting
     * node waits for its labels' current images before it reports ready and
     * pulls the rest on demand.
     */
    prewarmTimeoutSec: (): number => nonNegativeInt("SLAUDE_BOX_PREWARM_TIMEOUT_SEC", 120),
    /**
     * `SLAUDE_BOX_PULL_TIMEOUT_SEC` (node, default 180): how long a turn waits
     * for an image its node does not hold. Past it the turn fails with
     * BOX_IMAGE_UNAVAILABLE; it never runs unboxed.
     */
    pullTimeoutSec: (): number => Math.max(1, nonNegativeInt("SLAUDE_BOX_PULL_TIMEOUT_SEC", 180)),
    /**
     * `SLAUDE_NODE_MAX_BOXES` (node, default 8): the most sandboxes this pod runs
     * at once. A default until the density spike measures one. Checked at boot
     * against the supervisor's memory limit and the box data volume.
     */
    maxBoxes: (): number => {
      const raw = opt("SLAUDE_NODE_MAX_BOXES", "8").trim();
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) throw new Error(`SLAUDE_NODE_MAX_BOXES must be a positive integer (got '${raw}')`);
      return n;
    },
    /**
     * `SLAUDE_BOX_MEMORY_BUDGET_MB` (node, optional): memory the boxes may
     * reserve in total. Unset: 85 percent of the supervisor container's memory
     * limit, read at boot.
     */
    memoryBudgetMb: (): number | null => {
      const raw = opt("SLAUDE_BOX_MEMORY_BUDGET_MB", "").trim();
      if (!raw) return null;
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) throw new Error(`SLAUDE_BOX_MEMORY_BUDGET_MB must be a positive integer (got '${raw}')`);
      return n;
    },
    /**
     * `SLAUDE_BOX_SANDBOX_OVERHEAD_MB` (node, default 150): added to each box's
     * reserve for the sandbox's own processes. A guess until the density spike
     * measures it.
     */
    sandboxOverheadMb: (): number => nonNegativeInt("SLAUDE_BOX_SANDBOX_OVERHEAD_MB", 150),
    /**
     * `SLAUDE_BOX_PRESSURE_IDLE_SEC` (node, default 60): how long a warm session
     * must be idle before it may be parked early to make room for another.
     */
    pressureIdleSec: (): number => nonNegativeInt("SLAUDE_BOX_PRESSURE_IDLE_SEC", 60),
    /**
     * `SLAUDE_BOX_PARK_BUDGET_MB` (node, optional): disk the parked sessions'
     * local copies may hold. Unset: half of the box data volume, and never more
     * than the volume has left after the image budget and the live sessions.
     */
    parkBudgetMb: (): number | null => {
      const raw = opt("SLAUDE_BOX_PARK_BUDGET_MB", "").trim();
      if (!raw) return null;
      const n = Number(raw);
      return Number.isInteger(n) && n >= 0 ? n : null;
    },
    /**
     * `SLAUDE_BOX_TIER` (node, default `none`): the sandbox tier this node offers.
     * An unknown value is refused rather than read as `none`: a node meant to
     * sandbox must not quietly run without one.
     */
    tier: (): "none" | "bwrap" | "gvisor" => {
      const v = opt("SLAUDE_BOX_TIER", "none").trim().toLowerCase();
      if (v === "none" || v === "bwrap" || v === "gvisor") return v;
      throw new Error("SLAUDE_BOX_TIER must be one of none, bwrap, gvisor");
    },
  },
  remote: {
    /** `/remote` — run a thread's shell and file tools on the initiator's own
     *  machine over tailcat SSH. Default off; ships behind this flag. */
    enabled: () => {
      return remoteFlagValue(opt("SLAUDE_REMOTE", "0"));
    },
  },
  /** Static Prometheus labels applied to every metric, e.g.
   *  `SLAUDE_METRICS_LABELS="agent=hermes,env=prod"`. Malformed entries are
   *  silently dropped by the metrics registry. */
  metricsLabels: () => opt("SLAUDE_METRICS_LABELS", ""),
  /** Opt in to per-user turn counters (`slaude_user_turns_total`). Off by
   *  default to avoid high-cardinality blow-up in public channels. */
  metricsPerUser: () => {
    const raw = opt("SLAUDE_METRICS_PER_USER", "0").toLowerCase();
    return raw === "1" || raw === "true" || raw === "yes";
  },
  /** Fixed redirect_uri for /mcp OAuth in paste-back mode. When set, slaude does
   *  NOT bind a loopback listener — it registers this URL as the redirect, the
   *  IdP sends the browser here (an operator-hosted static page that shows the
   *  code + a "paste this back into Slack" instruction), and the initiator pastes
   *  the callback URL/code into the locked thread. Required for k8s / remote
   *  deploys where an ephemeral loopback port isn't reachable. Empty → loopback. */
  oauthRedirectUrl: () => opt("SLAUDE_OAUTH_REDIRECT_URL", ""),
  /** Public base URL the shared loopback advertises as its redirect_uri (e.g.
   *  "https://auth.example.com"). In-cluster the listener binds a
   *  private port but the IdP must redirect the user's browser to a publicly
   *  routable host fronted by an ingress; this is that host. The callbackPath is
   *  appended. Empty → the loopback falls back to http://localhost:<port>. */
  oauthPublicUrl: () => opt("SLAUDE_OAUTH_PUBLIC_URL", "").trim(),
  /** Loopback bind host for the /mcp OAuth callback. 127.0.0.1 locally; set
   *  0.0.0.0 in-container so a `docker -p` mapped port is reachable from the host. */
  oauthLoopbackHost: () => opt("SLAUDE_OAUTH_LOOPBACK_HOST", "127.0.0.1"),
  /** Inclusive port range "a-b" the container pre-maps with `-p`. Empty → ephemeral
   *  (port 0); the connect flow picks the first free port in the range otherwise. */
  oauthLoopbackPorts: (): number[] => {
    const raw = opt("SLAUDE_OAUTH_LOOPBACK_PORTS", "").trim();
    const m = raw.match(/^(\d+)-(\d+)$/);
    if (!m) return [];
    const lo = parseInt(m[1]!, 10), hi = parseInt(m[2]!, 10);
    const out: number[] = [];
    for (let p = lo; p <= hi; p++) out.push(p);
    return out;
  },
  /** Use the always-on shared loopback (one fixed port, flows demuxed by signed
   *  state) instead of a fresh ephemeral listener per connect. Lets many sessions
   *  authorize concurrently behind a single pre-mapped port. Default off. */
  oauthSharedLoopback: (): boolean => /^(1|true|yes)$/i.test(opt("SLAUDE_OAUTH_SHARED_LOOPBACK", "").trim()),
  /** Fixed port for the shared loopback callback server (default 3118 — the same
   *  port the claude CLI uses). Only meaningful when oauthSharedLoopback is on. */
  oauthSharedLoopbackPort: (): number => {
    const n = parseInt(opt("SLAUDE_OAUTH_SHARED_LOOPBACK_PORT", "3118").trim(), 10);
    return Number.isFinite(n) ? n : 3118;
  },
  /** HMAC secret signing the session id inside the OAuth `state`. Empty → a random
   *  per-process secret (fine: the shared listener lives for the process lifetime,
   *  so in-flight states stay verifiable; a restart invalidates pending flows). */
  oauthStateSecret: (): string => {
    const set = opt("SLAUDE_OAUTH_STATE_SECRET", "").trim();
    if (set) return set;
    if (!ephemeralStateSecret) ephemeralStateSecret = randomBytes(32).toString("base64url");
    return ephemeralStateSecret;
  },
};

let ephemeralStateSecret = "";
