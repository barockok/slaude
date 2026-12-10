/**
 * Typed fetch wrapper for the gateway REST /v1 (spec §3, §6) — the node's only
 * path to the control plane and tool plane.
 *
 *   - `Authorization: Bearer <SLAUDE_NODE_TOKEN>` on every request.
 *   - `X-Slaude-Job` per-job JWT where the endpoint demands it (sessions,
 *     tenants, tools) — passed per call, never stored globally.
 *   - Retries with exponential backoff on network errors and 5xx; NEVER on
 *     4xx (those are contract violations or auth failures — retrying lies).
 *   - ETag cache for the tenant runtime bundle (If-None-Match / 304).
 */
import type { NodeCredential } from "../gateway/api/mcp-credentials";
import { GATE_DENIED_CODE, JOB_HEADER, LABEL_MISMATCH_CODE, NODE_UNAUTHORIZED_CODE } from "../gateway/api/auth";
import type { RuntimeBundle } from "../gateway/api/tenants";
import type { ConnectInfo } from "../remote/transport";
import { BootFailure } from "../gateway/core/failure-codes";
import { AGENT_DEFINITION_CAPABILITY, CAPABILITIES_HEADER, CHANNEL_SESSION_CAPABILITY, GUARDRAILS_CAPABILITY } from "../guardrails/capability";
import { nodeBoxCapabilities } from "../box/capability";
import { env } from "../config/env";
import type { PluginReport } from "../config/plugin-inventory";

export interface NodeClientOpts {
  /** Gateway base URL (SLAUDE_GATEWAY_URL), e.g. http://gateway:8080 */
  baseUrl?: string;
  /** Static bearer (SLAUDE_NODE_TOKEN). */
  token?: string;
  /** Retry attempts for 5xx/network (total tries = attempts). Default 3. */
  attempts?: number;
  /** Base backoff delay in ms (doubles per retry). Default 250. */
  baseDelayMs?: number;
  /** Injectable fetch (tests). */
  fetchImpl?: typeof fetch;
  /** Bound on one memory call, body included. Default MEMORY_TIMEOUT_MS. */
  memoryTimeoutMs?: number;
}

/** A memory call waits at most this long; longer than the gateway's own bound
 *  on the brain (GATEWAY_MEMORY_TIMEOUT_MS), so the gateway answers first. */
export const MEMORY_TIMEOUT_MS = 3000;
/** Bound on one skill-check budget call (it runs after the turn, off its path). */
export const BACKGROUND_TIMEOUT_MS = 10_000;

/** A memory call gave up at its bound. */
export class MemoryTimeoutError extends Error {
  override name = "MemoryTimeoutError";
  constructor(op: string, ms: number) {
    super(`memory ${op} timed out after ${ms}ms`);
  }
}

/** Session row view served by GET /v1/sessions/:id. */
export interface SessionView {
  id: string;
  model: string;
  working_dir: string;
  permission_mode: string;
  persona_id: string;
  engaged: number;
  claude_started: number;
  status: string;
  title: string | null;
  slack_team_id: string | null;
  slack_channel_id: string | null;
  slack_thread_ts: string | null;
  /** Absent from an older gateway's response. */
  slack_app_id?: string | null;
  created_at: number;
  updated_at: number;
}

export interface PendingView {
  status: string;
  payload: unknown;
  resolvedBy: string | null;
}

/** MCP-shaped tool-plane result. */
export interface ToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

export class NodeApiError extends Error {
  constructor(
    public status: number,
    public body: string,
    message?: string,
  ) {
    super(message ?? `gateway /v1 request failed: ${status} ${body.slice(0, 300)}`);
  }
}

export function labelMismatchBoot(e: unknown): BootFailure {
  return new BootFailure("LABEL_MISMATCH", "the gateway refused this node for this agent (label gate)", { cause: e });
}

/** A getRuntime failure as a typed boot failure: the gateway's 503 says
 *  whether it is transient; a network error or another 5xx is; a 4xx is not. */
export function bundleFetchFailure(e: unknown): BootFailure {
  // A gate 403 on the bundle: this node may not serve the agent (node labels
  // spec §4.6). Never transient; the gateway re-dispatches the turn once.
  if (e instanceof GateDenied) return labelMismatchBoot(e);
  let transient = true;
  if (e instanceof NodeApiError) {
    const code = (() => {
      try {
        return (JSON.parse(e.body) as { code?: unknown }).code;
      } catch {
        return undefined;
      }
    })();
    if (code === "GUARDRAILS_UNAVAILABLE" || code === "GUARDRAILS_UNSUPPORTED" || code === "SHARED_ENV_UNSUPPORTED" || code === "BOX_UNAVAILABLE" || code === "BOX_NOT_BOXABLE") {
      return new BootFailure(code, `the gateway refused the runtime bundle: ${code}`, { cause: e, transient: false });
    }
    if (e.status === 503) {
      try {
        transient = (JSON.parse(e.body) as { transient?: unknown }).transient === true;
      } catch {
        transient = true;
      }
    } else {
      transient = e.status >= 500;
    }
  }
  return new BootFailure("PROVIDER_CREDENTIALS_UNAVAILABLE", "runtime bundle fetch failed", { cause: e, transient });
}

/**
 * The gateway's label gate refused this node (node labels spec §4.3): the
 * node's credential does not carry the job's label. Typed so the worker can
 * fail the job instead of retrying it; the client never retries it.
 */
export class GateDenied extends NodeApiError {
  constructor(body: string) {
    super(403, body, "the gateway refused this node for this agent (label gate)");
  }
}

/** The verified identity GET /v1/node/whoami returns. */
export interface NodeWhoami {
  id: string;
  labels: string[];
  legacy: boolean;
  /** Null for the legacy identity (it does not expire). */
  expiresInSec: number | null;
}

function bodyCode(body: string): unknown {
  try {
    return (JSON.parse(body) as { code?: unknown }).code;
  } catch {
    return undefined;
  }
}

function isGateDenied(status: number, body: string): boolean {
  return status === 403 && bodyCode(body) === GATE_DENIED_CODE;
}

/** The text an older gateway's node-auth 401 carries, before it had a code. */
const NODE_UNAUTHORIZED_TEXT = "invalid or missing bearer token";

/**
 * A 401 for the NODE's own credential (revoked or expired), as opposed to a
 * job token the gateway would not accept: the typed code, or the fixed text
 * an older gateway sends.
 */
export function isNodeUnauthorized(status: number, body: string): boolean {
  if (status !== 401) return false;
  if (bodyCode(body) === NODE_UNAUTHORIZED_CODE) return true;
  try {
    return (JSON.parse(body) as { error?: unknown }).error === NODE_UNAUTHORIZED_TEXT;
  } catch {
    return false;
  }
}

/** A token refresh refused because the persona's label changed (409). */
export function isLabelMismatch(status: number, body: string): boolean {
  return status === 409 && bodyCode(body) === LABEL_MISMATCH_CODE;
}

/** Observers of refusals, so the worker can act on the session or the node. */
export interface NodeClientHooks {
  /** A label-gate 403 on a request carrying this job token. */
  onGateDenied?: (jobToken: string | undefined) => void;
  /** A 401 for the node's own credential. */
  onNodeUnauthorized?: () => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class NodeClient {
  #base: string;
  #token: string;
  #attempts: number;
  #baseDelayMs: number;
  #fetch: typeof fetch;
  #memoryTimeoutMs: number;
  /** `tenantId\0personaId` → cached runtime bundle + its ETag. The bundle is
   *  per persona, so caching on the tenant alone handed every session on this
   *  node whichever persona was fetched first. The NUL separator cannot appear
   *  in either identifier, so no pair can collide on one key. */
  #runtimeCache = new Map<string, { etag: string; bundle: RuntimeBundle }>();
  #hooks: NodeClientHooks = {};

  static runtimeKey(tenantId: string, personaId: string): string {
    return `${tenantId}\u0000${personaId}`;
  }

  constructor(opts: NodeClientOpts = {}) {
    this.#base = (opts.baseUrl ?? process.env.SLAUDE_GATEWAY_URL ?? "http://localhost:8080").replace(/\/+$/, "");
    this.#token = opts.token ?? process.env.SLAUDE_NODE_TOKEN ?? "";
    this.#attempts = Math.max(1, opts.attempts ?? 3);
    this.#baseDelayMs = opts.baseDelayMs ?? 250;
    this.#fetch = opts.fetchImpl ?? fetch;
    this.#memoryTimeoutMs = opts.memoryTimeoutMs ?? MEMORY_TIMEOUT_MS;
  }

  /** Install refusal observers (the node worker). Replaces any earlier set. */
  setHooks(hooks: NodeClientHooks): void {
    this.#hooks = hooks;
  }

  /** Tell the observers about a refusal; never throws. */
  async #observe(res: Response, jobToken: string | undefined): Promise<void> {
    if (res.status !== 401 && res.status !== 403) return;
    if (!this.#hooks.onGateDenied && !this.#hooks.onNodeUnauthorized) return;
    try {
      const body = await res.clone().text();
      if (isGateDenied(res.status, body)) this.#hooks.onGateDenied?.(jobToken);
      else if (isNodeUnauthorized(res.status, body)) this.#hooks.onNodeUnauthorized?.();
    } catch {
      /* an observer must never break the request */
    }
  }

  /** Low-level request with bearer + optional job token + retry policy. */
  async request(
    path: string,
    o: { method?: string; body?: unknown; jobToken?: string; headers?: Record<string, string>; retry?: boolean; signal?: AbortSignal; noTimeout?: boolean } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.#token}`,
      ...(o.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(o.jobToken ? { [JOB_HEADER]: o.jobToken } : {}),
      ...(o.headers ?? {}),
    };
    const retry = o.retry ?? true;
    let lastErr: unknown;
    for (let attempt = 0; attempt < this.#attempts; attempt++) {
      if (attempt > 0) await sleep(this.#baseDelayMs * 2 ** (attempt - 1));
      try {
        const res = await this.#fetch(`${this.#base}${path}`, {
          method: o.method ?? "GET",
          headers,
          ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
          ...(o.signal ? { signal: o.signal } : {}),
          // Bun's own fetch limit (300 s), not part of RequestInit's type.
          ...(o.noTimeout ? ({ timeout: false } as RequestInit) : {}),
        });
        // 5xx: transient server trouble — retry. Everything else returns.
        if (res.status >= 500 && retry && attempt < this.#attempts - 1) {
          lastErr = new NodeApiError(res.status, await res.text().catch(() => ""));
          continue;
        }
        await this.#observe(res, o.jobToken);
        return res;
      } catch (e) {
        // Network-level failure (gateway restarting, DNS, conn refused).
        lastErr = e;
        if (!retry || attempt === this.#attempts - 1) throw e;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  async #json<T>(res: Response): Promise<T> {
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      if (isGateDenied(res.status, body)) throw new GateDenied(body);
      throw new NodeApiError(res.status, body);
    }
    return (await res.json()) as T;
  }

  /**
   * The node's verified identity. No retry here: the boot handshake owns its
   * backoff (it must retry network errors but exit on a 401).
   */
  async whoami(): Promise<NodeWhoami> {
    const res = await this.request("/v1/node/whoami", { retry: false });
    return this.#json<NodeWhoami>(res);
  }

  /**
   * Send this process's plugin report (design: plugin inventory). "unsupported":
   * a gateway that predates the route (404); "too-large": the gateway's 413;
   * "duplicate": it already holds a report for this process (409, first wins);
   * "too-many": this credential is at its row cap (429).
   * Node-authenticated: the gateway takes the node id and labels from the
   * credential. Transient failures throw after the usual retries.
   */
  async putPlugins(report: PluginReport): Promise<"ok" | "unsupported" | "too-large" | "duplicate" | "too-many"> {
    const res = await this.request("/v1/node/plugins", { method: "PUT", body: report, signal: AbortSignal.timeout(BACKGROUND_TIMEOUT_MS) });
    if (res.status === 404) return "unsupported";
    if (res.status === 413) return "too-large";
    if (res.status === 409) return "duplicate";
    if (res.status === 429) return "too-many";
    await this.#json<unknown>(res);
    return "ok";
  }

  /**
   * The box images this node's labels need: the current version of each box a
   * persona of those labels names, and the older digests recent sessions are
   * pinned to. Node-authenticated. Null: a gateway that predates the route
   * (404). Transient failures throw after the usual retries.
   */
  async getBoxes(tenantId = "default"): Promise<Array<{ name: string; image: string; digest: string; current: boolean }> | null> {
    const res = await this.request(`/v1/node/boxes?tenant=${encodeURIComponent(tenantId)}`, { signal: AbortSignal.timeout(BACKGROUND_TIMEOUT_MS) });
    if (res.status === 404) return null;
    const body = await this.#json<{ boxes?: unknown }>(res);
    if (!Array.isArray(body.boxes)) return [];
    // What the gateway sends is checked before it names anything on disk.
    return body.boxes.flatMap((b) => {
      const x = b as { name?: unknown; image?: unknown; digest?: unknown; current?: unknown };
      return typeof x.name === "string" && typeof x.image === "string" && typeof x.digest === "string" && /^sha256:[a-f0-9]{64}$/.test(x.digest) && x.image.endsWith(`@${x.digest}`)
        ? [{ name: x.name, image: x.image, digest: x.digest, current: x.current === true }]
        : [];
    });
  }

  async getSession(id: string, jobToken: string): Promise<SessionView | null> {
    const res = await this.request(`/v1/sessions/${id}`, { jobToken });
    if (res.status === 404) return null;
    return this.#json<SessionView>(res);
  }

  async patchSession(
    id: string,
    patch: { claude_started?: boolean | 0 | 1; model?: string; permission_mode?: string; status?: string },
    jobToken: string,
  ): Promise<SessionView> {
    const res = await this.request(`/v1/sessions/${id}`, { method: "PATCH", body: patch, jobToken });
    return this.#json<SessionView>(res);
  }

  /**
   * Tenant runtime bundle with node-side ETag cache: sends If-None-Match, a
   * 304 serves the cached copy. `bust()` drops a tenant's cache (reload
   * pub/sub, spec §3 "Direction").
   */
  async getRuntime(tenantId: string, personaId: string, jobToken: string): Promise<RuntimeBundle> {
    const key = NodeClient.runtimeKey(tenantId, personaId);
    const cached = this.#runtimeCache.get(key);
    const res = await this.request(
      `/v1/tenants/${encodeURIComponent(tenantId)}/personas/${encodeURIComponent(personaId)}/runtime`,
      // The capability header: the gateway refuses an agent with enforced
      // owner guardrails to a node that does not send it.
      { jobToken, headers: { [CAPABILITIES_HEADER]: [GUARDRAILS_CAPABILITY, AGENT_DEFINITION_CAPABILITY, CHANNEL_SESSION_CAPABILITY, ...nodeBoxCapabilities(env.box.tier())].join(","), ...(cached ? { "if-none-match": cached.etag } : {}) } },
    );
    if (res.status === 304 && cached) return cached.bundle;
    const bundle = await this.#json<RuntimeBundle>(res);
    const etag = res.headers.get("etag");
    if (etag) this.#runtimeCache.set(key, { etag, bundle });
    return bundle;
  }

  /**
   * The MCP access tokens for this turn's owner. The gateway decides the owner
   * from the job token's signed runAs claim; nothing here names one.
   *
   * Deliberately uncached, unlike the runtime bundle: a credential that changed
   * is exactly what must not be served stale.
   */
  async getMcpCredentials(tenantId: string, jobToken: string): Promise<Record<string, NodeCredential>> {
    const res = await this.request(`/v1/tenants/${encodeURIComponent(tenantId)}/mcp-credentials`, { jobToken });
    const body = await this.#json<{ entries?: Record<string, NodeCredential> }>(res);
    return body.entries ?? {};
  }

  /** The runAs user's SSH key for a remote-mode turn (never cached on disk). */
  async getRemoteKey(tenantId: string, jobToken: string): Promise<string> {
    const res = await this.request(`/v1/tenants/${encodeURIComponent(tenantId)}/remote-key`, { jobToken });
    const body = await this.#json<{ privateKey?: string }>(res);
    if (!body.privateKey) throw new NodeApiError(502, "", "gateway returned no remote key");
    return body.privateKey;
  }

  /** How to reach the turn's environment: transport + key (never cached on disk). */
  async getRemoteEnv(tenantId: string, jobToken: string): Promise<ConnectInfo> {
    const res = await this.request(`/v1/tenants/${encodeURIComponent(tenantId)}/remote-env`, { jobToken });
    const body = await this.#json<Partial<ConnectInfo>>(res);
    if (!body.transport || !body.privateKey) throw new NodeApiError(502, "", "gateway returned no environment");
    return { transport: body.transport, privateKey: body.privateKey };
  }

  /**
   * Ask the gateway to refresh one server's credential for this turn's owner.
   * Sends the server key and a SHA-256 of the token that failed, never a token.
   * Returns the new access-token projection; "reconnect" when the grant is
   * unusable and the owner must reconnect (409); null when the gateway knows no
   * such credential (404). A transient failure throws.
   */
  async refreshMcpCredential(
    tenantId: string,
    jobToken: string,
    serverKey: string,
    failedAccessTokenHash: string,
  ): Promise<NodeCredential | "reconnect" | null> {
    const res = await this.request(`/v1/tenants/${encodeURIComponent(tenantId)}/mcp-credentials/refresh`, {
      method: "POST",
      body: { serverKey, failedAccessTokenHash },
      jobToken,
    });
    if (res.status === 409) return "reconnect";
    if (res.status === 404) return null;
    const body = await this.#json<{ entry: NodeCredential }>(res);
    return body.entry;
  }

  /** Drop a cached bundle. Omitting the persona drops every persona of that
   *  tenant, which is what a tenant-scoped reload signal means. */
  bustRuntime(tenantId: string, personaId?: string): void {
    if (personaId !== undefined) {
      this.#runtimeCache.delete(NodeClient.runtimeKey(tenantId, personaId));
      return;
    }
    const prefix = `${tenantId}\u0000`;
    for (const key of [...this.#runtimeCache.keys()]) {
      if (key.startsWith(prefix)) this.#runtimeCache.delete(key);
    }
  }

  /**
   * One long-poll leg on a pending gate. Returns the settled view, or
   * "timeout" (204 — poll again), or "notfound". No retry wrapper: the
   * long-poll IS the retry loop, and a network error should surface to the
   * caller's loop rather than double-wait.
   */
  /** Cancel a poll row this session opened (an owner card the node stopped waiting on). Best effort: never throws. */
  async cancelPending(id: string, jobToken: string): Promise<void> {
    try {
      await this.request(`/v1/pending/${id}`, { method: "DELETE", jobToken, retry: false });
    } catch {
      /* the row expires at its own deadline anyway */
    }
  }

  async getPending(id: string, jobToken?: string): Promise<PendingView | "timeout" | "notfound"> {
    // The job token binds the poll to this turn's session (node labels spec
    // §4.4); only a legacy node may poll without one, and only for a while.
    const res = await this.request(`/v1/pending/${id}`, { retry: false, ...(jobToken ? { jobToken } : {}) });
    if (res.status === 204) return "timeout";
    if (res.status === 404) return "notfound";
    return this.#json<PendingView>(res);
  }

  /**
   * Tool-plane call. Returns the MCP-shaped result verbatim on 200. A 404
   * (unknown tool / not mounted on this deployment) is folded into an
   * MCP-shaped isError result so shim handlers can hand it to the model
   * as-is; other non-200s throw.
   *
   * Sent once, with no time limit but the turn's own abort: a call can wait
   * minutes behind an approval card, whose expiry answers it. A resend would
   * post a second card and lose the answer to the first, and the gateway may
   * already have acted on the call.
   */
  async postTool(server: string, tool: string, body: unknown, jobToken: string, signal?: AbortSignal): Promise<ToolResult> {
    const res = await this.request(`/v1/tools/${server}/${tool}`, {
      method: "POST",
      body,
      jobToken,
      retry: false,
      noTimeout: true,
      ...(signal ? { signal } : {}),
    });
    if (res.status === 404) {
      const text = await res.text().catch(() => "");
      return { content: [{ type: "text", text: `tool unavailable: ${text.slice(0, 200)}` }], isError: true };
    }
    return this.#json<ToolResult>(res);
  }

  /**
   * The first half of a direct upload (surface/upload_begin): the gateway asks
   * Slack for a presigned URL for a file of this name and size. `unavailable`
   * says the gateway cannot serve it: "old-gateway" (it predates the tool) or
   * "no-capability" (it has the tool but this surface cannot upload); the caller
   * falls back to the path call. Any other refusal (too large, rate limit, a
   * Slack error) is `error`, text for the agent. The URL and handle returned are
   * credentials for one file: never log them.
   */
  async uploadBegin(
    a: { filename: string; size: number; alt_text?: string },
    jobToken: string,
    signal?: AbortSignal,
  ): Promise<
    | { ok: true; uploadUrl: string; fileId: string; handle: string }
    | { ok: false; unavailable?: "old-gateway" | "no-capability"; error: string }
  > {
    const r = await this.postTool("surface", "upload_begin", a, jobToken, signal);
    const t = r.content[0]?.text ?? "";
    if (r.isError) {
      if (t.startsWith("tool unavailable:")) {
        return { ok: false, unavailable: t.includes("not mounted") ? "no-capability" : "old-gateway", error: "upload is not available on this gateway" };
      }
      return { ok: false, error: t };
    }
    try {
      const b = JSON.parse(t) as { uploadUrl?: unknown; fileId?: unknown; handle?: unknown };
      if (typeof b.uploadUrl === "string" && typeof b.fileId === "string" && typeof b.handle === "string") {
        return { ok: true, uploadUrl: b.uploadUrl, fileId: b.fileId, handle: b.handle };
      }
    } catch { /* falls through */ }
    return { ok: false, error: "upload failed: the gateway's answer to upload_begin was not understood" };
  }

  /**
   * The second half (surface/upload_complete). Sent once, no time limit but the
   * turn's abort: a held caption waits for an approver here. Returns the
   * gateway's tool result (an isError result carries text for the agent).
   */
  async uploadComplete(
    a: { handle: string; title?: string; initial_comment?: string },
    jobToken: string,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    return this.postTool("surface", "upload_complete", a, jobToken, signal);
  }

  /**
   * The MCP bridge (WS-C §4.2): relay one `tools/list` or `tools/call` for a
   * bridged server to the gateway, which is the MCP client to the real server.
   * The body and the answer are relayed unchanged. A call is never retried (a
   * tool may not be idempotent); a list is. `signal` aborts the request, which
   * the gateway propagates to the upstream. Throws GateDenied on the label
   * gate's 403 and NodeApiError on any other non-200.
   */
  async postMcpx(
    server: string,
    op: "list" | "call",
    body: Record<string, unknown>,
    jobToken: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const res = await this.request(`/v1/tools/mcpx/${encodeURIComponent(server)}/${op}`, {
      method: "POST",
      body,
      jobToken,
      retry: op === "list",
      ...(signal ? { signal } : {}),
    });
    return this.#json<Record<string, unknown>>(res);
  }

  /**
   * Episodic memory, served by the gateway (POST /v1/tools/memory/<op>). The
   * gateway takes the session, persona and scope from the job token; the body
   * carries only the turn's text. "unsupported" = a gateway that predates the
   * route (404). Other non-200s throw.
   */
  async memoryPrefetch(jobToken: string): Promise<string | null | "unsupported"> {
    return this.#memoryCall("prefetch", {}, jobToken, async (res) => {
      const body = await this.#json<{ block?: string | null }>(res);
      return typeof body.block === "string" ? body.block : null;
    });
  }

  async memorySync(turn: { user: string; assistant: string }, jobToken: string): Promise<"ok" | "unsupported"> {
    return this.#memoryCall("sync", turn, jobToken, async (res) => {
      await this.#json<unknown>(res);
      return "ok" as const;
    });
  }

  /**
   * One bounded attempt: memory sits on the turn's boot path, so a hung
   * gateway (or a socket that accepts and never answers) must cost at most
   * `memoryTimeoutMs`, and a 5xx is not worth retrying. The whole exchange,
   * body included, is raced against the bound, so a fetch that ignores the
   * abort signal still gives up.
   */
  async #memoryCall<T>(op: "prefetch" | "sync", body: unknown, jobToken: string, read: (res: Response) => Promise<T>): Promise<T | "unsupported"> {
    const ms = this.#memoryTimeoutMs;
    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ac.abort();
        reject(new MemoryTimeoutError(op, ms));
      }, ms);
    });
    const exchange = (async () => {
      const res = await this.#fetch(`${this.#base}/v1/tools/memory/${op}`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.#token}`, "content-type": "application/json", [JOB_HEADER]: jobToken },
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      if (res.status === 404) return "unsupported" as const;
      return read(res);
    })();
    exchange.catch(() => {}); // the loser of the race must not surface as unhandled
    try {
      return await Promise.race([exchange, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The post-turn skill check's budget run (POST /v1/background/skill-check/
   * start|finish). The gateway takes persona, session and scope from the job
   * token and prices the usage itself. A 404 (a gateway that predates the
   * routes) and every other non-200 throw: the caller fails closed. `start` is
   * never retried (a retried start could open a second run); `finish` is, and
   * a 409 on a retry counts as recorded. Each attempt is bounded by
   * BACKGROUND_TIMEOUT_MS.
   */
  async skillCheckStart(jobToken: string, reportedModel?: string): Promise<{ ok: boolean; runId?: string }> {
    const res = await this.request("/v1/background/skill-check/start", {
      method: "POST",
      body: reportedModel ? { model: reportedModel } : {},
      jobToken,
      retry: false,
      signal: AbortSignal.timeout(BACKGROUND_TIMEOUT_MS),
    });
    const b = await this.#json<{ ok?: unknown; runId?: unknown }>(res);
    return b.ok === true && typeof b.runId === "string" ? { ok: true, runId: b.runId } : { ok: false };
  }

  /** Finish the job's own background-turn run (POST /v1/background/turn/finish), retried as skillCheckFinish. */
  turnFinish(
    body: { runId: string; outcome: "ok" | "error" | "stopped-budget"; usage: Record<string, { input: number; output: number; cache_read: number; cache_write: number }>; stats?: { turns?: number; durationMs?: number; cap?: "usd" | "turns" | "minutes" } },
    jobToken: string,
  ): Promise<void> {
    return this.skillCheckFinish(body, jobToken, "/v1/background/turn/finish");
  }

  async skillCheckFinish(
    body: { runId: string; skills?: string[]; outcome: "ok" | "error" | "stopped-budget"; stats?: { turns?: number; durationMs?: number; cap?: "usd" | "turns" | "minutes" }; usage: Record<string, { input: number; output: number; cache_read: number; cache_write: number }> },
    jobToken: string,
    path = "/v1/background/skill-check/finish",
  ): Promise<void> {
    // Retried here, not by request(): a retry whose earlier attempt did land
    // (a timeout or 5xx after the gateway wrote the row) gets a 409, which
    // then means "already recorded", not a failure.
    let lastErr: unknown;
    for (let attempt = 0; attempt < this.#attempts; attempt++) {
      if (attempt > 0) await sleep(this.#baseDelayMs * 2 ** (attempt - 1));
      let res: Response;
      try {
        res = await this.request(path, {
          method: "POST",
          body,
          jobToken,
          retry: false,
          signal: AbortSignal.timeout(BACKGROUND_TIMEOUT_MS),
        });
      } catch (e) {
        lastErr = e;
        continue;
      }
      if (res.status >= 500) {
        lastErr = new NodeApiError(res.status, await res.text().catch(() => ""));
        continue;
      }
      if (res.status === 409 && attempt > 0) return;
      await this.#json<unknown>(res);
      return;
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  /**
   * One use of a skill (POST /v1/background/skill-usage), counted for the job
   * token persona's agent. Not retried (a retry could count a use twice);
   * bounded by BACKGROUND_TIMEOUT_MS. A non-200 throws.
   */
  async skillUsage(skill: string, jobToken: string): Promise<void> {
    const res = await this.request("/v1/background/skill-usage", {
      method: "POST",
      body: { skill },
      jobToken,
      retry: false,
      signal: AbortSignal.timeout(BACKGROUND_TIMEOUT_MS),
    });
    await this.#json<unknown>(res);
  }

  /**
   * Exchange a job's (possibly aging or freshly-expired) token for a new one
   * with identical claims and a full TTL. The original token authenticates
   * the exchange; the gateway enforces the grace window and job binding.
   */
  async refreshJobToken(jobId: string, currentToken: string): Promise<string> {
    return (await this.refreshJobTokenWithIdentity(jobId, currentToken)).jobToken;
  }

  /** As refreshJobToken, plus the thread's identity as of now when the gateway
   *  reports it (absent from an older gateway, or when it could not compute it). */
  async refreshJobTokenWithIdentity(jobId: string, currentToken: string): Promise<{ jobToken: string; identity?: unknown }> {
    const res = await this.request(`/v1/jobs/${jobId}/token-refresh`, { method: "POST", jobToken: currentToken });
    const body = await this.#json<{ jobToken: string; identity?: unknown }>(res);
    return body.identity === undefined ? { jobToken: body.jobToken } : { jobToken: body.jobToken, identity: body.identity };
  }

  /**
   * Re-mint the token of a job that waited past the refresh grace (node labels
   * spec §4.4). Presents the job's own token and the queue it was claimed from;
   * the gateway checks the job is still queued and under its maximum age.
   */
  async reissueJobToken(jobId: string, queue: string, jobToken: string): Promise<string> {
    const res = await this.request(`/v1/jobs/${jobId}/token-reissue`, { method: "POST", body: { queue }, jobToken });
    const body = await this.#json<{ jobToken: string }>(res);
    return body.jobToken;
  }

  async ackJob(jobId: string, detail: Record<string, unknown> = {}): Promise<void> {
    await this.request(`/v1/jobs/${jobId}/ack`, { method: "POST", body: detail }).catch(() => {});
  }

  async failJob(jobId: string, detail: Record<string, unknown> = {}): Promise<void> {
    await this.request(`/v1/jobs/${jobId}/fail`, { method: "POST", body: detail }).catch(() => {});
  }
}
