/**
 * The Socket Mode app-level token, with optional rotation.
 *
 * A plain `xapp-` token never expires and needs none of this. A Slack app that
 * has app-level token rotation turned on (it cannot be turned off again) issues
 * an `xoxe.xapp-` access token that expires 12 hours after issue, with a
 * single-use `xoxe-1-` refresh token. Each refresh (`oauth.v2.access`,
 * `grant_type=refresh_token`, the app's client id and secret) returns a new
 * access token AND a new refresh token; the old refresh token is spent.
 *
 * Because the refresh token is single use, the pair in the environment is only
 * a seed. After the first refresh the live pair exists nowhere but here, so it
 * is written to a state file BEFORE it is used, and read back at the next boot.
 * The file records a hash of the seed it descends from: a new
 * SLACK_APP_REFRESH_TOKEN in the environment wins over an older file.
 *
 * Bolt bakes the app token into its Socket Mode client's request headers at
 * construction, so a new token is applied with a request interceptor (see
 * `interceptor`), which also refreshes first when the token is due. Slack keeps
 * the previous access token valid until its own expiry, so an open websocket is
 * not interrupted by a refresh.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const DEFAULT_API_URL = "https://slack.com/api/";
/** Slack's documented lifetime, used when a response carries no `expires_in`. */
const DEFAULT_LIFETIME_SEC = 43_200;
/** Refresh this long before expiry, or a quarter of the lifetime if that is shorter. */
const MAX_LEAD_MS = 60 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
/** Waits between attempts after a failed refresh; the last one repeats. */
const RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 300_000, 600_000];
/** setTimeout's ceiling; a longer delay fires at once. */
const MAX_TIMER_MS = 2_147_483_647;

interface StoredPair {
  v: 1;
  /** sha256 of the SLACK_APP_REFRESH_TOKEN this pair descends from. */
  seed: string;
  accessToken: string;
  refreshToken: string;
  /** Epoch ms. */
  expiresAt: number;
  /** Epoch ms: when to refresh. */
  refreshAt: number;
}

export interface AppTokenOptions {
  /** SLACK_APP_TOKEN. */
  accessToken: string;
  /** SLACK_APP_REFRESH_TOKEN. Empty or absent: a static token, nothing here runs. */
  refreshToken?: string;
  /** SLACK_CLIENT_ID and SLACK_CLIENT_SECRET of the same Slack app; required with a refresh token. */
  clientId?: string;
  clientSecret?: string;
  /** Where the live pair is kept. Must survive a restart. */
  statePath: string;
  /** Slack Web API base, ending in "/". */
  apiUrl?: string;
  fetch?: typeof fetch;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  log?: Pick<Console, "log" | "warn" | "error">;
  /** Called after each refresh attempt (metrics). */
  onRefresh?: (result: "ok" | "error", expiresAt?: number) => void;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
/** A Slack error code is lowercase words; anything else is not echoed into a log. */
const safeCode = (v: unknown) => (typeof v === "string" && /^[a-z0-9_]{1,64}$/.test(v) ? v : "unknown");

export class AppTokenSource {
  readonly rotating: boolean;
  #o: AppTokenOptions;
  #access: string;
  #refresh: string;
  #seed: string;
  /** Epoch ms; 0 while unknown (a pair straight from the environment). */
  #expiresAt = 0;
  #refreshAt = 0;
  #inFlight: Promise<boolean> | null = null;
  #timer: unknown = null;
  #failures = 0;
  #stopped = false;

  constructor(o: AppTokenOptions) {
    this.#o = o;
    this.#access = o.accessToken;
    this.#refresh = (o.refreshToken ?? "").trim();
    this.rotating = this.#refresh.length > 0;
    this.#seed = this.rotating ? sha256(this.#refresh) : "";
    if (this.rotating && (!o.clientId?.trim() || !o.clientSecret?.trim())) {
      throw new Error(
        "SLACK_APP_REFRESH_TOKEN is set, so SLACK_CLIENT_ID and SLACK_CLIENT_SECRET (the same Slack app's, under Basic Information) are required to refresh the app-level token",
      );
    }
  }

  /** The app-level access token to use now. */
  current(): string {
    return this.#access;
  }

  /** Epoch ms of the current token's expiry; 0 for a static token or before the first refresh. */
  expiresAt(): number {
    return this.#expiresAt;
  }

  /**
   * Adopt the stored pair if it descends from this environment's refresh token,
   * refresh when due, and schedule the next refresh. Call once before the
   * socket starts. Throws only when the state file cannot be written, because
   * redeeming a single-use refresh token without a place to keep its
   * replacement would leave the next boot with a dead pair.
   */
  async start(): Promise<void> {
    if (!this.rotating) return;
    this.#stopped = false;
    const stored = this.#load();
    if (stored) {
      this.#access = stored.accessToken;
      this.#refresh = stored.refreshToken;
      this.#expiresAt = stored.expiresAt;
      this.#refreshAt = stored.refreshAt;
    } else {
      this.#assertWritable();
    }
    if (this.#due()) await this.#refreshOnce();
    this.#schedule();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer !== null) (this.#o.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)))(this.#timer);
    this.#timer = null;
  }

  /** Refresh now if the token is due. Never throws: on failure the current token stays in use. */
  async ensureFresh(): Promise<void> {
    if (!this.rotating || !this.#due()) return;
    await this.#refreshOnce();
  }

  /**
   * An axios request interceptor for the Socket Mode client's WebClient (which
   * only calls apps.connections.open): refresh if due, then send the current
   * token in place of the one Bolt was constructed with.
   */
  interceptor = async <C extends { headers?: any }>(config: C): Promise<C> => {
    await this.ensureFresh();
    const value = `Bearer ${this.#access}`;
    if (config.headers && typeof config.headers.set === "function") config.headers.set("Authorization", value);
    else config.headers = { ...(config.headers ?? {}), Authorization: value };
    return config;
  };

  #now(): number {
    return (this.#o.now ?? Date.now)();
  }

  #due(): boolean {
    return this.#refreshAt === 0 || this.#now() >= this.#refreshAt;
  }

  #refreshOnce(): Promise<boolean> {
    return (this.#inFlight ??= this.#doRefresh().finally(() => {
      this.#inFlight = null;
    }));
  }

  async #doRefresh(): Promise<boolean> {
    const log = this.#o.log ?? console;
    try {
      const body = new URLSearchParams({
        client_id: this.#o.clientId!.trim(),
        client_secret: this.#o.clientSecret!.trim(),
        grant_type: "refresh_token",
        refresh_token: this.#refresh,
      });
      const res = await (this.#o.fetch ?? fetch)(`${this.#o.apiUrl ?? DEFAULT_API_URL}oauth.v2.access`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const json = (await res.json()) as Record<string, unknown>;
      if (!json || json.ok !== true) throw new RefreshRefused(safeCode(json?.error));
      const access = json.access_token;
      const refresh = json.refresh_token;
      if (typeof access !== "string" || !access || typeof refresh !== "string" || !refresh) throw new RefreshRefused("no_token_in_response");
      // A bot or user refresh token redeems fine but yields a token Socket Mode cannot use.
      if (json.token_type !== undefined && json.token_type !== "app_level") throw new RefreshRefused("not_an_app_level_token");
      const lifetimeSec = typeof json.expires_in === "number" && json.expires_in > 0 ? json.expires_in : DEFAULT_LIFETIME_SEC;
      const now = this.#now();
      const lifetimeMs = lifetimeSec * 1000;
      const next: StoredPair = {
        v: 1,
        seed: this.#seed,
        accessToken: access,
        refreshToken: refresh,
        expiresAt: now + lifetimeMs,
        refreshAt: now + lifetimeMs - Math.min(MAX_LEAD_MS, lifetimeMs / 4),
      };
      // Persist first: once redeemed, the old refresh token is spent, so the new
      // pair must be on disk before anything relies on it.
      try {
        this.#save(next);
      } catch (e) {
        log.error(
          `[slack-app-token] refreshed, but the new pair could not be written to ${this.#o.statePath}: ${(e as Error).message}. It is held in memory only: a restart before this is fixed needs a new SLACK_APP_TOKEN and SLACK_APP_REFRESH_TOKEN`,
        );
      }
      this.#access = next.accessToken;
      this.#refresh = next.refreshToken;
      this.#expiresAt = next.expiresAt;
      this.#refreshAt = next.refreshAt;
      this.#failures = 0;
      log.log(`[slack-app-token] refreshed; expires ${new Date(next.expiresAt).toISOString()}, next refresh ${new Date(next.refreshAt).toISOString()}`);
      this.#o.onRefresh?.("ok", next.expiresAt);
      return true;
    } catch (e) {
      this.#failures += 1;
      const why = e instanceof RefreshRefused ? `Slack answered ${e.code}` : `request failed (${e instanceof Error ? e.name : "error"})`;
      const expired = this.#expiresAt > 0 && this.#now() >= this.#expiresAt;
      const hint =
        e instanceof RefreshRefused
          ? "; if this repeats, create a new app-level token in the Slack app settings and set SLACK_APP_TOKEN and SLACK_APP_REFRESH_TOKEN"
          : "";
      log.error(`[slack-app-token] refresh failed: ${why}${expired ? "; the current token has expired" : ""}${hint}`);
      this.#o.onRefresh?.("error");
      return false;
    }
  }

  #schedule(): void {
    if (this.#stopped || !this.rotating) return;
    const retry = RETRY_DELAYS_MS[Math.min(Math.max(this.#failures, 1), RETRY_DELAYS_MS.length) - 1]!;
    const wait = this.#failures > 0 || this.#refreshAt === 0 ? retry : Math.max(0, this.#refreshAt - this.#now());
    const set = this.#o.setTimer ?? ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      // The refresh timer must not keep the process alive on its own.
      (t as { unref?: () => void }).unref?.();
      return t;
    });
    this.#timer = set(() => {
      this.#timer = null;
      void this.ensureFresh().finally(() => this.#schedule());
    }, Math.min(wait, MAX_TIMER_MS));
  }

  #load(): StoredPair | null {
    let raw: string;
    try {
      raw = readFileSync(this.#o.statePath, "utf8");
    } catch {
      return null;
    }
    try {
      const s = JSON.parse(raw) as Partial<StoredPair>;
      if (
        s.v === 1 &&
        s.seed === this.#seed &&
        typeof s.accessToken === "string" && s.accessToken &&
        typeof s.refreshToken === "string" && s.refreshToken &&
        typeof s.expiresAt === "number" &&
        typeof s.refreshAt === "number"
      ) {
        return s as StoredPair;
      }
    } catch {
      /* unreadable: treated as absent, the environment pair is used */
    }
    return null;
  }

  #save(pair: StoredPair): void {
    mkdirSync(dirname(this.#o.statePath), { recursive: true });
    const tmp = `${this.#o.statePath}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(pair), { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.#o.statePath);
    } catch (e) {
      try {
        unlinkSync(tmp);
      } catch {
        /* nothing to clean up */
      }
      throw e;
    }
  }

  #assertWritable(): void {
    const probe = `${this.#o.statePath}.${randomBytes(6).toString("hex")}.probe`;
    try {
      mkdirSync(dirname(this.#o.statePath), { recursive: true });
      writeFileSync(probe, "", { mode: 0o600 });
      unlinkSync(probe);
    } catch (e) {
      throw new Error(
        `SLACK_APP_REFRESH_TOKEN is set but ${this.#o.statePath} cannot be written (${(e as Error).message}). The refresh token is single use, so the refreshed pair must be kept on storage that survives a restart; set SLAUDE_SLACK_APP_TOKEN_STATE to a writable path on a persistent volume`,
      );
    }
  }
}

class RefreshRefused extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "RefreshRefused";
  }
}
