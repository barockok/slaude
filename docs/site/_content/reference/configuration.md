# Configuration & SOUL

> Every variable, file, and manifest slaude reads at boot — with types, defaults, and copy-paste examples. One page to go from zero env to a validated deploy.

This page is the single source of truth for runtime configuration. It mirrors `src/config/env.ts`, `src/config/home.ts`, `src/soul/*`, and `src/cli/validate.ts` — if code and this page disagree, code wins and this page has a bug.

On this page:

- [Slack tokens & app setup](#slack)
- [Anthropic auth & model selection](#anthropic)
- [Runtime environment variables](#runtime-env)
- [Filesystem layout — SLAUDE_HOME](#filesystem)
- [Connect broker](#connect-broker)
- [Persona definition — agent.yaml](#soul)
- [Dependency manifests — slaude.json & slaude.lock](#manifests)
- [External MCP — .mcp.json](#external-mcp)
- [Validation — bun run validate-soul](#validation)

---

## Slack <a id="slack"></a>

slaude speaks to Slack exclusively through **Socket Mode** (no public HTTP endpoint). Two tokens and one app-level scope make that work.

### Tokens

| Name | Required | Example | Where it comes from |
|------|----------|---------|---------------------|
| `SLACK_BOT_TOKEN` | Yes | `xoxb-…` | **OAuth & Permissions → Install to workspace → Bot User OAuth Token**. Reinstall whenever `manifest.json` scopes change. |
| `SLACK_APP_TOKEN` | Yes | `xapp-…` | **Basic Information → App-Level Tokens → Generate** with scope `connections:write`. This is the Socket Mode pipe. |
| `SLACK_APP_REFRESH_TOKEN` | No | `xoxe-1-…` | Only for a Slack app with app-level token rotation turned on: the refresh token shown once, next to the `xoxe.xapp-…` access token, when the app-level token is created. See [Rotating app-level tokens](#rotating-app-level-tokens). |
| `SLACK_USER_TOKEN` | No | `xoxp-…` | Optional user token for presence (`users.profile.set`) and — only when `SLACK_POST_AS_USER=true` — posting as your real Slack user instead of the bot. |

> **Callout — Do not commit tokens.** `.env` and `~/.slaude/.env` are gitignored. If a token appears in `git diff --cached`, `git reset` immediately and rotate it in Slack. Treat `xoxb`/`xapp`/`xoxp` with the same care as `sk-ant`.

### Socket Mode & required scopes

slaude is Socket Mode-only. The manifest at `src/cli/manifest.ts` declares these bot scopes — install will fail if any are missing:

```json
{
  "oauth_config": {
    "scopes": {
      "bot": [
        "app_mentions:read",
        "canvases:write",
        "channels:history",
        "channels:manage",
        "channels:read",
        "chat:write",
        "chat:write.public",
        "files:read",
        "files:write",
        "groups:history",
        "groups:read",
        "groups:write",
        "im:history",
        "im:read",
        "im:write",
        "mpim:history",
        "mpim:read",
        "mpim:write",
        "pins:write",
        "reactions:read",
        "reactions:write",
        "users:read",
        "assistant:write"
      ],
      "user": ["users.profile:write"]
    }
  },
  "settings": {
    "socket_mode_enabled": true,
    "interactivity": { "is_enabled": true },
    "event_subscriptions": {
      "bot_events": [
        "app_mention",
        "assistant_thread_started",
        "message.channels",
        "message.groups",
        "message.im",
        "message.mpim"
      ]
    },
    "org_deploy_enabled": false
  }
}
```

### App-level scopes & setup checklist

| Scope | Where | Why slaude needs it |
|-------|-------|---------------------|
| `connections:write` | **App-Level Token** (`xapp-…`) | Opens the Socket Mode websocket. Without it Bolt never connects. |
| `assistant:write` | **Bot scopes** | Unlocks `assistant.threads.setStatus` — the animated "thinking…" / "running tool…" indicator next to the bot name. |
| `channels:history`, `groups:history`, `im:history`, `mpim:history` | Bot scopes | Read thread history; required for `SLACK_POST_AS_USER=true` reads as well. |

**Setup checklist (api.slack.com/apps):**

1. `bun run manifest > manifest.json` → **Create New App → From manifest** → paste.
2. **Basic Information → App-Level Tokens** → create token → enable `connections:write` → copy `xapp-…` as `SLACK_APP_TOKEN`.
3. **OAuth & Permissions → Install to workspace** → copy `xoxb-…` as `SLACK_BOT_TOKEN`. Reinstall after any manifest change.
4. **Agents & AI Apps** → enable assistant view (unlocks status indicator, requires `assistant:write`).
5. **Socket Mode** → enable (must be on; no HTTP Events URL needed).

### Agents & AI status

When `assistant:write` is granted, slaude calls `assistant.threads.setStatus` to show live status in the thread header: `is thinking…`, `running Read …`, `writing file …`. No extra env needed — if the scope is missing the call is silently skipped and threads still work, just without the animation.

### Optional — post as the real user

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `SLACK_USER_TOKEN` | No | `""` | `xoxp-…` user token for `users.profile.set` and optional post-as-user. |
| `SLACK_POST_AS_USER` | No | `false` | When `true` **and** `SLACK_USER_TOKEN` is set, the agent posts/edits/reacts/uploads as the real Slack user account instead of the bot. App-bound interactivity (Approve/Deny gate buttons) always stays on the bot token. Accepts `true` case-insensitively; anything else is `false`. |

> **Security note for `SLACK_POST_AS_USER`** — reads also route through the user token in this mode, so the `xoxp` must carry both write scopes (`chat:write`, `reactions:write`, `files:write`, plus `canvases:write`, `pins:write`, `channels:manage` and `groups:write` for the Canvas, pin and topic tools) and read scopes (`channels:history`, `groups:history`, `im:history`, `users:read`, and `search:read` for `search_messages`). The agent's read reach equals the human account's (private channels and DMs included). Only enable for accounts whose full scope you are comfortable exposing to tool use.

```bash
# .env — bot-only (default, recommended)
SLACK_BOT_TOKEN=xoxb-1234567890-XXXXXXXXXXXX
SLACK_APP_TOKEN=xapp-1-A111-abc123def456

# .env — post as your real Slack user (opt-in)
SLACK_USER_TOKEN=xoxp-1234567890-XXXXXXXXXXXX
SLACK_POST_AS_USER=true
```

---

## Anthropic auth & model selection <a id="anthropic"></a>

slaude talks to any **Anthropic-compatible Messages API**. That includes `api.anthropic.com`, OpenRouter, Z.ai, or a self-hosted gateway — same wire format, different base URL.

### Auth modes — pick one

| Mode | Env vars | When to use | What slaude sends |
|------|----------|-------------|-------------------|
| **(a) API key** | `ANTHROPIC_API_KEY` + optional `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN` | Metered API credits; any compatible gateway | `x-api-key: sk-ant-…` (or `Authorization: Bearer <ANTHROPIC_AUTH_TOKEN>` for gateways that prefer bearer) |
| **(b) Claude subscription OAuth** | `CLAUDE_CODE_OAUTH_TOKEN` | Run on your Claude Pro/Max subscription instead of metered credits | `Authorization: Bearer sk-ant-oat01-…` + `anthropic-beta: oauth-2025-04-20` |

Rules:

- **API key wins when both are set.** Explicit `ANTHROPIC_API_KEY` beats `CLAUDE_CODE_OAUTH_TOKEN`.
- **`ANTHROPIC_AUTH_TOKEN`** — alternative bearer token for gateways that expect `Authorization: Bearer` instead of `x-api-key`. Rarely needed; `ANTHROPIC_API_KEY` covers Anthropic and most gateways.
- **Generate the OAuth token:** on a machine already logged into Claude Code, run `claude setup-token`, paste the `sk-ant-oat01-…` value into slaude's env. Both the SDK child and the soul extractor (`src/soul/extract.ts`) auto-detect it.

```bash
# Gateway matrix — same .env shape for every provider
# Anthropic direct (default base URL)
ANTHROPIC_API_KEY=sk-ant-...

# OpenRouter / Z.ai / self-hosted — point the base URL, pin a provider-qualified model (required)
ANTHROPIC_BASE_URL=https://openrouter.ai/api/v1
ANTHROPIC_API_KEY=sk-or-...          # OpenRouter key
SLAUDE_MODEL=anthropic/claude-sonnet-4-6

# Claude Pro / Max subscription — no API key, inherits subscription default model
CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-...
# leave SLAUDE_MODEL unset to inherit the subscription default — set it only to pin a tier-allowed model
```

```bash
# .env — auth validation errors you will see
# missing both keys:
#   Error: missing env SLACK_BOT_TOKEN          (startup, from src/config/env.ts req())
#   Error: missing auth: set ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN   (soul extractor / model listing)
```

### ANTHROPIC_BASE_URL — gateways

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `ANTHROPIC_BASE_URL` | No | `https://api.anthropic.com` | Base URL for the Messages API. Set to any compatible gateway. When pointing at a **non-Anthropic** gateway you **must** set `SLAUDE_MODEL` to a provider-qualified id — those endpoints do not recognise Anthropic's default model id. |
| `ANTHROPIC_AUTH_TOKEN` | No | `""` | Bearer token for gateways that prefer `Authorization: Bearer` over `x-api-key`. |

Additional provider env forwarded to the SDK child (and scrubbed from telemetry paths) by `src/agent/manager.ts`:

```
ANTHROPIC_API_KEY, ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN,
CLAUDE_CODE_OAUTH_TOKEN
→ forwarded as providerEnv
DISABLE_TELEMETRY=1, DISABLE_AUTOUPDATER=1,
DISABLE_BUG_COMMAND=1, DISABLE_ERROR_REPORTING=1,
CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
→ forced to 1 so non-Anthropic gateways do not crash on telemetry
```

### Model selection — precedence & the small/fast model

There is **no** per-tier var like `ANTHROPIC_OPUS_MODEL` / `ANTHROPIC_SONNET_MODEL`. Only two vars are honoured:

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `SLAUDE_MODEL` | Conditionally | `""` (empty) | slaude-side override. Provider-qualified model id (e.g. `claude-sonnet-4-6`, `anthropic/claude-sonnet-4-6` on OpenRouter). **Required when `ANTHROPIC_BASE_URL` points at a non-Anthropic gateway.** Empty means "do not pass `--model` to the SDK child — let the CLI pick its own default." |
| `ANTHROPIC_MODEL` | No | `""` | Claude Code CLI-native fallback for the main-session model when `SLAUDE_MODEL` is unset. Same semantics, just CLI-native. Forwarded transparently — slaude never reads it directly. |
| `ANTHROPIC_SMALL_FAST_MODEL` | No | CLI default | Haiku-class model for compaction, tool routing, and sub-tasks. Orthogonal to the main model. Pin only to override the fast-tier default. |

**Precedence in the SDK child (from `src/agent/manager.ts`):**

```
1. options.model  (= SLAUDE_MODEL, when non-empty)   ← highest, set per-session at boot + via /model
2. ANTHROPIC_MODEL  (CLI-native env, when SLAUDE_MODEL empty)
3. CLI built-in default for the active auth mode
     • under CLAUDE_CODE_OAUTH_TOKEN → subscription default (leave both unset)
     • under ANTHROPIC_API_KEY       → Anthropic default model
```

> **When to leave `SLAUDE_MODEL` unset.** With `CLAUDE_CODE_OAUTH_TOKEN` you usually want to inherit the subscription default — the SDK chooses a tier-allowed model automatically. Set `SLAUDE_MODEL` only to pin a specific model, or when using `ANTHROPIC_BASE_URL`.

```bash
# Model selection examples

# 1. Subscription — inherit default (recommended for CLAUDE_CODE_OAUTH_TOKEN)
CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-...
# (no SLAUDE_MODEL, no ANTHROPIC_MODEL)

# 2. Subscription — pin a tier-allowed model
CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-...
SLAUDE_MODEL=claude-sonnet-4-6

# 3. Non-Anthropic gateway — SLAUDE_MODEL is required
ANTHROPIC_BASE_URL=https://openrouter.ai/api/v1
ANTHROPIC_API_KEY=sk-or-...
SLAUDE_MODEL=anthropic/claude-sonnet-4-6
# If SLAUDE_MODEL is missing on OpenRouter/Z.ai the request fails:
#   extractor http 400 / SDK model-not-found — provider does not recognise the default model id

# 4. CLI-native fallback (SLAUDE_MODEL unset, ANTHROPIC_MODEL set)
ANTHROPIC_API_KEY=sk-ant-...
ANTHROPIC_MODEL=claude-haiku-5-5

# 5. Fast-tier override (independent of main model)
ANTHROPIC_SMALL_FAST_MODEL=claude-haiku-5-5
```

Per-thread model switching is also available at runtime via `/model` (and `slaude model` MCP) — it calls `Query.setModel()` live and persists to `sessions.model` for resume. The env vars above are the boot default.

---

## Runtime environment variables <a id="runtime-env"></a>

All vars are read via `src/config/env.ts` (`req()` throws on missing, `opt()` returns `""` or a fallback). `SLAUDE_HOME` and its derived paths live in `src/config/home.ts`.

### Required

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `SLACK_BOT_TOKEN` | Yes | — | `xoxb-…` bot token. `req()` throws `missing env SLACK_BOT_TOKEN` if empty. |
| `SLACK_APP_TOKEN` | Yes | — | `xapp-…` app-level token with `connections:write`. `req()` throws if empty. With rotation on, the `xoxe.xapp-…` access token; it is only the starting value once `SLACK_APP_REFRESH_TOKEN` is set. |
| `SLACK_APP_REFRESH_TOKEN` | No | — | `xoxe-1-…` refresh token of a rotating app-level token. Set, the gateway refreshes the app-level token before it expires (Slack expires it 12 hours after issue) and keeps the live pair in a state file. Requires `SLACK_CLIENT_ID` and `SLACK_CLIENT_SECRET` of the same app; without them the boot is refused. Socket mode only. Gateway-only: stripped from the agent child's environment and refused on a node. See [Rotating app-level tokens](#rotating-app-level-tokens). |
| `SLAUDE_SLACK_APP_TOKEN_STATE` | No | `slack-app-token.json` beside the database | Where the live pair of a rotating app-level token is kept (mode `0600`). Absolute, or relative to `$SLAUDE_HOME`. Must be on storage that survives a restart: the boot is refused if it cannot be written. |

#### Rotating app-level tokens

A Slack app can turn on token rotation for its app-level tokens (**Basic Information → App-Level Tokens → Token rotation**, or `settings.app_level_token_rotation_enabled` in the manifest). Slack does not let it be turned off again. From then on a new app-level token is a pair: an access token (`xoxe.xapp-…`) that expires 12 hours after issue and a refresh token (`xoxe-1-…`). Both are shown once.

Put the access token in `SLACK_APP_TOKEN`, the refresh token in `SLACK_APP_REFRESH_TOKEN`, and the app's client id and secret (**Basic Information → App Credentials**) in `SLACK_CLIENT_ID` and `SLACK_CLIENT_SECRET`. The gateway then:

- refreshes at boot when it has no stored pair, and again one hour before each expiry (`oauth.v2.access` with `grant_type=refresh_token`);
- writes each new pair to the state file before using it, and reads it back at the next boot;
- gives the Socket Mode client the current token on every connection, and refreshes first if the token is due. An open connection is not interrupted: Slack keeps the previous access token valid until its own expiry.

Things to know:

- **The refresh token is single use.** Each refresh returns a new one and spends the old one, so after the first refresh the values in the environment are spent and only the state file holds a working pair. Keep that file on a persistent volume. If it is lost, create a new app-level token in the Slack app settings and set both variables again.
- **A new `SLACK_APP_REFRESH_TOKEN` wins.** The state file records which environment value it descends from, so replacing the variable replaces the stored pair at the next boot.
- **One process.** Two processes sharing one pair would each spend the other's refresh token. Run a rotating token on a single socket-mode process.
- **A failed refresh does not stop the gateway.** It logs `[slack-app-token] refresh failed: …` with Slack's error code, keeps the current token and tries again (30 seconds, then longer, up to every 10 minutes). Watch `slaude_slack_app_token_refresh_total{result}` and `slaude_slack_app_token_expiry_seconds`: an expiry close to now that is not moving means the socket will not reconnect once the token lapses.
- A plain `xapp-…` token needs none of this and behaves as before.

### Anthropic / provider

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `ANTHROPIC_API_KEY` | Conditionally | `""` | Required when not using `CLAUDE_CODE_OAUTH_TOKEN`. API-key auth (`x-api-key` header). |
| `CLAUDE_CODE_OAUTH_TOKEN` | Conditionally | `""` | Claude Pro/Max subscription token (`sk-ant-oat01-…`). Requires `anthropic-beta: oauth-2025-04-20` header — handled automatically. At least one of `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` must be set. |
| `ANTHROPIC_BASE_URL` | No | `https://api.anthropic.com` | Any compatible gateway. Non-Anthropic gateways require `SLAUDE_MODEL`. |
| `ANTHROPIC_AUTH_TOKEN` | No | `""` | Bearer token for gateways that prefer `Authorization: Bearer` over `x-api-key`. |
| `SLAUDE_MODEL` | Conditionally | `""` | Provider-qualified model id. See [Model selection](#anthropic) for precedence. **Required when `ANTHROPIC_BASE_URL` is non-Anthropic.** |
| `ANTHROPIC_MODEL` | No | `""` | CLI-native fallback when `SLAUDE_MODEL` is unset. Forwarded to SDK child. |
| `ANTHROPIC_SMALL_FAST_MODEL` | No | CLI default | Haiku-class model for compaction and sub-tasks. |

### Persona provider credentials <a id="provider-credentials"></a>

A managed persona's `provider` references are resolved by the gateway at runtime-bundle build. See [Provider credentials](../deploy/provider-credentials.md). Every `SLAUDE_VAULT_*` variable is gateway-only: it is stripped from the agent child's environment, and a node with any `SLAUDE_VAULT_*` or `VAULT_*` variable set refuses to boot, whatever `SLAUDE_NODE_BOOT_CHECK` says. `SLAUDE_VAULT_ADDR` is refused with `SLAUDE_ROLE=mono`.

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `SLAUDE_VAULT_ADDR` | No | `""` | Vault base URL (a bare origin). Setting it enables `vault://` references. Must be `https` unless `SLAUDE_VAULT_ALLOW_INSECURE=1`. |
| `SLAUDE_VAULT_AUTH` | No | `kubernetes` | `kubernetes` (login with the pod's service-account token) or `token` (development only). |
| `SLAUDE_VAULT_ROLE` | With `kubernetes` auth | `""` | The Kubernetes-auth role, bound to the gateway's own ServiceAccount. |
| `SLAUDE_VAULT_TOKEN` | With `token` auth | `""` | Static Vault token. Development only; needs `SLAUDE_VAULT_ALLOW_INSECURE=1`. |
| `SLAUDE_VAULT_ALLOWED_PREFIXES` | With `SLAUDE_VAULT_ADDR` | `""` | Comma list of `<mount>/<path-prefix>`. A reference resolves only when its final request path is inside one. `{persona}` (a whole segment) expands to the persona's name. Empty with `SLAUDE_VAULT_ADDR` set: the gateway refuses to start. |
| `SLAUDE_VAULT_MOUNTS` | No | first segment of each allowed prefix | Comma list of KV v2 mounts (one or more segments each). The longest whole-segment match is the mount; nested mounts are refused. |
| `SLAUDE_VAULT_NAMESPACE` | No | `""` | Sent as `X-Vault-Namespace`. |
| `SLAUDE_VAULT_CACERT` | No | `""` | CA bundle path for a private Vault. |
| `SLAUDE_VAULT_K8S_TOKEN_PATH` | No | `/var/run/secrets/kubernetes.io/serviceaccount/token` | Service-account JWT path for `kubernetes` auth. Point it at a projected token (audience `vault`, short expiry) mounted on the gateway pod only; see [Vault setup](../deploy/provider-credentials.md#vault-setup). |
| `SLAUDE_VAULT_CACHE_TTL` | No | `60` | Seconds a resolved value is cached per gateway process. `0` = fetch at every session start. |
| `SLAUDE_VAULT_STALE_MAX` | No | `600` | Seconds a cached value may still be served when a refresh fails because Vault cannot answer. |
| `SLAUDE_VAULT_ALLOW_INSECURE` | No | `""` | `1` allows an `http://` address and `token` auth. Development only. |
| `VAULT_*` | No | — | Not read by slaude (it uses only the `SLAUDE_VAULT_*` names above). Listed because a stray `VAULT_TOKEN` or `VAULT_ADDR` on a **node** makes it refuse to boot, and every `VAULT_*` name is gateway-only and stripped from the agent child. |
| `SLAUDE_PROVIDER_ENV_FALLBACK` | No (node) | `1` | For a managed persona that does not set `provider`. `1`: a provider variable its bundle lacks comes from the node's own environment, with one warning per persona. `0`: every provider-selecting variable (the `ANTHROPIC_*`, `CLAUDE_CODE_USE_*`, `CLAUDE_CODE_OAUTH_*`, `CLAUDE_CODE_API_KEY_*`, `CLAUDE_CODE_CLIENT_*` and `AWS_*` families and `GOOGLE_APPLICATION_CREDENTIALS`; the keep list is in [Provider credentials](../deploy/provider-credentials.md#the-nodes-own-provider-variables)) is deleted from the agent child's environment unless the bundle supplied it, and a persona with no credential fails its turn with `PROVIDER_CREDENTIALS_UNAVAILABLE`. A persona that sets `provider` always gets the `0` behaviour. Any other value stops the node. |
| `PERSONA_*` | No | — | Values for `env://PERSONA_*` references and `${PERSONA_*}` placeholders, read from the gateway's environment. Not scoped per persona: any persona may name any of them. |
| `SLAUDE_OUTBOUND_INTERNAL_HOSTS` | No | `""` | Also governs a persona's literal `provider.baseUrl`: `http` and private IP addresses only for a host listed here (exact name). Loopback, link-local and metadata addresses are never allowed. |

### Slack — optional

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `SLACK_USER_TOKEN` | No | `""` | `xoxp-…` user token. Used for `users.profile.set` presence; also the post-as-user token when `SLACK_POST_AS_USER=true`. |
| `SLACK_POST_AS_USER` | No | `false` | `true` (case-insensitive) enables posting as the real Slack user. Requires `SLACK_USER_TOKEN`. |
| `SLAUDE_APPROVERS` | No | `""` | Comma-separated Slack user ids allowed to click **Approve / Deny** on `request_approval` plans. **Fallback only** — used when `SOUL.md` has no `## Approvers` section. Empty means any clicker is accepted (only safe for solo / DM workspaces). A user with a deny grant on the default persona is never accepted, from this list or as "any clicker". Trimmed, comma-split, empty entries dropped. |
| `SLAUDE_SLACK_MODE` | No | `socket` | Slack ingress: `socket` (Bolt Socket Mode, single app from `SLACK_BOT_TOKEN`/`SLACK_APP_TOKEN`) or `http` (Events API receiver — Slack POSTs signed requests to `/slack/events` and `/slack/interactions`). `http` requires `SLAUDE_DB=pg` and `SLAUDE_MASTER_KEY`: apps are resolved per-request from the `slack_apps` registry (`bun run slack-app add`), and `SLACK_BOT_TOKEN`/`SLACK_APP_TOKEN` are not read. Emit the matching app manifest with `bun run manifest --mode http --url https://<host>`. Setup walkthrough: [Webhook (Events API) mode](../deploy/webhook-mode.md). |
| `SLAUDE_HTTP_PORT` | No | `8080` | Listen port for `SLAUDE_SLACK_MODE=http`. This single port serves `/slack/*` **and** `/healthz` `/readyz` `/metrics`; the standalone `SLAUDE_HEALTH_PORT` server is not started in http mode. |
| `SLAUDE_HTTP_MAX_BODY_BYTES` | No | `1000000` | Max accepted request-body size on `/slack/*` (bytes). Oversize requests get `413` before any buffering completes or signature work runs. Positive integer. |
| `SLACK_SIGNING_SECRET` | No | `""` | Fallback for `bun run slack-app add` when `--signing-secret` is omitted (**Basic Information → App Credentials**). The runtime never reads it directly — request verification always uses the encrypted copy stored in Postgres. |
| `SLAUDE_SLACK_API_URL` | No | unset (Slack's own `https://slack.com/api/`) | Base URL of the Slack Web API. Used by the end-to-end suite to point gateways at a fake Slack; production never sets it. A trailing `/` is added when missing. Set it explicitly in the gateway's ConfigMap if anything could otherwise set it: every process also loads `$SLAUDE_HOME/.env`, which is on the shared volume (see [the Secret split](../deploy/multi-node.md#the-secret-split)). |

### Home & paths

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `SLAUDE_HOME` | No | `~/.slaude` | Runtime home. All state lives beneath it. Overridable for testing or multi-persona hosts. |
| `SLAUDE_DB_PATH` | No | `$SLAUDE_HOME/db.sqlite` | Override the sqlite file. Accepts absolute path or path relative to `SLAUDE_HOME`. Use when `SLAUDE_HOME` is a read-only image layer and the DB must live on a separately-mounted volume (e.g. k8s `subPath`). |
| `SLAUDE_WORKSPACES` | No | `$SLAUDE_HOME/workspaces` | Per-session cwd root. Same absolute/relative semantics as `SLAUDE_DB_PATH`. The sim redirects both under `$SLAUDE_HOME/sim/` so it shares config without mutating prod state. |
| `SLAUDE_DB` | No | `sqlite` | State store dialect: `sqlite` (file at `SLAUDE_DB_PATH`) or `pg` (Postgres). With `pg` and no `SLAUDE_PG_URL`, an in-process PGLite is used (sim and tests; `SLAUDE_PGLITE_DIR` persists it to disk). Schema for `pg` is applied from `src/db/migrations/*.sql` at boot. |
| `SLAUDE_PG_URL` | With `SLAUDE_DB=pg` | none | Postgres connection URL (`postgres://user:pass@host:5432/db`). Driver is `Bun.sql`. |
| `SLAUDE_PG_POOL` | No | `10` | Bun.sql connection pool size for `SLAUDE_DB=pg`, and also the most statements, transactions and advisory-lock reservations this process hands to Postgres at once (the pool gate: a workaround for a likely Bun.sql auto-pipelining wedge; further work waits in order inside slaude). Positive integer, at least 2 (1 is raised to 2 with a warning, because an advisory lock holds one connection and its statements need another). Watch `slaude_pg_gate_waiting`; `slaude_pg_gate_slow_total` counts waits over 3 s. |
| `SLAUDE_PG_ACQUIRE_TIMEOUT_MS` | No | `0` | Most milliseconds a statement waits for a pool permit before it fails with an error. `0` (default) waits without limit. |
| `SLAUDE_MIGRATE_ON_BOOT` | No | `1` | `0`/`false`/`no` skips applying `src/db/migrations/*.sql` on boot for `SLAUDE_DB=pg`. On by default — this is what makes a fresh Postgres usable with no separate migrate step. Turn it off only where migrations run out-of-band (a dedicated migrate job ahead of the rollout); every gateway replica then boots without the advisory-lock wait below, at the cost of nothing enforcing the schema is actually current. |
| `SLAUDE_MIGRATE_LOCK_TIMEOUT_SEC` | No | `0` | Seconds a booting replica waits for the Postgres advisory lock that serializes concurrent migration runs (multiple gateway replicas starting at once). `0` waits forever; a positive value fails the boot loudly on expiry rather than hanging, naming the timeout in the error. No effect when `SLAUDE_MIGRATE_ON_BOOT=0`. |
| `SLAUDE_MASTER_KEY` | For encrypted columns | none | 32 random bytes, base64 (`openssl rand -base64 32`). Keys AES-256-GCM for the `(enc)` Postgres columns (`slack_apps.bot_token`, `signing_secret`, `provider_creds.value`). Not needed while the monolith runs a single Socket Mode app. Gateway only: a node must not hold it ([the Secret split](../deploy/multi-node.md#the-secret-split)). |
| `SLAUDE_ROLE` | No | `mono` | Process role for the gateway/node split: `mono` (single process, today's behavior), `gateway` (Slack ingress + control plane), or `node` (queue worker). `mono` and `gateway` mount the node-facing REST `/v1` on the health server; `node` never does. Unknown values fall back to `mono`. |
| `SLAUDE_NODE_TOKEN` | On a node | none | **Node side.** The node's own `/v1` credential, sent as `Authorization: Bearer <token>` on every request: a signed node credential (`bun run node-token mint`, see [Node credentials](../deploy/multi-node.md#node-credentials)) or, for a legacy node, the gateway's `SLAUDE_NODE_LEGACY_TOKEN`. Checked at boot with `GET /v1/node/whoami`; the node exits only on a 401. A gateway reads this variable as its legacy token only while no `SLAUDE_NODE_KEY` is set, with a deprecation warning; never give a gateway a signed credential here. |
| `SLAUDE_NODE_KEY` | For signed node credentials | none | **Gateway only.** HS256 key that signs and verifies node credentials (`{v, typ, id, labels, iat, exp}`). At least 32 characters and different from `SLAUDE_JOB_SECRET`, or the process refuses to start. Unset = signed credentials are not accepted and the legacy token is the only door. Whoever holds it can mint a credential for any label. |
| `SLAUDE_NODE_KEY_PREVIOUS` | No | none | **Gateway only.** The previous node key, still accepted when verifying, so the key rotates without a flag day: set both, re-mint and roll nodes, then drop this. Same length and job-secret rules as `SLAUDE_NODE_KEY`. |
| `SLAUDE_NODE_LEGACY_TOKEN` | For legacy nodes | none | **Gateway only.** The shared static token a legacy node presents as its `SLAUDE_NODE_TOKEN`; it authenticates as `{id: legacy, labels: [default]}` (timing-safe compare). A value that is a node credential (it verifies under the configured keys, or its middle dot-separated part decodes to JSON carrying `typ`, `exp` or `labels`) is refused with an error; any other value, dots included, works. Trimmed; whitespace-only counts as unset. Each use while `SLAUDE_NODE_KEY` is set logs a warning (once) and increments `slaude_node_legacy_auth_total`. With neither this, `SLAUDE_NODE_TOKEN` (the deprecated fallback) nor `SLAUDE_NODE_KEY` set, `/v1` answers 503. |
| `SLAUDE_NODE_LEGACY` | No | on | **Gateway only.** `off` (or `0`/`false`/`no`) rejects the legacy token outright, so only signed credentials authenticate. Close it once every node has a signed credential: while open, every persona labelled `default` is reachable with the one shared token. Any value other than an on/off spelling refuses the gateway's boot (it used to leave the door open). |
| `SLAUDE_NODE_ALLOW_TOKENLESS_PENDING` | No | `1` | **Gateway only.** Accept `GET /v1/pending/:id` without a job token, from the legacy identity only (older nodes send none), with a one-time deprecation warning. `0`/`false`/`no`/`off` refuses it; any other value refuses the gateway's boot. A poll with a job token answers only the token's own session; another session's gate is 404, like an unknown id. This switch goes away in a later release. |
| `SLAUDE_JOB_TOKEN_MAX_AGE` | No | `6h` | **Gateway only.** Total life of a job token across refreshes, measured from its first issue (`iat0`, carried by every refreshed token; a token without it counts from its own `iat`). Refresh is refused past it, and no refreshed token expires after it. Seconds, or a number with `s`, `m`, `h` or `d`. |
| `SLAUDE_JOB_MAX_AGE` | No | `24h` | **Gateway only.** Oldest a queued job may be, from its original enqueue, for `POST /v1/jobs/:id/token-reissue` to re-mint its token. Reissue answers 409 while the token can still be refreshed, and a reissued token (and every refresh of it) expires no later than enqueue + this cap. So a job's token can live up to this long in total, not just `SLAUDE_JOB_TOKEN_MAX_AGE`. Same format. |
| `SLAUDE_JOB_SECRET` | For `/v1` tool plane | none | HS256 secret for the short-lived per-job JWT (`X-Slaude-Job`) the gateway mints per turn job and verifies on `/v1/sessions/*` and `/v1/tools/*`. Claims: `{tenant, persona, session, team, channel, thread, initiator, scope, exp}`. Unset = tool-plane and session endpoints refuse. Gateway only: no node code reads it, and a holder can mint a token for any persona. |
| `SLAUDE_DEPLOY_TOKEN` | For persona sync | none | Bearer for the pipeline endpoint `POST /deploy/v1/tenants/<tenant>/personas` ([Personas as code](../deploy/personas-as-code.md)); applies a sync or previews one (`?dryRun=1`). Gateway role only: not mounted on `mono` or nodes (a `mono` process is managed through the panel). Trimmed; under 32 characters, or equal to `SLAUDE_NODE_TOKEN` or `SLAUDE_NODE_LEGACY_TOKEN` (credentials nodes hold), counts as unset. While neither deploy token is set, every `/deploy` path is 404. Requires `SLAUDE_DB=pg`; on sqlite an authorized request is 409. Never passed to the agent child. |
| `SLAUDE_DEPLOY_PREVIEW_TOKEN` | No | none | Bearer accepted by `/deploy` only with `?dryRun=1` (a dry run writes nothing and makes no model call); on an apply it is the same 401 as a wrong token. For pull-request jobs, which run unreviewed code. Gateway role only. Same trim and 32-character floor; must differ from `SLAUDE_DEPLOY_TOKEN`, `SLAUDE_NODE_TOKEN` and `SLAUDE_NODE_LEGACY_TOKEN` or it counts as unset. Never passed to the agent child. |
| `SLAUDE_DEPLOY_STRICT` | No | on | A `/deploy` payload carrying a field the gateway does not know is a 422 naming the field (never its value). On by default since v0.45.0, so upgrade the gateways before the pipeline sends new fields. `0` (or `false`/`no`/`off`) turns it off: unknown fields are then ignored, logged by name and returned in the response as `ignoredFields`. Any other value refuses the gateway's boot. A payload `version` newer than the gateway supports is always a 422. Gateway role only. |
| `PERSONA_*` | Per persona repository | none | Values for the `${PERSONA_...}` placeholders a persona repository uses in `userToken` and `mcp` (for example `PERSONA_SUPPORT_BOT_XOXP`), resolved by the gateway at sync time. Only `PERSONA_` names resolve. Set them on the gateway or `mono` process only, never in an environment file nodes load; they are never passed to the agent child. |

See [Filesystem layout](#filesystem) for every file under `SLAUDE_HOME`.

### Queue & Redis — horizontal scale <a id="queue-redis"></a>

Used by the gateway/node split (`src/queue/`): BullMQ turn queues, the warm-session
registry, session/leader locks, and abort/reload/gate pub-sub. A single-process
(`mono`) deploy never touches Redis and needs none of these.

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `SLAUDE_REDIS_URL` | For gateway/node roles | `redis://localhost:6379` | The one Redis behind job queues, session registry, node heartbeats, locks, and pub/sub. |
| `SLAUDE_REDIS_PREFIX` | No | `slaude` | Namespace prefixed to every Redis key, channel, stream, and BullMQ queue this deploy touches. Lets several deploys (or a test run) share one Redis without collisions. |
| `SLAUDE_HEARTBEAT_SEC` | No | `10` | Cadence at which nodes heartbeat each live session's `sess:<id>` registry entry. Entry TTL is 2× this — an entry older than that means "cold, route to the shared queue". Non-positive or non-numeric falls back to 10. |
| `SLAUDE_NODE_DRAIN_SEC` | No | `120` | On SIGTERM a node stops claiming jobs and finishes in-flight turns for up to this many seconds before deregistering and exiting. Negative or non-numeric falls back to 120. |
| `SLAUDE_NODE_BOOT_CHECK` | No | `refuse` | What a node does at boot when its environment holds a gateway-only variable (`SLAUDE_MASTER_KEY`, `SLAUDE_JOB_SECRET`, `SLAUDE_NODE_KEY`, `SLAUDE_NODE_KEY_PREVIOUS`, `SLAUDE_NODE_LEGACY_TOKEN`, `SLAUDE_PG_URL`, `SLAUDE_BRAIN_DATABASE_URL`, `SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET`, `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, `SLACK_USER_TOKEN`, `SLAUDE_OAUTH_STATE_SECRET`, `SLAUDE_DEPLOY_TOKEN`, `SLAUDE_DEPLOY_PREVIEW_TOKEN`, `SLAUDE_PANEL_SECRET`, `SLAUDE_PANEL_OIDC_CLIENT_SECRET`, `SLAUDE_BRAIN_TOKEN`, `EMBEDDING_API_KEY`, `LITELLM_API_KEY`, `SLAUDE_DECISION_CONFIG`, `TYPESAFE_API_KEY`, and any `SLAUDE_VAULT_*`, `VAULT_*` or `PERSONA_*`). `warn` logs one line naming the variables (never their values), sets `slaude_node_gateway_secrets_present` to their count, and boots. `refuse` (the default since v0.45.0) exits non-zero with the same names. Empty values are ignored; any value other than `refuse` or `warn` refuses the boot, naming this variable. See [the Secret split](../deploy/multi-node.md#the-secret-split). The same list, plus `SLAUDE_NODE_TOKEN`, `SLAUDE_REDIS_URL`, `SLAUDE_ENCRYPTION_KEY` and the brain's embedding keys (`OPENAI_API_KEY`, `VOYAGE_API_KEY`, `ZEROENTROPY_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, `OPENROUTER_API_KEY`, `MINIMAX_API_KEY`, `TOGETHER_API_KEY`), is stripped from the agent child's environment, refused as a node manifest `env` key or placeholder, and left unexpanded in a `.mcp.json` `${NAME}` placeholder. |
| `SLAUDE_NODE_ALLOW_GATEWAY_SECRETS` | No | unset | `1` (or `true`/`yes`/`on`) turns a `refuse` into a `warn`; any value other than an on/off spelling refuses the boot. A temporary escape while a cluster finishes the Secret split, not a setting to keep. |
| `SLAUDE_GATEWAY_URL` | On a node | `http://localhost:8080` | **Node side.** Base URL of the gateway's `/v1` API (in the manifests, the gateway Service: `http://slaude-gateway:8080`). Not secret; a plain variable on the node Deployment. |
| `SLAUDE_NODE_PORT` | No | `8081` | **Node side.** Port of the node's `/healthz`, `/readyz` and `/metrics`. A value that is not a port number stops the node. |
| `SLAUDE_NODE_CONCURRENCY` | No | `8` | **Node side.** BullMQ concurrency **per worker**. A node runs one worker per label in its credential plus one on its own queue, so its ceiling is `(labels + 1) × this`. Not a positive integer: the node stops. |
| `SLAUDE_NODE_CONFIG_ROOT` | No | `/config-home` | **Node side.** Root of the pod-local per-session `CLAUDE_CONFIG_DIR` homes. Keep it off the shared volume (the manifests mount an `emptyDir`): the agent writes its credentials file with a temp-file rename, which silently un-shares a shared file. Ignored outside the `node` role. |
| `SLAUDE_SESSION_LOCK_TTL_MS` | No | `600000` | TTL of the per-session Redis lock a node holds while it runs a turn. A node that dies never releases it, so this bounds how long a re-delivered turn waits before another node takes the session over. Positive integer milliseconds, at least three times `SLAUDE_SESSION_LOCK_EXTEND_MS`, or the process refuses to start. The local overlay sets `45000`. |
| `SLAUDE_SESSION_LOCK_EXTEND_MS` | No | `60000` | How often a live node renews its session lock. Positive integer milliseconds. |
| `SLAUDE_LABEL_UNSERVED_SECS` | No | `60` | **Gateway only (reaper leader).** How long a node label in use may have waiting jobs and no live node before it is reported unserved (`slaude_label_unserved{label}=1`, `GET /panel/api/labels`). Seconds, or a number with `s`, `m`, `h` or `d`. See [Unserved labels](../deploy/multi-node.md#unserved-labels). |
| `SLAUDE_NODE_MANIFEST` | No | `/etc/slaude/node.json` | Node only. The file that declares the stdio MCP servers a node runs and which personas get each one. Read once at node start; an invalid file stops the node, naming the field. A missing file means **no** stdio or plugin MCP server for any persona: a node mounts an installed plugin's MCP server only when the manifest declares it. Ignored in `mono` and on gateways. See [Node MCP manifest](../deploy/node-manifest.md). |

Tests for this layer run only against a real Redis (BullMQ's Lua scripts don't run
on `ioredis-mock`) and are gated on `SLAUDE_REDIS_TEST_URL`, mirroring the
`SLAUDE_PG_TEST_URL` gate for Postgres.

### Control panel — operator web console <a id="panel"></a>

What it does and how to enable it: [Console and portal](../deploy/panel.md).

The panel mounts at `/panel` on the gateway's HTTP server for the `mono` and
`gateway` roles (never `node`). It is its own OIDC relying party: it
authenticates the operator against a single issuer and mints its own session
cookies. It stores no operator records — identity comes from an ID-token claim
and roles come from a file or the env lists below.

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `SLAUDE_PANEL` | No | `0` | `1` mounts the panel. Off by default. Every variable below marked *Required* is required **only when this is `1`** — a missing one stops the process at boot rather than serving a half-configured auth surface. |
| `SLAUDE_PANEL_OIDC_ISSUER` | Yes¹ | `""` | Issuer URL, resolved through OIDC discovery (e.g. `https://accounts.google.com`, or a Keycloak realm URL). Trailing slashes are trimmed. |
| `SLAUDE_PANEL_OIDC_CLIENT_ID` | Yes¹ | `""` | Client id registered with the issuer. The client must be **confidential** — it holds a secret. |
| `SLAUDE_PANEL_OIDC_CLIENT_SECRET` | Yes¹ | `""` | Client secret for the token exchange. |
| `SLAUDE_PANEL_PUBLIC_URL` | Yes¹ | `""` | Public origin of the panel. The redirect URI is derived as `${SLAUDE_PANEL_PUBLIC_URL}/panel/auth/callback` — register that exact string with the provider. Required scopes: `openid email profile`. |
| `SLAUDE_PANEL_SECRET` | Yes¹ | `""` | HMAC key for the session cookies. **Minimum 32 characters** — shorter fails at boot. Rotating it invalidates every outstanding session. |
| `SLAUDE_PANEL_USER_CLAIM` | No | `email` | ID-token claim used as the operator identity, and the key the role lists are matched against. On the default `email`, the panel refuses a token whose `email_verified` is `false`. **A non-default claim gets no such check** — pick one the issuer vouches for, never a user-editable profile attribute. |
| `SLAUDE_PANEL_ROLES_FILE` | No | `""` | Path to a YAML role list (`superadmin:` / `operator:`), matched case-insensitively, superadmin winning when an identity is in both. Read at boot and re-read per request, so edits apply without a redeploy. |
| `SLAUDE_PANEL_SUPERADMIN` | No | `""` | Comma-separated superadmin identities — the fallback when no role file is mounted. Superadmin gates the destructive controls (reset, mode, force-release). |
| `SLAUDE_PANEL_OPERATORS` | No | `""` | Comma-separated operator identities. An identity in neither list authenticates but is not authorized (`403`). |
| `SLAUDE_GUARDRAIL_PROSE_MAX` | No | `4000` | Most characters of always-loaded owner guardrail Guidance per agent. A guardrail that would tip the total over is left out of that agent's prompt (its rules still apply) and the console names it. See [Guardrails](guardrails.md). |
| `SLAUDE_THREAD_HEAD_MESSAGES` | No | `10` | Earlier replies (besides the thread root) a session's first real turn is shown when it starts inside an existing thread, at most 50. `0` turns the thread head off. Each message is cut to 500 characters and the block to 6,000. See [Engagement](../guides/engagement.md#16-a-session-that-starts-inside-an-existing-thread). |
| `SLAUDE_THREAD_HEAD_DEADLINE_MS` | No | `1500` | The longest the thread head may delay a first turn, in milliseconds: the Slack read, the author checks and the name lookups together. Past it the turn runs with no head and a late answer is dropped. The read uses a client that never retries and rejects a rate-limited call instead of waiting out Retry-After. |
| `SLAUDE_ENGAGE_DEFAULT` | No | `mention` | The engage level for a channel that sets no `engage.level` of its own: `mention`, `addressed` or `contribute` (anything else means `mention`). Restricted channels stay at `mention` whatever this says. At `mention` nothing changes. See [Implicit engagement](#implicit-engagement). |
| `SLAUDE_ENGAGE_WINDOW_MINUTES` | No | `10` | How long after the agent speaks a message still counts as a reply to it (the classifier input's `continuation`, and the window for "another agent spoke last"), and how long the last-speaker record lives. Whole minutes from 1 to 1440; an invalid value means 10. |
| `SLAUDE_ENGAGE_PROACTIVE_DEFAULT` | No | on | A channel where the agent is proactive and that sets no `engage.level` is `addressed`. `off` (or `0`, `false`, `no`) restores the deployment default (`SLAUDE_ENGAGE_DEFAULT`) for those channels. **With a decision adapter configured, the default on starts shadow classification of unaddressed text in proactive channels on upgrade**; set `off` to avoid it. |
| `SLAUDE_ENGAGE_DAILY_BUDGET` | No | `2000` | Classifier calls per channel per UTC day. Every message the rules leave open is a call, so the default suits a busy channel. Counted per channel across apps and replicas (Redis when there is one). Over it, a candidate is a counted pass (reason `budget`). A whole number from 1 to 100000; anything else means 2000. See [Implicit engagement](#implicit-engagement). |
| `SLAUDE_ENGAGE_MINUTE_CEILING` | No | `20` | Classifier calls per channel per minute. A whole number from 1 to 1000; anything else means 20. |
| `SLAUDE_SLACK_MARKDOWN_BLOCKS` | No | unset | `1`, `true`, `yes` or `on` sends an agent's chat replies, edits and posts as one Slack `markdown` block holding the raw markdown (Slack renders tables, headings, links and lists), instead of converting to mrkdwn. A text over 12,000 characters still goes out as mrkdwn text. Read at post time. Ephemeral messages, file captions, topics, canvases, proactive posts and cards stay mrkdwn. |
| `SLAUDE_SLACK_IDENTITY_FOOTNOTE` | No | `off` | An identity mark on each chat message the agent posts inside a thread (a reply, `post_message` into a thread, and for the text form its edits and stream updates). `text` (or `on`, `1`, `true`, `yes`) adds a small footnote as a Slack `context` block after the message: `:robot_face: Agent identity`, or `:lock: 1on1 with <@user>` in a thread locked with `/1on1` (appended as a last line, the emoji outside the italics, when a block form would not fit Slack's limits). `reaction` (or `emoji`) adds no block: the runtime adds one reaction to the message right after it is posted, `robot_face` or `lock`, naming nobody (one extra `reactions.add` per message, needs `reactions:write`, never retried, errors dropped). The model never writes either form or sees an instruction about them. A message at a channel's root, a wake's proactive post, cards, the status line, notices and slash replies have none. Off: payloads are unchanged. Read at post time. |
| `SLAUDE_STORAGE` | No | `fs` | `s3` syncs a session's working directory, its transcript directory and runtime skills to an S3-compatible bucket, so the gateway and node topology needs no shared volume. `fs` keeps today's behavior. Anything else refuses to start. See [Remote storage](../deploy/remote-storage.md). |
| `SLAUDE_S3_ENDPOINT` | With `s3`, for a non-AWS server | unset | The S3 endpoint URL (MinIO, RustFS, SeaweedFS, Garage, R2 and others). Empty means the AWS endpoint for the region. |
| `SLAUDE_S3_REGION` | No | `us-east-1` | The bucket's region. |
| `SLAUDE_S3_BUCKET` | With `s3` | unset | The bucket. A process refuses to start in `s3` mode, naming each missing setting, without it and the two credentials. |
| `SLAUDE_S3_PREFIX` | No | unset | A key prefix, so several clusters can share one bucket. |
| `SLAUDE_S3_PATH_STYLE` | No | `1` with an endpoint, else `0` | `1` or `0`. Path-style addressing, which most self-hosted servers need. |
| `SLAUDE_S3_ACCESS_KEY_ID`, `SLAUDE_S3_SECRET_ACCESS_KEY` | With `s3` | unset | The bucket credentials, on the gateway and every node. Scope them to the prefix. |
| `SLAUDE_SYNC_FLUSH` | No | `turn` | `turn` writes a session's workspace to the bucket after every turn; `idle` writes it when the session goes idle or the node drains. The transcript is written every turn either way. |
| `SLAUDE_SYNC_STATE_DIR` | No | `$SLAUDE_HOME/.sync-state` | An absolute path where a node keeps its remote-sync markers and the skills sync state. Set it when the worker cannot write `$SLAUDE_HOME`; it must survive a restart. See [Remote storage](../deploy/remote-storage.md#one-machine-a-non-root-worker). |
| `SLAUDE_SYNC_IGNORE` | No | `node_modules,.cache,__pycache__` | Comma-separated names that never sync, matched against every path segment. Setting it replaces the default. |
| `SLAUDE_ENGAGE_FORCE_SHADOW` | No | unset | Phase 2 kill switch: `1`, `true`, `yes` or `on` forces every channel to shadow behaviour, whatever its `engage.mode`. Read for every message, never cached. |
| `SLAUDE_ENGAGE_ACT_PER_HOUR` | No | `12` | Phase 2: acted runs per channel per hour. Past it a run decision is a counted pass (`outcome="cap"`). A whole number from 1 to 10000; anything else means 12. |
| `SLAUDE_GUARDRAIL_REPLY_QUIET_SECS` | No | `600` | How long an inbound guardrail's reply stays quiet for the same person in the same thread; later drops are silent and audited. |
| `SLAUDE_GUARDRAIL_APPROVE_TIMEOUT_SEC` | No | `600` | How long an owner guardrail's approval card waits (a tool `approve` and a held reply), at most 3600. A timeout is a deny. On nodes a tool card also ends 30 s before the turn deadline. |
| `SLAUDE_AUDIT_RETENTION_DAYS` | No | `365` | Days an audit event (`audit_events`: gate decisions, grant changes, console actions) is kept before the periodic sweep deletes it. Applies whether or not the panel is mounted. |
| `SLAUDE_SKILL_VERSION_RECONCILE_MINUTES` | No | `5` | Minutes between passes that compare each skill on disk with its latest row in the skill version log and record what changed. The gateway or mono process also reconciles at start and right after `write_skill`, retire and restore. |
| `SLAUDE_PORTAL` | No | `0` | `1`/`true`/`yes` mounts the end-user portal at `/portal` (onboarding, identity binding, MCP connections) on `mono` and `gateway`. It reuses the panel's OIDC client, public URL and `SLAUDE_PANEL_SECRET`, so those are required when it is on. See [The user portal](../deploy/panel.md#the-user-portal). |

¹ Required when `SLAUDE_PANEL=1`; ignored otherwise.

Boot also fails if both role lists resolve empty (a panel nobody can reach is a
misconfiguration, not a safe default), or if the removed `SLAUDE_PANEL_ALLOW` is
still set — a leftover allowlist would silently stop granting the access its
operator believes it grants.

Sessions are a 15-minute access token and an 8-hour refresh token, both
`HttpOnly; Secure; SameSite=Lax`. The refresh window is absolute — after 8 hours
the operator re-authenticates at the provider. There is no revocation: removing
someone from the role list blocks them at their next request, but a stolen
cookie stays valid until it expires. Serve the panel over TLS; the cookies are
`Secure` and browsers will not send them over plain HTTP.

Deployment walkthrough, role-file example and cross-replica behaviour:
[Multi-node scale-out](../deploy/multi-node.md).

### Sessions & UX

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `SLAUDE_IDLE_MINUTES` | No | `15` | Minutes of inactivity after which the SDK `Query` closes. Next inbound message in the same thread resumes via `resume: <session-id>`. Set to `0` to disable (sessions live forever). Non-finite or negative values fall back to `15`. Parsed as `Number(raw) * 60 * 1000` ms. |
| `SLAUDE_DEFAULT_MODE` | No | `default` | Default permission mode for new sessions. Aliases are normalized. Values: `default` (alias `ask`), `acceptEdits` (aliases `accept-edits`, `acceptedits`, `edits`), `bypassPermissions` (aliases `bypass`, `yolo`), `plan`, `dontAsk` (aliases `dont-ask`, `deny`). Unknown values fall back to `default`. Override per-thread with `/mode`. |
| `SLAUDE_AUTO_ALLOW_TOOLS` | No | `""` | Comma-separated tool names auto-allowed without prompting. Others post a Block Kit **Allow / Always / Deny** prompt. Empty means ask for every tool. Common default `Read,Grep,Glob,LS`. |
| `SLAUDE_HEALTH_PORT` | No | `8080` | Health server port (socket mode only — `SLAUDE_SLACK_MODE=http` serves these on `SLAUDE_HTTP_PORT` instead). `GET /healthz` → liveness `{status:"ok", uptime_ms, sessions_live}`, `GET /readyz` → DB ping (503 if unreachable), `GET /metrics` → Prometheus exposition. Set to `0` or non-finite to disable. See `src/health.ts`. |
| `SLAUDE_TOKEN_WARN_PCT` | No | `0.8` | Fraction of the model's context window at which slaude posts a one-shot warning in the active thread. Edge-triggered — fires once per session. Source window comes from live `modelUsage.contextWindow`. |
| `SLAUDE_TOKEN_CRITICAL_PCT` | No | `0.92` | Critical threshold sibling of `SLAUDE_TOKEN_WARN_PCT`. Set to `0` to disable the critical tier. |
| `SLAUDE_REMOTE` | No | `0` | `1`/`true`/`yes` enables `/env` and `/remote` (a thread's shell and file tools run in a saved environment: the user's own machine over tailcat or ssh, or a sandbox). Off by default. Also required for shared environments: sync refuses an agent that declares `environment:` while it is off. See the [Environments guide](../guides/environments.md) and the [Remote mode guide](../guides/remote.md). |
| `SLAUDE_ENV_SSH_ALLOW_PRIVATE` | No | `0` | `1` lets `ssh` [environments](../guides/environments.md) reach private (LAN) address ranges. Metadata, link-local and reserved ranges are always refused; loopback only with `SLAUDE_OUTBOUND_DEV_LOOPBACK=1`. Hosts in `SLAUDE_OUTBOUND_INTERNAL_HOSTS` may reach private ranges without it. |
| `SLAUDE_TAILCAT_BIN` | No | `tailcat` | Operator override of the tailcat binary path used by `/remote`. Read at call time; the stock image installs `/usr/local/bin/tailcat`. |
| `SLAUDE_PRIVATE_NOTICES` | No | `on` | A notice the gateway writes itself (a command's answer, "this thread is locked 1on1", "I am set to ignore you", an OAuth link, a failed turn) goes only to the person it is for: an ephemeral message, then a DM, never the channel. `off` (also `0`, `false`) restores the old public posts without a release, as a rollback. State changes other people must know about (`/mode`, `/ignore`, cron edits, `/soul` edits, `/abort`, `/new`) keep one short public line either way. The model's own replies and the permission and approval cards are not affected. |

### File uploads <a id="uploads"></a>

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `SLAUDE_UPLOAD_MAX_BYTES` | No | `1073741824` | Read by the gateway. Largest file an agent may upload, in bytes (Slack's documented per-file maximum is 1 GB). Checked at `upload_begin` against the size the node declares; Slack stores at most the declared size, so a node cannot exceed it by sending more. A larger file is refused with the sizes in the message. Positive integer; an unset, empty or invalid value reads as the default. |
| `SLAUDE_UPLOAD_COLOCATED_MAX_BYTES` | No | `104857600` | Read by the gateway. Largest file the co-located path may upload (mono, or an older node that sends a path the gateway can read). That path reads the whole file into the gateway's memory (`files.uploadV2`), so it has its own, lower cap. It does not apply to a node's direct upload. Positive integer; an unset, empty or invalid value reads as the default. |
| `SLAUDE_UPLOAD_ALLOWED_HOSTS` | No | `files.slack.com` | Where upload bytes may be sent: comma-separated exact host names (no suffix matching). The gateway checks Slack's upload URL against it at `upload_begin`, and the node checks it again before sending a byte; both must hold it, so set it on the gateway and on nodes. The default is https on `files.slack.com` (default port, no credentials in the URL) only. A host named here may also be used over plain http and on any port, which is for a test double or a private Slack-compatible host; leave it unset in production. Redirects are never followed. |

How a node uploads a file: see [Uploads from a node](../guides/engagement.md#72-outbound-agent-slack). An agent may upload a regular file under its session working directory or under its per-session scratch directory (`$TMPDIR`, also `$SLAUDE_SCRATCH`), and nothing else under the node's temp area.

### Metrics & context budget

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `SLAUDE_FALLBACK_CONTEXT_WINDOW` | No | `200000` | Fallback context-window size (tokens) when the SDK `result` message has no `modelUsage` entry to source the cap from. Non-positive or non-finite values fall back to `200000`. |
| `SLAUDE_METRICS_LABELS` | No | `""` | Static Prometheus labels applied to every metric, e.g. `agent=hermes,env=prod`. Malformed entries are silently dropped by the metrics registry (`src/metrics.ts`). |
| `SLAUDE_METRICS_PER_USER` | No | `0` | Opt in to per-user turn counters `slaude_user_turns_total`. Off by default to avoid high-cardinality blow-up in public channels. Accepts `1`, `true`, or `yes` (case-insensitive). |

### MCP OAuth — loopback vs paste-back

Two modes for the authorization-code callback when connecting HTTP MCP servers via `/mcp connect` in `/1on1`:

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `SLAUDE_OAUTH_REDIRECT_URL` | No | `""` | Fixed `redirect_uri` for paste-back mode. When set, slaude does **not** bind a loopback listener — it registers this URL, the IdP redirects the browser to an operator-hosted static page that shows the `code` + `state` with a "paste this back into Slack" instruction, and the initiator pastes the callback URL into the locked thread. Required for k8s / remote deploys where an ephemeral loopback port is not reachable. Empty → loopback mode. |
| `SLAUDE_OAUTH_PUBLIC_URL` | No | `""` | Public base URL the shared loopback advertises as its `redirect_uri` (e.g. `https://slaude.example.com`). In-cluster the listener binds a private port but the IdP must redirect the user's browser to a publicly routable host fronted by ingress — this is that host. The callback path is appended. Empty → loopback falls back to `http://localhost:<port>`. |
| `SLAUDE_OAUTH_LOOPBACK_HOST` | No | `127.0.0.1` | Loopback bind host. `127.0.0.1` locally; `0.0.0.0` in-container so a `docker -p` mapped port is reachable from the host. |
| `SLAUDE_OAUTH_LOOPBACK_PORTS` | No | `""` (ephemeral) | Inclusive range `a-b` the container pre-maps with `-p` (e.g. `40100-40110`). The connect flow picks the first free port in the range; empty → `port 0` (ephemeral). |
| `SLAUDE_OAUTH_SHARED_LOOPBACK` | No | `false` | Use the always-on shared loopback (one fixed port, flows demuxed by signed `state`) instead of a fresh ephemeral listener per connect. Lets many sessions authorize concurrently behind a single pre-mapped port. Accepts `1`/`true`/`yes` (case-insensitive). |
| `SLAUDE_OAUTH_SHARED_LOOPBACK_PORT` | No | `3118` | Fixed port for the shared loopback callback server (same port the Claude CLI uses). Only meaningful when `SLAUDE_OAUTH_SHARED_LOOPBACK` is on. Non-finite values fall back to `3118`. |
| `SLAUDE_OAUTH_STATE_SECRET` | No | random per-process | HMAC secret signing the session id inside the OAuth `state`. Empty → `randomBytes(32).base64url` per process (fine: the shared listener lives for the process lifetime, so in-flight states stay verifiable; a restart invalidates pending flows). |

```bash
# MCP OAuth examples

# Loopback (default, local / same-host container) — no extra env; ephemeral port
# SLAUDE_OAUTH_LOOPBACK_HOST=0.0.0.0 in-container so docker -p mapping is reachable

# Paste-back (k8s / remote)
SLAUDE_OAUTH_REDIRECT_URL=https://slaude.example.com/oauth/paste
# That static page must display `code` and `state` and tell the user to copy the full callback URL. They paste it into the *Enter code* form on the private link message, not into the thread.

# Shared always-on loopback (multi-session concurrency behind one port)
SLAUDE_OAUTH_SHARED_LOOPBACK=true
SLAUDE_OAUTH_SHARED_LOOPBACK_PORT=3118
SLAUDE_OAUTH_PUBLIC_URL=https://slaude.example.com
SLAUDE_OAUTH_LOOPBACK_HOST=0.0.0.0
SLAUDE_OAUTH_LOOPBACK_PORTS=40100-40110
```

### Outbound fetch policy <a id="outbound-policy"></a>

The MCP OAuth flows (discovery, dynamic client registration, code exchange and token refresh) send every request through one outbound policy (`src/net/outbound-policy.ts`). The URLs come from persona configuration and from the servers' own metadata, and the gateway attaches credentials to them, so by default:

- only `https` is allowed;
- the host is resolved once, every address is checked, and the connection goes to the checked address. Loopback, private (RFC 1918, unique-local), shared (`100.64.0.0/10`), link-local, cloud metadata, multicast and reserved addresses are refused, IPv4 and IPv6, including IPv4 carried inside IPv6;
- redirects are not followed (a 3xx is treated as a failure);
- each request has a 10 s timeout and a 1 MiB response cap.

Failures read `outbound request refused: <host> …` or `request to <host> failed (<code>)`. They name the host, never the resolved address.

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `SLAUDE_OUTBOUND_ALLOWED_HOSTS` | No | `""` | Comma-separated hosts (`auth.example.com`, or `*.example.com` for subdomains). When set, only these hosts are reachable. It **narrows** the policy: a listed host is still refused if it resolves to a private or loopback address. |
| `SLAUDE_OUTBOUND_INTERNAL_HOSTS` | No | `""` | Comma-separated hosts you vouch for that may resolve to **private** ranges (RFC 1918, unique-local, `100.64.0.0/10`) and may use `http`. Use it for an in-cluster IdP or MCP server. Matching is by **exact hostname**: list every host the flow reaches, so the MCP server, its authorization server, and the token and registration endpoints' hosts if they differ. Loopback, link-local and cloud metadata addresses (`169.254.169.254`, `100.100.100.200`, `fd00:ec2::254`) are refused even for these hosts. |
| `SLAUDE_OUTBOUND_DEV_LOOPBACK` | No | unset | `1` admits loopback addresses, and `http` to them. For tests and local development only; never set it in a deployment. Private and metadata addresses stay refused. |

**Proxies.** Under Bun, these requests honour `HTTP_PROXY` / `HTTPS_PROXY` (and `NO_PROXY`), and there is no per-request opt-out. With a proxy set, the request is still addressed to the checked IP, but the proxy makes the connection. The proxy is then the trust boundary: it must not reach private ranges on the gateway's behalf.

**Not covered yet.** Panel and portal OIDC login (`src/gateway/panel/auth/oidc.ts`) and the remote-brain MCP transport (`src/knowledge/remote/brain-client.ts`) still use the plain `fetch`.

#### Breaking change

Before this policy, OAuth fetches used the plain `fetch`. Now, by default:

- discovery, registration, code exchange and refresh against `http` or private-range hosts **fail**. This includes in-cluster IdPs and MCP servers, the remote brain's IdP (its token refresh goes through the same code), and servers on a tailnet (`100.64.0.0/10`);
- discovery no longer follows redirects. A server that answered the first probe with a 3xx now falls through to the well-known metadata URLs, and fails if those are not served either.

**Recovery:** list the affected hosts in `SLAUDE_OUTBOUND_INTERNAL_HOSTS` and restart the gateway. Stored credentials are not deleted. A refused refresh is reported as a transient failure, not as a revoked grant, so connections recover once the host is listed and nobody has to reconnect.

The [MCP bridge](../deploy/mcp-bridge.md) sends every request to a persona's remote MCP servers through the same policy, pinned to each server's configured origin. Its per-request timeout and response cap come from the `SLAUDE_MCP_BRIDGE_*` variables below instead of the 10 s / 1 MiB defaults.

### MCP bridge <a id="mcp-bridge"></a>

Gateway-side limits of the [MCP bridge](../deploy/mcp-bridge.md) (gateway role only; read per call). A value that is not a positive integer is refused.

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `SLAUDE_MCP_BRIDGE_ALLOW_FILE_CONFIG` | No | `0` | `1` also bridges servers defined in FILES under `$SLAUDE_HOME` (the global `.mcp.json`, `personas/<name>/mcp.json`). Off by default: that directory is writable by agent turns, so only the managed persona's configuration (stored encrypted in the database) is bridged. Anything but `0`/`1` is refused. |
| `SLAUDE_MCP_BRIDGE_ENV_ALLOW` | No | `""` | With the file opt-in, the comma-separated variable names a file's `${VAR}` placeholders may expand. Every other placeholder stays as written (its name is logged once). Gateway-only variables are never expanded. |
| `SLAUDE_MCP_BRIDGE_TIMEOUT_MS` | No | `50000` | One deadline per bridged call, in milliseconds, covering the wait for a slot, opening the session, a refresh and its retry. Keep it shorter than any ingress or proxy timeout in front of the gateway. A server's own `timeout` in its configuration can only lower it. |
| `SLAUDE_MCP_BRIDGE_SESSION_CONCURRENCY` | No | `4` | Upstream calls in flight at once for one thread's session on one server. |
| `SLAUDE_MCP_BRIDGE_OWNER_CONCURRENCY` | No | `8` | Upstream calls in flight at once for one identity (one persona's agent, or one person) on one server. Further calls wait for a slot within the deadline. |
| `SLAUDE_MCP_BRIDGE_IDLE_MS` | No | `300000` | A pooled upstream session unused this long is closed and reopened on the next call. |
| `SLAUDE_MCP_BRIDGE_MAX_REQUEST_BYTES` | No | `1048576` | Largest body a node may send for one bridged call; larger is refused with `413`. |
| `SLAUDE_MCP_BRIDGE_MAX_RESULT_BYTES` | No | `1048576` | Largest tool result returned to the agent. Above it the text is kept up to the limit and a `[result truncated by the MCP bridge: …]` line is appended; images and structured content are dropped. |
| `SLAUDE_MCP_BRIDGE_MAX_TOOLS` | No | `500` | Most tools listed for one bridged server. |
| `SLAUDE_MCP_BRIDGE_MAX_LIST_BYTES` | No | `1048576` | Most bytes of tool definitions listed for one bridged server. Over either list cap paging stops and a `[tool list truncated by the MCP bridge: …]` notice is added to the server's instructions. |

### Brain (knowledge base and memory) <a id="brain"></a>

The brain is the gbrain engine behind the memory tools (`memory_*`, with `kb_*` aliases) and episodic memory (`src/knowledge/`). In the gateway topology it runs on gateways only; nodes reach it through `/v1/tools/kb/*` and `/v1/tools/memory/*`.

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `SLAUDE_BRAIN_DISABLED` | No | unset | `1` turns the brain off: no memory page tools (only `memory_stores` / `memory_search_stores`) and the flat sqlite memory store. |
| `SLAUDE_MEMORY_TOOL_ALIASES` | No | `1` | `0` stops mounting the deprecated `kb_*` aliases of the memory tools (`kb_memoize`, `kb_search`, `list_kbs`, ...) on the `slaude_kb` MCP server, in-process and on nodes, so the model sees only the `memory_*` names (set it on gateways and nodes alike). Leave it on while sessions started before the rename may resume: they call the old names. The REST tool plane (`/v1/tools/kb/<name>`) accepts the old names either way. |
| `SLAUDE_BRAIN_ENGINE` | Gateway topology | `pglite` | `pglite` (embedded, single writer, in `SLAUDE_BRAIN_HOME`) or `postgres`. A gateway refuses to boot on `pglite`: it is single-writer and clears locks it finds at boot, so replicas on the shared volume would corrupt it. |
| `SLAUDE_BRAIN_DATABASE_URL` | With `postgres` | none | **Gateway only.** The brain's own database (the `vector`, `pg_trgm` and `pgcrypto` extensions; see `deploy/postgres-init/10-brain-database.sql`). Kept separate from slaude's schema. |
| `SLAUDE_BRAIN_HOME` | No | `$SLAUDE_HOME/brain` | The brain's home: gbrain's `config.json` and, on `pglite`, its database. |
| `SLAUDE_BRAIN_CYCLE` | No | `03:00` | Local time (`HH:MM`) of the nightly maintenance cycle, or `off`. The cycle refreshes each KB first: it fetches the KB, then imports it only if its commit changed. |
| `SLAUDE_BRAIN_TAKEOVER` | No | on | `0` stops a booting process from clearing a brain lock it finds (a stale lock is cleared by default, since one process owns one brain). |
| `SLAUDE_BRAIN_MODE` | No | `local` | `remote` sends brain calls to a separate `slaude brain-server` over OAuth-protected MCP instead of the in-process engine. |
| `SLAUDE_BRAIN_URL` | With `remote` | none | URL of the remote brain MCP server. |
| `SLAUDE_BRAIN_TOKEN` | No | none | **Gateway only.** Non-interactive bearer for the remote brain (bootstrap and testing); otherwise run `slaude brain connect`. |
| `SLAUDE_BRAIN_IMPORT_TOKEN` | For brain migration | none | **Gateway only.** Bearer for `/brain-import`, the endpoint that writes an exported brain bundle into a persona's memory. At least 32 characters and different from the node token, or it counts as unset. Unset = the route does not exist (404 for every path and method). Mounted on the `gateway` and `mono` roles, never `node`; a node refuses to boot holding it and the agent child never inherits it. On `mono` the agent child can read it, so set it only for the duration of the import. See [Brain migration](../deploy/brain-migration.md). |
| `SLAUDE_BRAIN_SERVER_PORT` / `SLAUDE_BRAIN_SERVER_HOST` | No | `4319` / `0.0.0.0` | Listen address of `slaude brain-server`. |
| `SLAUDE_BRAIN_PUBLIC_URL` | No | none | The brain server's external base URL (protected-resource metadata and redirects). |
| `SLAUDE_BRAIN_OIDC_ISSUER` / `SLAUDE_BRAIN_OIDC_AUDIENCE` | No | none | Issuer (JWKS and `iss` check) and expected audience for the brain server's bearer tokens. |
| `SLAUDE_BRAIN_AUTH_DISABLED` | No | unset | `1` skips token verification on the brain server. Trusted networks and local development only. |
| `SLAUDE_AGENT_ID` | No | the Slack bot user id | The agent's identity, anchoring its private `agent-<id>` brain slice. Read from the environment first, then `auth.test` at boot, then `default`. In the gateway topology each persona's slice comes from the persona itself; slaude also sets this on each agent child. |
| `SLAUDE_MEMORY` | No | brain | `sqlite` uses the flat sqlite turns store for episodic memory instead of the brain. |
| `SLAUDE_KB_GRANT_TTL_MS` | No | `28800000` (8 h) | How long a manager's approval of a KB write stands for further writes by the same trusted writer, so the approval card is not repeated. `0` cards every write. Destructive and manager-tier operations always card. |
| `SLAUDE_MCP_CARD_TTL` | No | `24h` | Lifetime of a `Connect <server>` card's pending row: `30m`, `12h`, or `permanent`, at most 24 h. Invalid values log a warning and use 24 h. |

### Voice mode <a id="voice"></a>

Voice mode lets the agent talk in a live call through a browser tab and a browser audio pipe (an audio provider; see the [voice mode guide](../guides/voice-mode.md) for the audio contract). Off unless enabled **and** both the key and the audio-origin allowlist are set: the allowlist is deny by default. In `mono` the process reads these itself; in the gateway topology only the **gateway** sets them and ships a voice block to nodes in the runtime bundle (nodes never read voice variables).

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `SLAUDE_VOICE_ENABLED` | No | `0` | `1`, `true` or `yes` turns voice mode on. |
| `SLAUDE_VOICE_MODEL` | No | `openai/gpt-realtime` | Provider-qualified voice model: `openai/…`, `openai-live/…` (GPT-Live) or `gemini/…`. A bad value fails loudly. |
| `SLAUDE_VOICE_NAME` | No | provider default | Voice name passed to the provider; `voice_start` may override it per call. |
| `SLAUDE_VOICE_API_KEY` | With voice | none | The voice provider key. **Gateway only** in the gateway topology: it reaches nodes only inside the voice bundle, a node refuses to boot holding it, and no agent child inherits it (the voice-loop child gets it in its own environment). |
| `SLAUDE_VOICE_AUDIO_ALLOWED_ORIGINS` | With voice | empty (deny) | Comma-separated audio-origin allowlist. Each entry is an exact origin (`https://audio.example.com`, optional port) or a scheme plus host wildcard (`https://*.example.com`: one or more labels under the domain, never the bare domain or a lookalike suffix). No path, query, userinfo or bare `*`; scheme and port match exactly, default ports normalised. `voice_start`'s stream and clear URLs must be absolute and match an entry. No `%`, empty labels, or wildcard over a common public suffix (`*.co.uk`, `*.github.io`; a short built-in list, not the full Public Suffix List). Unset or empty turns voice off with one log line; set but empty is a deliberate deny that the deprecated alias cannot override; a malformed entry is a loud error and voice off. Not a secret: shipped to nodes in the voice bundle (gateway and nodes must both run v0.45.0-rc.4 or later). |
| `SLAUDE_VOICE_AUDIO_ALLOWED_HEADERS` | No | `X-Browser-Session` | Route header names `voice_start` may pass (case-insensitive). `Authorization`, `Cookie` and `Host` can never be listed; a list naming one is invalid and voice stays off. |
| `SLAUDE_VOICE_AUDIO_REQUIRED_HEADERS` | No | `X-Browser-Session` | Route headers that must be present and non-empty; a subset of the allowed headers. Empty requires none. |
| `SLAUDE_VOICE_WORKBENCH_URL` | No | none | **Deprecated.** Seeds the allowlist with its origin when `SLAUDE_VOICE_AUDIO_ALLOWED_ORIGINS` is unset (with a warning); ignored, with a warning, when the allowlist is set, even to empty. |
| `SLAUDE_VOICE_MAX_MINUTES` | No | `120` | Hard cap on one call; it ends with `max_duration`. |
| `SLAUDE_VOICE_STALE_SEQ` | No | `6` | A `now` utterance more than this many transcript lines behind the conversation is downgraded to the next pause. |
| `SLAUDE_VOICE_TENANTS` | No | empty | Gateway only. Comma-separated tenant ids, or `*`, that receive the voice block. Empty means no tenant gets voice. Not used in `mono`. |

### Decision gate <a id="decision-gate"></a>

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `SLAUDE_DECISION_CONFIG` | No | unset (gate `off`) | One JSON object configuring the decision gate, which decides before an LLM turn whether a Slack message deserves one. **Gateway only**: a node refuses to boot holding it, and no agent child inherits it. Unset or `{}` means gate `off` and no adapter, which is today's behaviour exactly. Unknown top-level keys are rejected. Invalid JSON or a failed validation logs one boot line naming the field (never its value) and leaves the gate `off`; the process never crashes over this config. Fields below. |

| Field | Values | Default |
|-------|--------|---------|
| `timeoutMs` | integer > 0; an adapter call that takes longer falls back to the rules decision | `800` |
| `gate.mode` | `off` (today's behaviour), `shadow` (decide and log what it would do, act as `off`), `on` (act on the decision) | `off` |
| `gate.tAct` | 0 to 1; the confidence an answer needs before the gate acts on it | `0.8` |
| `gate.contextMessages` | integer > 0; recent thread messages sent with the decision | `8` |
| `adapter` | an object whose `type` names a registered adapter; each adapter validates the rest of its block. Absent or `null`: no adapter, and the gate uses the rules decision | absent |
| `adapter` when `type` is `anthropic` | `model` (optional, default `claude-haiku-5-5`; required when `ANTHROPIC_BASE_URL` is not the public API, else the adapter is disabled at boot), `apiKey` (optional secret reference, below; when set it is sent as `x-api-key` and preferred over the provider variables); no other key. Answers with a small model on the gateway's own model provider, using `ANTHROPIC_API_KEY` (or `ANTHROPIC_AUTH_TOKEN`, or `CLAUDE_CODE_OAUTH_TOKEN`) and `ANTHROPIC_BASE_URL` as the agent's own turns do: no new secret. Without any of those credentials the adapter is disabled at boot. Recommended `timeoutMs`: `4000` | none |
| `adapter` when `type` is `jev` | `url` (default `https://api.typesafe.ai/v1/systemone`), `model` (default `jev-latest`; pin a version once validated), `apiKey` (required) | none |

`apiKey` (required for `jev`, optional for `anthropic`) is a secret reference, never a value: `env://PERSONA_<NAME>` or `vault://...` (the reference grammar of [provider credentials](../deploy/provider-credentials.md); env references must name a `PERSONA_*` variable). A literal is rejected. The reference is resolved at boot by the gateway's secret resolver; if it does not resolve, the gate keeps its configured mode and uses the rules decision. `TYPESAFE_API_KEY` is also gateway-only. Selecting an adapter sends thread text outside the deployment, so it is an explicit operator choice.

```json
{
  "timeoutMs": 800,
  "gate": { "mode": "shadow", "tAct": 0.8, "contextMessages": 8 },
  "adapter": { "type": "jev", "url": "https://api.typesafe.ai/v1/systemone", "model": "jev-latest", "apiKey": "env://PERSONA_TYPESAFE_API_KEY" }
}
```

An example with the `anthropic` adapter, for implicit engagement only (the mention-path gate stays off):

```json
{ "timeoutMs": 4000, "gate": { "mode": "off" }, "adapter": { "type": "anthropic", "model": "claude-haiku-5-5" } }
```

Metrics: `slaude_decision_requests_total{adapter,outcome}` (outcome `ok`, `timeout` or `error`), `slaude_gate_decisions_total{action,source,mode}` and, in shadow mode, `slaude_gate_shadow_disagree_total{would,actual}`. Each decision logs one `[gate]` line with the mode, source, adapter, action, latency, the event key and each answer's value and confidence; message text is never logged.

### Implicit engagement <a id="implicit-engagement"></a>

Lets an agent take part in a channel without an @mention. **Phases 0 and 1 are observe only**: they count and log what the agent would have done, and what a classifier would have said, and change nothing the agent does. The guide ([Joining in without an @mention](../guides/engagement.md#17-joining-in-without-an-mention-implicit-engagement-phase-0)) explains the ladder (safety rules, then the classifier) and how to read the counters. Keys in the persona's `agent.yaml`:

| Key | Values | Default | What it does |
|-----|--------|---------|--------------|
| `aliases` | list of up to 8 names | none | Other names the agent answers to. Each is one word of letters and digits, 3 to 32 characters, not a common word, not the agent's own name, not repeated (case and width ignored), one script (no Latin and Cyrillic mix). No other persona may claim the same name. |
| `channels.<ref>.engage.level` | `mention`, `addressed`, `contribute` | `addressed` when the channel is `proactive: true` (unless `SLAUDE_ENGAGE_PROACTIVE_DEFAULT=off`), else `SLAUDE_ENGAGE_DEFAULT`, else `mention` | `mention`: only when mentioned or already engaged in the thread. `addressed`: also when a message is in effect said to the agent. `contribute`: also when it plausibly has something to add. A restricted channel is always `mention`. An explicit level always wins over the proactive default. |
| `channels.<ref>.engage.mode` | `shadow`, `on` | `shadow` | `shadow` decides and logs but acts as `mention` does. `on` (phase 2) makes the agent take part when the decision is run, without a mention, in that channel. Independent of the decision gate's `gate.mode`. See [Joining in without an @mention](../guides/engagement.md#phase-2-acting-mode-on). |

Unknown keys under `engage` are rejected. A channel with no `engage` key uses the deployment default. Adding `aliases` or `engage` changes nothing at the default level.

Metrics (phases 0 to 2):

- `slaude_engage_act_total{tier,outcome,level}`: one per run decision in a channel whose mode is `on`. `tier` is `1` or `3`; `outcome` is `acted`, `lost_claim`, `cap`, `forced_shadow`, `classifier_pass` or `error`; `level` is `addressed` or `contribute`. There is no channel label. An acted run logs `[engage] act channel=<id> level=<level> tier=<n> source=<rules|classifier> reason=<reason> ts=<ts> persona=<name> site=<drop|channel_session>`.
- `slaude_engage_total{tier,outcome,level}`: one per observed message. `tier` is `0`, `1`, `3` or `existing`; `outcome` is `pass`, `run`, `classify` or `existing`; `level` is `addressed` or `contribute`. Counted per Slack app copy of a message.
- `slaude_engage_truncated_total`: messages whose text was cut to the ladder's 4,000 character bound.
- `slaude_engage_classifier_total{result,reason,level}`: one per shadow classifier outcome, counted once per message (one app copy owns the call). `result` is `run` or `pass` (what the classifier would have done; nothing acts on it); `reason` is `answer`, `budget`, `breaker`, `timeout`, `error`, `noadapter` or `input`; `level` is `addressed` or `contribute`. There is no channel label.

Each observation logs `[engage] phase0 channel=<id> level=<level> tier=<tier> would=<outcome> reason=<reason> classifier=<queued|skip:<why>>`, and each shadow classifier outcome logs `[gate] engage implicit=<level> tier=<n> action=<run|pass> actual=pass reason=<reason> ms=<ms> key=<channel>:<ts>`, neither with message text. With no adapter configured there is no model call and no history read, and a classify candidate is a counted `noadapter` pass. Nothing is posted.

The decision adapter that answers the classify candidates is deployment configuration (`SLAUDE_DECISION_CONFIG`, see [Decision gate](#decision-gate)), never a per-channel setting. Since this release a configured adapter is built at boot even with `gate.mode` off, so an implicit consult can use it; with the gate off and no adapter configured nothing is built.

### Skills repo & evolution

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `SLAUDE_SKILLS_REPO` | No | `""` | Git repo URL where runtime-created skills are pushed by `sync_manifest`. Accepts `github:owner/repo` shorthand or full `https`/SSH URL. When unset, `sync_manifest` records skills as local-only entries (survive on PVC only). |
| `SLAUDE_BACKGROUND_BUDGET_USD` | No | `1` | Daily USD budget for background learning passes and the skill check, per persona. A persona's `background.budgetUsd` overrides it. User turns are never counted. `0` disables background spend. The budget is kept per agent id (a named persona's Slack user id, else the process agent id from `SLAUDE_AGENT_ID` or auth.test), so every tenant's `default` persona shares one budget. |
| `SLAUDE_BACKGROUND_TIMEZONE` | No | `UTC` | IANA timezone whose midnight-to-midnight day bounds the budget. A persona's `background.timezone` overrides it; an invalid value falls back to `UTC` with a warning. |
| `SLAUDE_PRICE_TABLE` | No | built-in list prices | Per-model token prices (USD per million tokens: `input`, `output`, `cache_read`, `cache_write`), as inline JSON or a file path when the value does not start with `{`. A custom table replaces the built-in one. Lookup is exact after stripping an `anthropic/` prefix and then a trailing `-YYYYMMDD` snapshot date, so `claude-haiku-5-5-20251001` prices as `claude-haiku-5-5`. The built-in table has no prices for retired or legacy models (Sonnet 4, Opus 4/4.1/4.5, Sonnet 4.5, the 3.x line); add them here. Background runs are priced by the model the CLI reports, so an unset or unpriced `SLAUDE_MODEL` still runs; a reported model with no price ends that run as `error` after one turn. Boot logs one warning naming each configured model the table lacks. |
| `SLAUDE_AUTO_EVOLVE` | No | `1` | Auto-evolve after each substantial user turn. When `1`, the manager injects an internal `<auto-evolve>` prompt so the agent decides whether to save or refine a skill. Set to `0` to disable. |
| `SLAUDE_SOUL_PARSE_MAX_TOKENS` | No | `8192` | `max_tokens` budget for the SOUL.md reader used by `personas migrate` and `personas export`. Raise when a slower model needs more headroom (thinking-mode providers emit thinking + text blocks that both count). Non-positive or non-finite values fall back to `8192`. |
| `SLAUDE_SOUL_PARSE_MODEL` | No | `SLAUDE_MODEL` or `claude-haiku-5-5-20251001` | Model `personas migrate` uses to read an old SOUL.md. Defaults to `SLAUDE_MODEL` when set, otherwise `claude-haiku-5-5-20251001`. |
| `SLAUDE_SOUL_CACHE_DIR` | No | `$SLAUDE_HOME/cache` | Where `personas migrate` and `personas export` keep their cache of a model's reading of an old SOUL.md. Nothing at runtime reads it, so a gateway needs no pod-local cache. |

### What background learning changed <a id="learning-visibility"></a>

Every finished run of a learning pass (`skill-check`, `nightly-review`, `lessons-upkeep`, `quiet-moment`, `skill-review`) says what it changed. The code finds this out, never the model.

- **Skills.** A skill check records the skills its turn wrote with `write_skill` (calls that succeeded). The version numbers come from the skill version log: a skill with version 1 is new, a higher version is updated, shown as `v3->v4`. A write that left the content as it was records no version and does not count. On a node deployment the write reaches the gateway through the skill sync, so a version can appear after the run ends and then the check shows no change.
- **Pages.** The pages the shared `memoize` tool saved, counted as it saves each one, and the summary page a quiet-moment run writes. The count says saved, not whether the page was new or an update.
- **Lessons.** The lessons page is read before and after the upkeep run. A line that was not there before counts as added. A line that was rewritten or dropped counts as changed.
- **Coverage.** A nightly review run covers one person or place. It counts as cut short when turns were left out of an over-long transcript, or when a thread hit the brain's 100 entry timeline limit.
- **Retired skills.** The weekly skill review reports the skills it retired.

One log line per finished run, with stable `key=value` fields. A run the budget refused did not run and logs no such line.

```
[background] agent=<id> pass=skill-check outcome=ok cost=0.0912 skills_new=0 skills_updated=1 skills=jira-triage(v3->v4) pages=0
[background] agent=<id> pass=nightly-review outcome=ok cost=0.1021 skills_new=0 skills_updated=0 pages=3 reviewed=1 cut_short=0
[background] agent=<id> pass=quiet-moment outcome=ok cost=0.0210 skills_new=0 skills_updated=0 pages=0 changed=none
```

`changed=none` ends the line of a run that changed nothing. Skill names are cut to letters, digits, dot, dash and underscore before they are logged or shown.

Metrics: `slaude_learning_changes_total{agent,pass,kind}` with `kind` one of `skill_new`, `skill_updated`, `skill_retired`, `page_saved`, `lesson_added`, `lesson_changed` or `none` (a run that changed nothing counts once as `none`), and `slaude_nightly_review_cut_short_total{agent}`.

The summary is stored as a small JSON text in the nullable column `background_runs.changes` (migration 0060), so it survives a restart. `/heartbeat status` reads it. Below the channel lines and the 7 day lines it shows a Learning section for the last day, with a line only for a pass that had a run:

```
*Learning* (last day): 22 skill checks, 2 skills changed (jira-triage v4, ngmis-query new), $2.07
Nightly review: 20 people and places, 14 pages saved, 3 cut short, $1.58
Lessons upkeep: 1 added, $0.02
```

The skill list shows at most five names, then "and N more". Quiet moments and the skill review get a line of their own when they ran. A failed run is counted as failed on its line. Rows written before this release have no change record and count as runs that changed nothing.

### Restarts <a id="restarts"></a>

On boot the process logs one line that says how the previous one ended:

```
[slaude] started 0.47.0 role=gateway; previous process ended: SIGTERM at 2026-12-10T06:00:00.000Z
```

The value is the signal name, `clean` (a normal exit), `exit-<code>` (an exit with a failure code) or `unknown`. `unknown` means no marker was left: a crash, an out-of-memory kill or the loss of a node. It also shows when `$SLAUDE_HOME` does not survive the restart, as with an empty directory on each pod. On shutdown the process logs `received <signal>` first. The marker is the file `$SLAUDE_HOME/.last-exit`, written synchronously at shutdown and read and removed at the next boot. A write that fails never delays the shutdown.

Every role that serves metrics exposes `process_start_time_seconds`, the start time of the process in Unix seconds. A change of that value between scrapes is a restart.

### Domain records <a id="domain-records"></a>

The gateway keeps records for users, the identities bound to them and
channels (see the [domain records field note](../field-notes/2026-11-14-domain-records.md)).
It fills them at boot, after Slack auth, and you can run the same repair by hand
on the gateway or mono host (a node has no database and refuses it):

```sh
slaude domain reconcile [--dry-run] [--json] [--demote-unproven-emails [--apply]] [--fill-pointers]
slaude domain slice-tombstone add <user-id> <source|*> --reason <text> [--by <operator>]
slaude domain slice-tombstone add --source <name> --all-readers --reason <text> [--by <operator>]
slaude domain slice-tombstone remove <user-id> <source|*> --reason <text>
slaude domain slice-tombstone remove --source <name> --all-readers --reason <text>
slaude domain slice-tombstone list [--json]
```

| Flag | Meaning |
|------|---------|
| `--dry-run` | Report what would be created and write nothing. |
| `--json` | Print the report as JSON instead of text. |
| `--demote-unproven-emails` | Names the unproven email section. On its own it changes nothing; the report is printed on every run. |
| `--apply` | With `--demote-unproven-emails`, set verified email bindings that no login proved back to `observed` (a login with proof raises them again). On its own it is a usage error and writes nothing. Not allowed with `--dry-run`, and the gateway's boot reconcile never applies it. |
| `--fill-pointers` | The one flag that writes credential pointers (`mcp_credentials.user_id`): fills EMPTY pointers from each account's user; with `SLAUDE_CREDENTIAL_POINTERS=on` it also repairs pointers that drifted. Not allowed with `--dry-run`. |

The report has these sections besides the created and existing counts:

| Section | Meaning |
|---------|---------|
| `grant subjects` | Stored Slack grants given a subject reference and user. Rows with no single workspace are skipped and counted. |
| `lock teams` | One-on-one locks given the workspace they were taken in, when the tenant has one workspace. |
| `workspace grants` | Workspace grants whose subject is not a team this tenant is connected to. Fix or delete these before the access flip. |
| `unproven email bindings` | Verified email bindings with no proving login, counted per issuer, never an address. |
| `link tokens` | Expired rows purged from the single-use link ledger. |
| `verified slack bindings without a link` | Verified Slack bindings with no `slack_identities` row, counted per team. Report only; nothing is repaired. |
| `slack links without a verified binding` | `slack_identities` rows whose Slack id has no verified binding, counted per team. Report only. |
| `credential pointers` | Person credential rows: how many have an empty pointer, how many differ from the account's user, how many belong to an account with no user yet, and how many `--fill-pointers` filled or repaired. The slice report is printed by the CLI only; the boot reconcile skips it. |
| `slice names claimed by two users` | Memory slice names (`user-...`) that bindings of two live users both produce, shown masked with a user count. Review each; no repair. A person-slice union excludes them. |

Bot ids are skipped (reason `bot`), never given a user.

`slaude domain slice-tombstone` is the operator revoke for the person-slice union
(see the [domain memory and credentials field note](../field-notes/2026-11-15-domain-memory-credentials.md)).
`add <user-id> <source|*>` revokes one `user-` slice name (or every added name, with
`*`) from ONE reader's union; it is keyed on the user record, so it stops applying
if that person relinks their ids to another account (a new user).
`add --source <name> --all-readers` is the source-level revoke: no reader's union
may include that slice, whoever they are and however they are linked; use it for a
mistaken link. Both need a `--reason`, and so does `remove`. The change is audited
as the operator: `--by` is self-asserted, so the OS user that ran the command is
recorded beside it. Output masks the slice name (prefix and length only), so it
shows no Slack id. A row keyed on a merged-away user id still applies to the
survivor. Under `SLAUDE_PERSON_SLICES=union` a tombstone takes effect on the next
read in the process that wrote it, and within a fraction of a second elsewhere.

The command is safe to run again: a second run creates nothing. It exits `0` on
success, `1` if the run fails and `2` for a usage error. A run that created
something or found a conflict (two accounts with one email) writes one
`domain.reconciled` audit event.

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `SLAUDE_SLACK_TEAM_ID` | No | `""` | Read only by `slaude domain reconcile`, and only on sqlite. Comma-separated Slack workspace ids (for example `T0EXAMPLE`) the command attributes Slack ids to. Postgres reads each tenant's installed Slack apps instead and ignores it. With none set on sqlite, rows that carry no workspace of their own are skipped and counted, not guessed. |
| `SLAUDE_ACCESS_SOURCE` | No | `shadow` | Which answer the access decision seam returns, read on every call. `legacy`: the string path only, no resolver. `shadow`: return the legacy answer, also compute the internal-id answer and count and log any disagreement (`slaude_access_shadow_total`). `internal`: reserved for the access flip; behaves as `shadow` in rc.19. An unknown value reads as `legacy`. See [Reading the access shadow metrics](../deploy/access-shadow.md). |
| `SLAUDE_AUTO_MERGE` | No | `on` | Whether a proof (the portal link, or a login with a proven email) merges two user records automatically. `off`, `0`, `false` or `no` turns every automatic merge into a proposal on the console Proposals page and moves nothing. Read on every call. Console approvals are not affected. |
| `SLAUDE_BOUNDARY_WRITE` | No | `on` | Whether writers store `boundary_id` and `locator` beside the Slack columns, and whether the boundary fill runs. `off`, `0`, `false` or `no` stores NULL pairs and makes the fill and the reconciler's boundary stage do nothing. Read on every call. Nothing reads the columns in rc.22, so this only stops new values being written. |
| `SLAUDE_BOUNDARY_TIMEOUT_MS` | No | `300` | Most milliseconds the boundary resolver's background read may take. A slower read counts `slaude_boundary_resolve_total{outcome="timeout"}` and leaves the channel unknown; no turn waits for it. `0` means no timeout. |
| `SLAUDE_BOUNDARY_FILL_INTERVAL_MS` | No | `600000` | How often the gateway's periodic fill completes `boundary_id` and `locator` on rows written without them. `0` disables it. Never runs on a node. |
| `SLAUDE_BOUNDARY_FILL_MAX_ROWS` | No | `2000` | Most rows one fill tick updates across tables (the boot reconciler stage allows this many per table). A tick that hits the cap continues next tick. |
| `SLAUDE_MEMORY_BOUNDARIES` | No | `shadow` | Memory places. `off`: no place is computed and nothing is counted, except that a place already bound while the mode was `on` is still read where it was written (rollback). `shadow` (also unset, empty or any unknown value): where each write would go is computed and counted (`slaude_memory_place_total{surface,decision}`, `slaude_memory_place_unknown_total{reason}`); no write changes. `on` (rc.46): saved pages, the checklist, commitments and channel or DM rules are written to the turn's place and read from it, for the personas `SLAUDE_MEMORY_BOUNDARIES_PERSONAS` names (every persona when that is empty); any other persona behaves as `shadow`. With `on` (rc.47) conversation transcripts and thread summaries are kept in the turn's place, thread history is read place first and then the persona's slice, the nightly review runs once per place, lessons upkeep generalises each place's proposals into `self/lessons`, `read_channel` answers for the turn's own channel and `list_cron_jobs` for the turn's own boundary. Read on every call. |
| `SLAUDE_MEMORY_BOUNDARIES_PERSONAS` | No | (empty) | Comma list of persona names (case-insensitive; the default persona is `default`) that narrows where `SLAUDE_MEMORY_BOUNDARIES=on` applies: the canary. Empty or unset: every persona. A persona outside the list behaves as `shadow`. It never turns anything on by itself. Read on every call. |
| `SLAUDE_CHANNEL_COMPACT` | No | `off` | Channel session auto-compaction. `off` (also unset, empty or any unknown value): nothing is estimated, recorded or run. `shadow`: the gateway keeps an estimate of each proactive channel session's context size (`channel_wake_state`) and counts what it would do (`slaude_channel_compact_total{agent,result}`, `slaude_channel_session_estimate_tokens{agent}`); no compaction runs. `on`: the same, and when a session is over a threshold the gateway runs the CLI's `/compact` in it, with fixed instructions about what to keep. The run is a background run of its own (pass `channel-compact`, scope `channel-compact:<channel>`) that counts in the proactive budget pool, posts nothing and sets no reaction, and a person's message waits for it as it waits for a wake. Its cost shows in `/heartbeat status`, in `slaude_channel_compact_cost_usd{agent}` and in the ledger. Two failures in a row pause that channel for a day and tell the manager once. Read on every call. |
| `SLAUDE_CHANNEL_COMPACT_TOKENS` | No | `60000` | Soft threshold on the estimated size of a channel session. It acts when a turn has just ended and the cache is warm. A channel may override it in agent.yaml (`channels.<ref>.compactAt`; the hard threshold is then twice that value, `0` switches compaction off for the channel). |
| `SLAUDE_CHANNEL_COMPACT_HARD_TOKENS` | No | `120000` | Hard threshold: acts at any check point (a recording, a result, or just before a wake), a cold cache included. A wake that finds the session over it starts a compaction first and runs on a later tick. |
| `SLAUDE_CHANNEL_COMPACT_MIN_GAP_MINUTES` | No | `30` | Least time between two compactions of one channel. |
| `SLAUDE_CHANNEL_COMPACT_MAX_MINUTES` | No | `5` | How long a compaction may hold the channel session. A person's message waits at most this long for it. The run itself cannot be stopped by a dollar cap, so this is its limit; a run still open after an hour is closed as failed. |
| `SLAUDE_CHANNEL_THREADS` | No | `legacy` | How the channel wake treats threads where a channel sets no `threads` key in agent.yaml: `legacy` (today), `own` (the wake hands thread topics to the thread's own session) or `off` (the wake ignores threads). An unknown value reads as `legacy` with a warning. |
| `SLAUDE_THREAD_HANDOVER_QUIET_MINUTES` | No | `30` | Whole minutes (1 to 1440) a thread must be quiet before the wake may hand it over, where a channel sets no `threadsQuietMinutes`. An invalid value reads as 30. |
| `SLAUDE_THREAD_HANDOVER_MAX_PER_WAKE` | No | `2` | Most threads one wake may hand over to their own sessions. Applies where a channel sets `threads: own`. A value that is not a positive whole number reads as 2. |
| `SLAUDE_THREAD_HANDOVER_MAX_PER_DAY` | No | `20` | Most hand-overs one agent may claim in a rolling 24 hours. A released claim does not count. A value that is not a positive whole number reads as 20. |
| `SLAUDE_THREAD_HANDOVER_MAX_USD` | No | `1` | Most one fired hand-over turn may spend, in USD. `0` turns the cap off; the day's proactive pool still applies. |
| `SLAUDE_THREAD_HANDOVER_MAX_TURNS` | No | `20` | Most model turns one fired hand-over turn may take. `0` turns the cap off. |
| `SLAUDE_THREAD_HANDOVER_MAX_MINUTES` | No | `10` | Wall clock in minutes of one fired hand-over turn. `0` turns it off; a node's own turn timeout still applies. |
| `SLAUDE_CHANNEL_STABLE_PREFIX` | No | `off` | Channel sessions only. `off` (also unset, empty or any unknown value): nothing changes. `on`: a channel session's boot-time memory block (its own recent turns, fetched at every boot) is left out of the system prompt once the session resumes, because the transcript already holds those turns and the block changes at every boot, which makes the provider's prompt cache miss the whole transcript. With it on, the tool list and the system prompt of a channel session are the same at every boot (a wake or a normal turn), so only the new messages are fresh input. A first boot, and a boot after a resume miss, still carry the block. A wake's tool limits are unchanged: they are enforced when a tool is called. Other session kinds are never changed. Read on every call. |
| `SLAUDE_MERGE_NOTICE` | No | `on` | Whether a merge sends its Slack notice (one DM to the person and, when a manager or approver grant activates, one to the persona's manager). `off`, `0`, `false` or `no` sends nothing and marks the ledger row `skipped`. The merge itself is unchanged. Read on every call. |
| `SLAUDE_MERGE_POINTERS` | No | `on` | Whether a user merge repoints credential bookkeeping pointers (`mcp_credentials.user_id`) from the merged-away record to the survivor before the old record is deleted. The pointer is never read for a decision, so this changes no credential behaviour. `off`, `0`, `false` or `no` skips the step; `slaude domain reconcile --fill-pointers` fills pointers later. A failure in the step never fails the merge. Read on every call. |
| `SLAUDE_PERSON_SLICES` | No | `off` | Person-slice union for memory READS (slice F). `off` (also unset, empty or any unknown value): nothing runs and every memory and knowledge scope is exactly rc.21's. `shadow`: the legacy scope is still used; in the background the gateway computes which `user-` slices a person who proved several Slack ids could read, compares with the legacy own slice and counts it (`slaude_person_slices_shadow_total{site,outcome}`, `slaude_person_slices_failures_total`, `slaude_person_slices_ms`); a disagreement is logged once per site and reason per minute with counts only. `union` (rc.25): the speaker's, or the job token's `runAs` person's, other Slack ids whose bindings are verified (the acting one too) add their `user-` slices to the read set; an observed or declared id contributes nothing, a name another user also produces is excluded, a thread locked by someone else stays public-only, and a failure or the 250 ms bound falls back to the own slice. Writes never change. Operator tombstones (`slaude domain slice-tombstone`) are honoured. An added slice needs a row in the link table (`slack_identities`) for an account of the same user, so an unlink whose binding cleanup failed still cuts it, and is held for `SLAUDE_PERSON_SLICES_HOLD_HOURS`. Read on every call. Rollback: set it to `shadow` or `off`. |
| `SLAUDE_PERSON_SLICES_HOLD_HOURS` | No | `24` | The hold on an ADDED Slack id under `SLAUDE_PERSON_SLICES=union`: its slice joins a union only once the binding's own `verified_at` is older than this many hours. The link token is a 15 minute bearer token, so a link redeemed by the wrong person must not open the linked id's whole private slice to the account's other ids at once; the hold is the window to unlink, undo a merge, or tombstone it. `0` disables the hold. An unknown value reads as 24. The new link is audited (`slice.union_link`) when the union or its shadow is on. Read on every call. |
| `SLAUDE_CREDENTIAL_POINTERS` | No | `off` | Whether a person's credential write and a login or link record the bookkeeping pointer `mcp_credentials.user_id`. Off: no credential write does any extra work (`slaude domain reconcile --fill-pointers` fills pointers on demand). On: the pointer is recorded after the write has committed, in the background, never awaited (a token refresh does not wait for it), and a login or link updates it under a short lock timeout. Nothing reads the pointer for a decision either way. Read on every call. |
| `SLAUDE_BOX` | No | `off` | Gateway. Whether boxes are applied. `off` (also unset): a sync validates and stores `boxes/` and a persona's `box` key, and nothing reads them; no session, bundle or route changes. `on` (also `1`, `true`, `yes`): each session of a persona that names a box is pinned to the box's current image digest at its first dispatch, its turns go only to a node that offers the box's sandbox tier, and its runtime bundle carries the box. A box that cannot be read or verified refuses the turn; it is never run unboxed. |
| `SLAUDE_BOX_DEFAULT` | No | unset | Gateway. The box of a persona that names none. Unset: such a persona stays unboxed. Read only when `SLAUDE_BOX` is on. The name `default` resolves to the box shipped in the slaude image when the deploy repository defines no `boxes/default` and the image carries `/app/boxes/default/image.ref` (written at image build from the `BOX_DEFAULT_IMAGES` build argument; an image built without it has no built-in box). See [Boxes](../deploy/boxes.md#the-default-box). |
| `SLAUDE_BOX_UNBOXED` | No | `allow` | Gateway. What happens to an agent that names a box and cannot be boxed, because its provider credential is of a form no box can use. `allow`: it runs unboxed and the sync warns. `refuse`: its turns are not run (the thread is told why), a node is refused its runtime bundle, and a sync that would deploy such an agent fails with a 422, dry run included. Any other value is an error. Read only when `SLAUDE_BOX` is on. Today every credential form is treated as usable from a box, so this switch has nothing to act on until the provider proxy spike removes one. |
| `SLAUDE_BOX_TIER` | No | `none` | Node. The sandbox tier this node offers: `none`, `bwrap` or `gvisor`. `none` advertises nothing and the node runs sessions as it always has. Any other value advertises `box/1` and every tier at or below it. An unknown value stops the node rather than being read as `none`. On another tier the node runs its sandboxes through the box supervisor (`SLAUDE_BOXD_SOCKET`) and refuses to start when the supervisor does not answer or cannot run the tier, because it would advertise a sandbox it cannot start. The node process shares a session's files with its sandbox, so it must be able to read and write what the sandbox's user writes: root on either tier, or uid 10001 (the agent user of every box image) on `gvisor`. Not run on a cluster yet: leave it at `none` outside a test. |
| `SLAUDE_BOXD_SOCKET` | No | `/run/slaude-box/boxd.sock` | Node and box supervisor. The supervisor's control socket, on a volume both containers mount. |
| `SLAUDE_BOXD_MOUNT_ROOTS` | No | unset | Box supervisor. Colon-separated directories a box may be given read-write (workspaces, config homes); the same as repeating `--mount-root`. The box directory is always one. A request that names a path outside them is refused after `realpath`. |
| `SLAUDE_BOXD_RO_ROOTS` | No | unset | Box supervisor. Colon-separated directories a box may be given read-only only (the image's own `/app`, for the agent's CLI and the built-in plugin); the same as repeating `--ro-root`. |
| `SLAUDE_BOX_INIT_DIR` | No | `/usr/local/lib/slaude-box` | Box supervisor. The directory that holds the compiled `box-init` and nothing else; it is mounted read-only into every box. |
| `SLAUDE_BOXD_CLIENT_UID` | No | unset | Box supervisor. The node process's uid when it is not root: the control socket and each process's stdio socket are given to it. |
| `SLAUDE_BOX_DIR` | No | `/var/lib/slaude-box` | Node. Where box images, live sessions' homes, parked sessions and the fetch spool live. Read only on a node that offers a sandbox tier. |
| `SLAUDE_BOX_IMAGE_BUDGET_MB` | No | `15360` | Node. Disk for unpacked box images. Above it the least recently used image that no session on the node needs is removed. `0`: never remove. |
| `SLAUDE_BOX_REGISTRY_AUTH` | No | unset | Node. `user:password` for the registry box images are pulled from. A node secret: read by the node process only, never passed to a box or to the agent's child process. |
| `SLAUDE_BOX_PREWARM_TIMEOUT_SEC` | No | `120` | Node. How long a starting node waits for its labels' current box images before it reports ready and fetches the rest on demand. |
| `SLAUDE_BOX_PULL_TIMEOUT_SEC` | No | `180` | Node. How long a turn waits for an image its node does not hold. Past it the turn fails with a fixed notice; it never runs without its sandbox. |
| `SLAUDE_NODE_MAX_BOXES` | No | `8` | Node. Most sandboxes running at once on this pod. Checked at start against the supervisor container's memory limit and the box data volume; a pod too small for it refuses to start. A guess until sandbox density is measured. |
| `SLAUDE_BOX_MEMORY_BUDGET_MB` | No | 85 percent of the supervisor's memory limit | Node. Memory the boxes may reserve in total. |
| `SLAUDE_BOX_SANDBOX_OVERHEAD_MB` | No | `150` | Node. Added to each box's reserve for the sandbox's own processes. A guess until it is measured. |
| `SLAUDE_BOX_PRESSURE_IDLE_SEC` | No | `60` | Node. How long a warm session must be idle before it may be parked early to make room for another. |
| `SLAUDE_BOX_PARK_BUDGET_MB` | No | half the box data volume, or what it has left after images and live sessions | Node. Disk the parked sessions' files may hold. Above it the least recently used parked session is dropped (it is already saved). |
| `SLAUDE_BOX_REGISTRY` | No | unset | The pipeline that runs `personas render`, not the gateway. The registry and repository prefix images built from `image.build` are pushed under, for example `ghcr.io/example/boxes`. Needed only when a box uses `image.build`. No scheme, tag or credentials: the pipeline's own registry login is used. |

### Memory places <a id="memory-places"></a>

The switch is `SLAUDE_MEMORY_BOUNDARIES` (with the canary list `SLAUDE_MEMORY_BOUNDARIES_PERSONAS`, above). One operator command
exists for the transition (rc.47). It runs on the gateway or mono host (a node has no database) and, with a local brain, with no
other slaude process holding it open:

```sh
slaude memory-places move [--apply] [--persona <name>] [--json]
```

| Flag | Meaning |
|------|---------|
| (none) | Dry run, the default. Finds the pages of the persona's own slice (`agent-<id>`) that belong to one place: a channel's checklist (`self/heartbeat/<channel>`), a thread's `conversations/<session>` page with its summary, and a commitment whose `thread` names a channel. Prints counts and slugs, never page text, and writes nothing. Every other page is listed as a review list and stays persona-wide. A page whose channel is not known in exactly one workspace is on the review list too. |
| `--apply` | Copies each page into its place (binding the place in the registry first), a conversation with its timeline. It never deletes an original in this release and never overwrites a page the place already holds, so it is safe to rerun; a page the place holds with other text, or a conversation the place holds fewer turns of, is reported as a conflict and left as it is. Exit 1 when any copy failed. |
| `--persona <name>` | The persona whose agent slice is moved (default `default`). |
| `--json` | Print the plan and result as JSON (slugs, kinds and statuses, no text). |

### External MCP env references

Any env var referenced via `${VAR}` inside `~/.slaude/.mcp.json` is expanded at load time (see [External MCP](#external-mcp)), except gateway-only variables (the list under `SLAUDE_NODE_BOOT_CHECK`, for example `${SLACK_BOT_TOKEN}` or `${SLAUDE_MASTER_KEY}`). Those are left as written and their name is logged: the file is on a volume agent turns can write. Give an MCP server its own credential variable instead. Common examples:

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `GRAFANA_URL` | No | `""` | Example external MCP server URL, referenced as `${GRAFANA_URL}` in `.mcp.json`. |
| `GRAFANA_API_KEY` | No | `""` | Companion secret, referenced as `${GRAFANA_API_KEY}`. |

```bash
# Full .env example — copy to ~/.slaude/.env and fill in
# --- Slack (required) ---
SLACK_BOT_TOKEN=xoxb-...
SLACK_APP_TOKEN=xapp-...

# --- Slack optional ---
# SLACK_USER_TOKEN=xoxp-...       # presence / post-as-user
# SLACK_POST_AS_USER=false

# --- Provider (pick ONE auth mode) ---
ANTHROPIC_API_KEY=sk-ant-...
# CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-...
# ANTHROPIC_BASE_URL=https://openrouter.ai/api/v1
# ANTHROPIC_AUTH_TOKEN=...
# SLAUDE_MODEL=claude-sonnet-4-6
# ANTHROPIC_MODEL=claude-sonnet-4-6
# ANTHROPIC_SMALL_FAST_MODEL=claude-haiku-5-5

# --- Home ---
# SLAUDE_HOME=~/.slaude
# SLAUDE_DB_PATH=db.sqlite
# SLAUDE_DB=pg
# SLAUDE_PG_URL=postgres://slaude:change-me@localhost:5432/slaude
# SLAUDE_MASTER_KEY=<openssl rand -base64 32>
# SLAUDE_WORKSPACES=workspaces

# --- Sessions ---
SLAUDE_DEFAULT_MODE=ask
SLAUDE_AUTO_ALLOW_TOOLS=Read,Grep,Glob,LS
SLAUDE_IDLE_MINUTES=15
SLAUDE_HEALTH_PORT=8080
# SLAUDE_TOKEN_WARN_PCT=0.8
# SLAUDE_TOKEN_CRITICAL_PCT=0.92
# SLAUDE_FALLBACK_CONTEXT_WINDOW=200000

# --- Approvers fallback (SOUL.md wins when present) ---
SLAUDE_APPROVERS=

# --- Metrics ---
# SLAUDE_METRICS_LABELS=agent=hermes,env=prod
# SLAUDE_METRICS_PER_USER=0

# --- MCP OAuth (loopback by default; set redirect for k8s paste-back) ---
# SLAUDE_OAUTH_REDIRECT_URL=https://slaude.example.com/oauth/paste
# SLAUDE_OAUTH_LOOPBACK_HOST=127.0.0.1
# SLAUDE_OAUTH_LOOPBACK_PORTS=40100-40110
# SLAUDE_OAUTH_SHARED_LOOPBACK=
# SLAUDE_OAUTH_SHARED_LOOPBACK_PORT=3118
# SLAUDE_OAUTH_PUBLIC_URL=
# SLAUDE_OAUTH_STATE_SECRET=

# --- Decision gate (gateway only; off when unset) ---
# SLAUDE_DECISION_CONFIG={"gate":{"mode":"shadow"},"adapter":{"type":"jev","apiKey":"env://PERSONA_TYPESAFE_API_KEY"}}
# PERSONA_TYPESAFE_API_KEY=

# --- Skills evolution ---
# SLAUDE_SKILLS_REPO=github:owner/repo
# SLAUDE_AUTO_EVOLVE=1
# SLAUDE_SOUL_PARSE_MAX_TOKENS=8192
# SLAUDE_SOUL_PARSE_MODEL=claude-haiku-5-5-20251001

# --- External MCP vars referenced from .mcp.json ---
GRAFANA_URL=
GRAFANA_API_KEY=
```

---

## Filesystem layout — SLAUDE_HOME <a id="filesystem"></a>

`SLAUDE_HOME` defaults to `~/.slaude` (`src/config/home.ts` → `process.env.SLAUDE_HOME || join(homedir(), ".slaude")`). Every path below is resolved against it — see overrides `SLAUDE_DB_PATH` and `SLAUDE_WORKSPACES` above.

| Path | What it holds |
|------|---------------|
| `~/.slaude/agent.yaml` | The default persona: one file for its identity, access and mandates. Seeded with a starter on first boot of an empty home. See [Persona definition](#soul). |
| `~/.slaude/.env` | Env file auto-loaded by `src/config/env.ts` (`loadDotenv(paths.env)`) without overriding existing `process.env`. Docker compose also reads `./.env` from the repo root. |
| `~/.slaude/.last-exit` | How the last process ended (signal and time), written at shutdown and removed at the next boot. See [Restarts](#restarts). |
| `~/.slaude/.mcp.json` | External MCP servers. Mounted into the container at `/data/.mcp.json` (discovered via session cwd parent chain). See [External MCP](#external-mcp). |
| `~/.slaude/slaude.json` | Dependency manifest — plugins, skills, knowledge bases. See [Manifests](#manifests). |
| `~/.slaude/slaude.lock` | Pinned shas for every manifest entry. See [Manifests](#manifests). |
| `~/.slaude/skills/` | Installed skills — one dir per slug containing `SKILL.md`. Hot-reloaded each turn; mounted as a local plugin (`paths.home` with `skipMcpDiscovery: true`). |
| `~/.slaude/knowledge/` | Installed KB wikis — one dir per label. Fetched and indexed into the brain by the nightly cycle and `/kb refresh`; a KB missing at boot is cloned and indexed then. |
| `~/.slaude/cache/` | Policy embeddings, and the cache `personas migrate` keeps of its reading of an old SOUL.md. Safe to delete. |
| `~/.slaude/workspaces/` | Per-session cwd — `workspaces/<team>-<channel>-<thread>[__persona]/`. Each thread gets its own git worktree-like dir. |
| `~/.slaude/.claude/` | Claude Code config dir (`CLAUDE_CONFIG_DIR`). Holds `installed_plugins.json`, plugin cache, project transcripts (`projects/`). In `/1on1` mode the child is pointed at `$SLAUDE_HOME/oauth/<userId>` for OAuth isolation. |
| `~/.slaude/personas/` | Multi-persona operator-created directory. Presence means multi-bot mode; each named persona has its own `agent.yaml` and `mcp.json` overlay. |
| `~/.slaude/db.sqlite` | `bun:sqlite` — `sessions`, `brain`, `soul_overrides`, `kb_ingest_jobs` tables. Override via `SLAUDE_DB_PATH` for PVC `subPath` mounts. Absent when `SLAUDE_DB=pg`; move an existing file with `bun run migrate-sqlite` (idempotent, `--dry-run` to preview). |

```bash
~/.slaude/
├── SOUL.md              # persona (you author this)
├── .env                 # env — never commit
├── .mcp.json            # external MCP servers
├── slaude.json          # dependency manifest
├── slaude.lock          # pinned shas
├── db.sqlite            # sessions + overrides + jobs
├── cache/
│   └── soul.<sha>.json  # LLM-extracted SoulData cache
├── skills/
│   └── <slug>/SKILL.md
├── knowledge/
│   └── <label>/         # markdown wiki per KB
├── workspaces/
│   └── T111-C222-1700000000.000000/
├── .claude/
│   ├── plugins/
│   │   └── installed_plugins.json
│   └── projects/        # per-session transcripts
└── personas/            # multi-persona (optional)
    └── <name>/
        ├── SOUL.md
        └── mcp.json
```

> **Container note.** When `SLAUDE_HOME` is mounted from a read-only image layer, use `SLAUDE_DB_PATH` and `SLAUDE_WORKSPACES` to place mutable state on a separately-mounted volume. `install.ts` stages clones inside a sibling of the eventual destination (not `$SLAUDE_HOME/.tmp`) so `renameSync` stays on the same filesystem across PVC `subPath` volumes.

---

## Connect broker <a id="connect-broker"></a>

slaude ships two connection models. Understanding which you need avoids over-configuring.

### /1on1 mode (shipped, no extra env)

`/1on1` locks a thread to you + manager and isolates the Claude child's `CLAUDE_CONFIG_DIR` per initiator (`$SLAUDE_HOME/oauth/<userId>`). This is slaude's per-thread contextual MCP story — it works with no broker env. Most teams only need this.

### Connect broker — when you need it

The connect broker exposes **per-user OAuth'd MCP connections** as slaude tools scoped to the calling thread. It is **off by default**. When disabled, no `slaude_connect` tools mount at all — `/1on1` still works but there is no cross-user MCP brokering.

> **Current code:** the broker gate is documented in `README.md` as `SLAUDE_ENABLE_CONNECT_BROKER` + `SLAUDE_ENCRYPTION_KEY`. At the time this page was written those two vars are referenced as the broker's mount condition and the encryption secret (32-byte base64, e.g. `openssl rand -base64 32`), and `src/agent/child-env.ts` scrubs `SLAUDE_ENCRYPTION_KEY` from the SDK child env so it never leaks to the model. If you enable the broker you **must** set both — one without the other leaves the tool unmounted.

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `SLAUDE_ENABLE_CONNECT_BROKER` | No | `""` (off) | Truthy value mounts the `slaude_connect` broker tools. Empty means no broker — no connection tools exposed. |
| `SLAUDE_ENCRYPTION_KEY` | No | `""` | 32-byte base64 encryption key for broker-held OAuth tokens/secrets at rest. Generate with `openssl rand -base64 32`. Scrubbed from the SDK child env (`src/agent/child-env.ts`) — the model never sees it. Required when the broker is enabled. |

```bash
# Connect broker — OFF by default (no tools mounted)
# SLAUDE_ENABLE_CONNECT_BROKER=
# SLAUDE_ENCRYPTION_KEY=

# Enable (both required):
SLAUDE_ENABLE_CONNECT_BROKER=1
SLAUDE_ENCRYPTION_KEY=$(openssl rand -base64 32)   # 32 random bytes, base64
```

> **Key hygiene.** `SLAUDE_ENCRYPTION_KEY` is the encryption-at-rest key for broker-held secrets. Rotate by re-encrypting stored credentials; do not reuse a development key in production. The child-env scrub guarantees the model cannot exfiltrate it via tool args.

---

## Persona definition: agent.yaml <a id="soul"></a>

A persona is defined by one `agent.yaml`: `$SLAUDE_HOME/agent.yaml` for the default persona and `$SLAUDE_HOME/personas/<name>/agent.yaml` for a named one. Everything that decides who may do what (manager, approvers, channel lists, mandates, redaction, proactive settings) is read from it as written, by a parser and a schema, with no model call. The prose that shapes the agent's voice sits in its `soul:` key. Editors get completion and checking from the [published JSON Schema](../deploy/personas-as-code.md#editor-help-and-the-json-schema).

On first boot of an empty home, slaude seeds a starter `agent.yaml` with no manager: fill it in before going live. A persona with a `SOUL.md` and no `agent.yaml` stops the process at boot and names the command that converts it: `bun run personas migrate <name|default>` (see [An agent.yaml on disk](../deploy/personas-as-code.md#an-agentyaml-on-disk)).

The runtime enforces two layers:

- **Runtime baseline** (in code, `RUNTIME_BASELINE` in `loader.ts`): non-negotiable rules about Slack output discipline, formatting, approval, engagement, channel trust, KB-first, skill evolution, and harness overrides. You never author this; a new release can tighten it without touching your persona.
- **Persona** (your `agent.yaml`): who the agent is and what it may do. The `soul:` prose renders inside `<persona>...</persona>` in the system prompt.

Reading an old `SOUL.md` into an `agent.yaml` is the one place a model is still used, and only inside `personas migrate` and `personas export --format agent-yaml`, where a person reviews the result before it is written (provider settings: `SLAUDE_SOUL_PARSE_MODEL`, `SLAUDE_SOUL_PARSE_MAX_TOKENS`, `SLAUDE_SOUL_CACHE_DIR`).

### Fields: what the runtime reads, and where each one lived in SOUL.md

Every field below is optional in the file, but three are **required** for `bun run validate-soul` to pass: `identity.name` (the `name` key), `manager.userId` (`access.manager`) and `mandate` (`mandate.global`). The last column names the SOUL.md section the same thing used to be written in, for reading old files.

| Field | agent.yaml key (was SOUL.md section) | Type | Required | What to write |
|-------|---------------------------|------|----------|---------------|
| `identity.name` | `name` (was `## Identity`) | string | **Yes** | Agent display name |
| `identity.role` | `description` (was `## Identity`) | string | No | One line — e.g. `engineering teammate in #platform` |
| `identity.voice` | `soul` (prose) (was `## Identity`) | string | No | e.g. `terse, direct, no filler. fragments OK.` |
| `manager.userId` | `access.manager` (was `## Reporting`) | `U…` / `W…` | **Yes** | Slack user id of the person the agent reports to |
| `manager.handle` | (none; write it in the soul prose) (was `## Reporting`) | string | No | e.g. `@barock` |
| `backupManager.userId` | `access.backupManager` (was `## Reporting` (Backup manager)) | `U…` / `W…` | No | Fallback manager — same engagement authority as primary |
| `backupManager.handle` | (none) (was `## Reporting`) | string | No | e.g. `@deputy` |
| `allowedChannels` | `access.channels.public` (was `## Allowed channels` / `## Public channels`) | `C…` / `G…` / `D…` ids | No | Public-interaction zones — anyone in the channel can address slaude (public eyes, avoid unsolicited internal dumps) |
| `trustedChannels` | `access.channels.trusted` (was `## Trusted channels` / `## Team channel` / `## Home channel`) | `C…` / `G…` / `D…` ids | No | Internal team channels where slaude operates as a member — engagement identical to allowed, but agent gets `trust="trusted"` and may show MCP servers, skill names, internals |
| `blockedUsers` | `access.blocked` (was `## Blocked` / `## Blacklist` / `## Ignore`) | `U…` / `W…` ids | No | Inbound messages from these users are dropped at the adapter gate — no logs leaked to the agent, no token spend |
| `dmAllowedUsers` | `access.dm` (was `## DM allowlist` / `## Allowed DMs`) | `U…` / `W…` ids | No | Users allowed to DM slaude besides manager/backup. Grants DM chat only — not admin authority |
| `approvers` | `access.approvers` (was `## Approvers`) | `{userId, scope, catchall}` entries | No | Who may approve `request_approval` — see [Approvers](#approvers) |
| `redactPatterns` | `access.redact` (was `## Redaction`) | regex strings | No | JS regex sources (without `/…/` wrappers, without flags) matched global + case-insensitive; substrings replaced with `[REDACTED]` in outbound `reply`/`edit`/upload comments |
| `approvalTimeoutSeconds` | `access.approvalTimeoutSeconds` (was `## Approval timeout`) | integer ≥ 0 | No | Auto-deny `request_approval` blocks after N seconds with no click. `0` or omitted = wait forever |
| `mandate` | `mandate.global` (was `## Mandate`) | string | **Yes** | What the agent is meant to accomplish — drives every turn |
| `values` | `soul` (prose) (was `## Values`) | string[] | No | 1–2 lines of operating principles unique to the persona |
| `channelOverrides` | `mandate.scoped` (boundary `slack:channel:<id>`) and `access.approvers[].channel` (was `## Channel <#Cxxx\|name>` blocks) | `{channel, mandate?, mandateMode?, approvers}` per block | No | Per-channel sub-mandate and approvers, see [Channel overrides](#channel-overrides) |
| `scopeMandates` | `mandate.scoped` (boundary `trust:public`, `trust:trusted` or `dm`) (was `## Scope dm\|public\|trusted` blocks) | `{scope, mandate, mode?}` per block | No | Sub-mandate for direct messages or a channel class, see [Scoped mandates](#scoped-mandates) |

### Required vs warnings — what `validate-soul` checks

`src/soul/validate.ts` implements `validateSoul(data)`:

- **Missing (blocks `ok`):** `identity.name`, `manager.userId`, `mandate` — any empty/absent → `missing: [...]`, exit 1.
- **Warnings (do not block `ok`, but review):**
  - `approvers` empty → `request_approval` falls back to `SLAUDE_APPROVERS` env or accepts anyone.
  - `allowedChannels` + `trustedChannels` both empty → only manager/backup can chat outside DMs.
  - `backupManager.userId === manager.userId` → backup is redundant.
  - Any `redactPatterns` entry that fails `new RegExp(p, "gi")` → rejected as invalid regex.

### Legacy: the SOUL.md section syntax

The sections below are the old SOUL.md syntax. Nothing reads them as structure any more; they are kept so an old file can be read, and `personas migrate` turns them into the keys above. Every list below is **one id per line**, in any of these forms: `<@U0XXXXXXXXX>`, `<#C0123456789|name>`, raw `U0XXXXXXXXX` / `C0123456789`. Trailing `;` starts an inline comment.

```markdown
# Persona

## Identity
- Name: Slaude
- Role: engineering teammate in #platform
- Voice: terse, direct, no filler. fragments OK.

## Reporting
- Manager: U0MANAGER123
- Manager handle: @you
- Backup manager: U0DEPUTY456
- Backup manager handle: @deputy

## DM allowlist
- <@U0TEAMMATE1>
- <@U0TEAMMATE2>

## Redaction
- AKIA[0-9A-Z]{16}                  ; AWS access keys
- ghp_[0-9A-Za-z]{36}               ; GitHub personal tokens
- xox[baprs]-[0-9A-Za-z-]{10,}      ; Slack tokens

## Approval timeout
- 600

## Allowed channels
- <#C0123456789|engineering>
- <#G0123456789|private-ops>

## Trusted channels
- <#C0711111111|squadron-team>

## Values
- Ownership over ceremony. Ship the smallest thing that proves the idea.
- Prefer explicit defaults over clever inference.

## Mandate
- Own the #platform Slack surface. Triage threads, ship fixes, keep context warm so humans can delegate async.

## Approvers
- <@U0MANAGER123>:    anything                ; catchall, always eligible
- <@U0REVIEWER123>:   code changes, repo writes, refactors, dependency bumps
- <@U0DBA123>:        database migrations, schema changes, prod data, SQL
- <@U0SRE123>:        deploys, infra, kubernetes, rollbacks, ingress, CI/CD
- <@U0SECURITY123>:   secrets, credentials, IAM, env vars, OAuth scopes
- <@U0COMMS123>:      external comms, customer messages, emails, social
```

### Approvers <a id="approvers"></a>

Each approver line is `<id-or-mention>: <scope description>` — one per person.

```
- <@U123>: anything                                    → catchall — always eligible
- <@U456>: database migrations, schema changes, SQL    → keyword-matched against the agent's plan summary
- <@U777>: production deploys, infra, kubernetes
- <@U888>: external comms — emails, customer messages
```

**Catchall keywords** (case-insensitive, tested at start of scope): `anything`, `any`, `all`, `*`, `default`, `catchall`, `everything` — marked `catchall: true`, always included.

**Keyword matching** (`src/soul/loader.ts` → `selectApprovers` / `tokenize`): the runtime tokenizes the plan summary and each approver's scope (lowercased, split on `[^a-z0-9]`, crude-stemmed `s|es|ing|ed`, stopword-filtered, minimum 3 chars), then selects every approver whose scope tokens overlap with summary tokens, plus all catchalls. If nothing matches, it falls back to every listed approver so the request is not undeliverable. Comma, dash, and `and` are equivalent separators in scope text.

Fallback chain:

1. `## Approvers` exists → keyword-matched entries from SOUL.md (or channel override when in that channel).
2. No `## Approvers` → `SLAUDE_APPROVERS` env (comma-separated ids, no scopes — all treated as catchalls).
3. Neither → any clicker accepted (only safe for solo / DM workspaces).

This chain is the **default persona's**. A named persona's approvers are its users with the approver or manager role (from its own soul, or the default's approvers when its soul names none, plus console grants), channel-aware and without keyword matching; with none, the default persona's managers. A named persona never falls back to `SLAUDE_APPROVERS` or to any clicker, so with no manager anywhere its card times out denied.

> **Grounding guard.** The extractor verifies every id it returns appears verbatim in the raw `SOUL.md` text (`assertIdsGroundedInPersona` in `extract.ts`). A hallucinated id is thrown rather than widening the allowlist.

### Channel overrides <a id="channel-overrides"></a>

Repeatable `## Channel <#Cxxx|name>` (or raw `Cxxx`/`Gxxx`/`Dxxx`) blocks replace the global `Mandate` and/or `Approvers` when slaude operates in that channel. Replace semantics — absent subsection falls back to global.

The manager and backup manager are always retained as catchall approvers in every channel override (`withManagerApprover` in `extract.ts`) — a channel block can only *add* approvers, never lock the operator out.

```markdown
## Channel <#C0999999999|incidents>

### Mandate
- Own incident triage in #incidents — acknowledge within 2 minutes, keep the timeline, page on-call if needed.

### Approvers
- <@U0INCIDENTLEAD>: anything             ; catchall for this channel
- <@U0DBA123>:       migrations, SQL, schema changes
```

Resolution at runtime: `effectiveSoulForChannel(channelId)` in `extract.ts` starts from the global `soulData()` (runtime overlays preserved), resolves the mandate (see [Scoped mandates](#scoped-mandates)) and replaces `approvers` when the override lists at least one. The effective mandate is injected as a `<channel-mandate>` directive that supersedes the global Mandate for that channel.

### Scoped mandates <a id="scoped-mandates"></a>

The agent has one global `## Mandate`. A **sub-mandate** changes it inside one boundary. Each has a boundary and a mode.

| Boundary | Written as | Applies to |
|---|---|---|
| One channel | `## Channel <#Cxxx\|name>` with `### Mandate` | That channel |
| Public channels | `## Scope public` with `### Mandate` | Channels in *Allowed channels* |
| Trusted channels | `## Scope trusted` with `### Mandate` | Channels in *Trusted channels* (including runtime `/soul` additions) |
| Direct messages | `## Scope dm` with `### Mandate` | DM channels |

| Mode | Effect |
|---|---|
| `override` | Replaces the global mandate. The default when no `Mode:` line is written, so a soul with no `Mode:` line works as it always did. |
| `extend` | The global mandate, plus this addition. |
| `reduce` | The global mandate, plus this narrowing, rendered as a limit that wins over the global text inside the boundary. |

The mode is a `Mode: extend` line first inside `### Mandate`. It is not part of the mandate text. A `Mode:` line that is not first stays mandate text. A first `Mode:` line with any other single word is read as `extend`, so a typo keeps the global mandate instead of replacing it, and `bun run validate-soul` warns about it.

```markdown
## Mandate
- Help the team ship. Draft first, ask before changing shared infrastructure.

## Channel <#C0999999999|incidents>
### Mandate
Mode: extend
- Also own the incident timeline here.

## Scope public
### Mandate
Mode: reduce
- No internal roadmap or infrastructure details.

## Scope dm
### Mandate
- Answer the person's own questions. Do not start work on other channels from a DM.
```

**Precedence.** Only the single most specific match applies, in this order: channel block, then trust class, then dm. Sub-mandates never stack: a channel with `Mode: extend` in *Allowed channels* ignores `## Scope public`. A channel block with no `### Mandate` of its own is not a match, so the next boundary applies.

**Rendered text** is stable and labelled, one label per boundary (`this channel`, `public channels`, `trusted channels`, `direct messages`):

```
<global mandate>

Limit for public channels (this narrows the mandate above and wins over it wherever they conflict):
<narrowing>

```

`extend` reads `Additional mandate for this channel (in addition to the mandate above):` in the same place.

`## Scope` blocks are removed from the raw `<persona>` text of the system prompt, so a turn only reads the scope that applies to it, through the resolved `<channel-mandate>` directive.

A named persona reads its own mandates and blocks (the default persona's are never inherited), and its channel classes are the same lists that admit it (`withAclFallback`). Every reader of a mandate goes through `resolveMandate` in `src/soul/mandate-scope.ts`: the turn's system prompt, the heartbeat and wake prompts, voice calls and the console's Mandates tab.


### Minimal valid agent.yaml

The smallest file that passes `bun run validate-soul`:

```yaml
name: slaude
soul: |
  # Persona
  Own the #engineering Slack surface: triage, ship, keep context warm.
access:
  manager: slack:user:U0MANAGER123
mandate:
  global: Own the #engineering Slack surface: triage, ship, keep context warm.
```

The same persona in the old SOUL.md syntax, which `personas migrate` converts:

```markdown
# Persona

## Identity
- Name: Slaude

## Reporting
- Manager: U0MANAGER123

## Mandate
- Own the #engineering Slack surface — triage, ship, keep context warm.
```

```bash
bun run validate-soul
# [validate] default: ok               → exit 0
# [validate] default: missing required fields:  → exit 1
#   - identity.name
#   - manager.userId
#   - mandate
# [validate] warnings:                 → exit 0, but review
#   - approvers is empty — request_approval blocks will fall back to env or accept anyone
#   - allowedChannels + trustedChannels both empty — only manager/backup can chat outside DMs
```

Add the optional sections above as your workspace grows. Edit `agent.yaml` and restart the gateway to apply it. Runtime overrides (below) apply without one: `soulData()` re-reads them on every call.

### Runtime overrides without redeploy <a id="runtime-overrides"></a>

Managers can mutate ACLs at runtime without editing `agent.yaml` or restarting. The `soul_overrides` sqlite table (effective view = `(base ∪ adds) − removes` per field) backs two surfaces:

- Slash: `/soul trust <#Cxxx>` / `/soul allow <#Cxxx>` / `/soul block <@Uxxx>` / `/soul dm <@Uxxx>` and their remove counterparts.
- MCP: `slaude_soul_override` with the same `FIELD_ALIASES` (`trust`→`trustedChannels`, `allow`→`allowedChannels`, `dm`→`dmAllowedUsers`, `block`→`blockedUsers`).

Validation (`src/soul/overrides.ts` → `mutateOverride`): id shape (`^[CGD][A-Z0-9]+$` for channels, `^[UW][A-Z0-9]+$` for users), self-lockout guard (refusing to block the manager), authority check performed by the caller.

```bash
# Runtime ACL examples (Slack slash)
/soul trust <#C0711111111|squadron-team>   # add to trustedChannels
/soul block <@U0NOISY999>                  # block a noisy user in an otherwise trusted channel
/soul dm <@U0TEAMMATE1>                    # allow DM from a teammate
```

---

## Dependency manifests — slaude.json & slaude.lock <a id="manifests"></a>

`slaude.json` and `slaude.lock` live at `~/.slaude/slaude.json` and `~/.slaude/slaude.lock`. They are the declarative dependency surfaces for **plugins, skills, and knowledge bases** — MCP is deliberately excluded and stays in `.mcp.json`.

Schema lives in `src/config/manifest-schema.ts`; installer is `src/cli/install.ts` (`bun run install-deps` / `slaude install`).

### slaude.json

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `plugins` | `PluginEntry[]` | No | CC plugins — marketplace git + plugin name + ref. |
| `skills` | `SkillEntry[]` | No | Skills — `source` (Vercel-style), or `git`+`ref`, or local `slug`. Mixed modes are invalid. |
| `knowledge` | `KnowledgeEntry[]` | No | KB wikis — `label` + optional `git`+`ref`. Mixed `git`/`ref` invalid. |
| `slaude_skills` | `SlaudeSkillsTarget` | No | Reserved target for slaude-owned skills manifest (optional). |
| `slaude_knowledge` | `SlaudeKnowledgeTarget` | No | Reserved target for slaude-owned knowledge manifest (optional). |

**Entry shapes:**

```typescript
// Plugin — explicit marketplace git + plugin name + ref
{ marketplace: "github:owner/repo" | "https://…", plugin: "my-plugin", ref: "v1.2.3" }

// Skill — three mutually exclusive modes
{ source: "owner/repo" }                          // vercel-style, ref defaults to "main"
{ source: "owner/repo/skill-path" }               // path inside repo
{ source: "owner/repo@ref" }                      // pinned ref
{ source: "owner/repo/skill-path@ref" }
{ git: "github:owner/repo", ref: "main" }         // git-backed
{ slug: "local-skill" }                           // local (no git)

// Knowledge — label + optional git
{ label: "my-kb", git: "github:owner/repo", ref: "main", path: "wiki" }
{ label: "local-kb" }                             // local
```

Source → git resolution (`resolveSkillSource`): `owner/repo[/path][@ref]` → `{ git: "github:owner/repo", ref: "<ref or main>", path?: "<path>" }`. Slug resolution falls back to last path segment or repo name lowercased.

**Full example:**

```json
{
  "plugins": [
    { "marketplace": "github:example/marketplace", "plugin": "my-plugin", "ref": "v1.2.3" }
  ],
  "skills": [
    { "source": "example/repo/my-skill@v1.0.0" },
    { "git": "github:example/other-repo", "ref": "main" },
    { "slug": "local-helper" }
  ],
  "knowledge": [
    { "label": "team-wiki", "git": "github:example/team-wiki", "ref": "main" }
  ]
}
```

### slaude.lock

Pinned shas produced by `bun run install-deps`. Every entry records the resolved 40-char `sha` so builds are reproducible.

| Field | Type | Description |
|-------|------|-------------|
| `version` | `1` | Lockfile version literal. |
| `generated_at` | ISO datetime | When the lock was written. |
| `marketplaces` | `Record<string, {sha, plugins}>` | Deduped by `marketplace@ref` — plugin versions come from `marketplace.json`, not the git ref. |
| `skills` | `Record<slug, {git, ref, sha, path?}>` | 40-char sha per skill. |
| `knowledge` | `Record<label, {git, ref, sha, path?}>` | 40-char sha per KB. |

**Installer flags:**

| Flag | What it does | Exit codes |
|------|--------------|------------|
| `bun run install-deps` | Install missing entries, respect lock shas for existing | `0` ok, `2` schema error, `3` git/net error, `4` marketplace error |
| `bun run install-deps --update` | Re-resolve branch refs to latest shas | same |
| `bun run install-deps --frozen` | Fail if any manifest entry is not in the lock (no network at image build) | `0` satisfied, error otherwise |
| `bun run install-deps --check` | Exit `0` if lock satisfies manifest, `1` if drift (no writes) | `0`/`1` |
| `bun run install-deps --skip-knowledge` | Install plugins and skills, but clone and update no knowledge base. The lock keeps its KB entries. Use it in an entrypoint so a boot does not wait on KB git. | same |

**When knowledge bases are fetched.** Without `--skip-knowledge`, `install-deps` clones every declared KB, as before. The gateway no longer re-imports every KB at boot. Instead:

- At boot, only a KB that is declared but missing on disk (first boot, a new entry) is cloned and imported, in the background.
- Each night (see `SLAUDE_BRAIN_CYCLE`), the cycle asks git for the latest commit of each KB's ref. A KB whose commit changed is cloned and copied into place, then imported. An unchanged KB is left alone.
- `/kb refresh [label]` does the same on demand. `/kb status` shows each KB's commit, last refresh time and outcome. Both are for the manager or backup manager, reply privately, and exist only where the brain is local.
- A failed fetch or import never removes the copy already on disk.
- One refresh runs at a time. A second caller is told one is already running.
- Each KB gets one log line: `[kb] kb=<label> from=<sha7|none> to=<sha7> outcome=<imported|unchanged|cloned|failed>`, with `error=` on a failure (credentials in URLs are masked). Metric: `slaude_kb_refresh_total{kb,outcome}`.
- The last refresh per KB is kept in `$SLAUDE_HOME/kb-refresh.json`, so `/kb status` survives a restart. A KB with no entry there is imported once on the next refresh.
- A KB in `knowledge/` that `slaude.json` does not declare with a git source has nothing to fetch. The nightly cycle still imports it.

**Install layout inside `SLAUDE_HOME`:**

| Source | Destination |
|--------|-------------|
| Plugins | `$CLAUDE_CONFIG_DIR/plugins/cache/<marketplace>/<plugin>/<version>/` |
| Skills | `$SLAUDE_HOME/skills/<slug>/` |
| KBs | `$SLAUDE_HOME/knowledge/<label>/` |

> **Dockerfile pattern.** Run `slaude install --frozen` inside the Dockerfile before the runtime stage so the image ships self-contained with no network at boot. Stage clones inside a sibling of the eventual destination (not `$SLAUDE_HOME/.tmp`) so `renameSync` stays on the same filesystem across PVC `subPath` volumes.

**No slaude.json → no-op.** If `~/.slaude/slaude.json` is missing the installer logs `no slaude.json — nothing to install` and exits `0`.

---

## External MCP — .mcp.json <a id="external-mcp"></a>

External MCP servers are declared in `~/.slaude/.mcp.json` (global) or `~/.slaude/personas/<name>/mcp.json` (per-persona overlay in multi-persona mode). Missing file → empty result — slaude still boots.

Loader: `src/gateway/core/external-mcp.ts` → `loadExternalMcp(personaName?)` + `parseExternalMcp(parsed, env)`.

### File shape

```json
{
  "mcpServers": {
    "workbench": {
      "type": "http",
      "url": "https://workbench.example.com/mcp",
      "headers": { "Authorization": "Bearer ${GRAFANA_API_KEY}" }
    },
    "local-tool": {
      "command": "node",
      "args": ["./server.js", "--port", "${PORT}"],
      "env": { "API_KEY": "${MY_API_KEY}" }
    }
  },
  "privateServices": ["workbench"]
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `mcpServers` | `Record<string, McpServerConfig>` | No | Map of server name → config. `type` is `stdio` (requires `command`), `http`, or `sse` (requires `url`). `headers`/`env`/`args` are optional. Bare object without `mcpServers` key is also accepted (parsed as `parsed.mcpServers ?? parsed`). |
| `privateServices` | `string[]` | No | Names that are **credential-stripped** when running inside a `/1on1` locked thread. Entries not in `mcpServers` are warned and dropped. |

**Env substitution:** every `${VAR}` placeholder across `env` values, `headers` values, `url`, and `args` entries is expanded via `env[VAR] ?? ""`. Use it to keep secrets out of the file:

```json
{
  "mcpServers": {
    "grafana": {
      "type": "http",
      "url": "${GRAFANA_URL}",
      "headers": { "Authorization": "Bearer ${GRAFANA_API_KEY}" }
    }
  }
}
```

```bash
# .env companions for the .mcp.json above
GRAFANA_URL=https://grafana.example.com/mcp
GRAFANA_API_KEY=eyJrIjoi…
```

**Trust boundary for private services:** inside a `/1on1` locked thread, each `privateServices` entry is mounted as a `clearCredentials` copy — `env` and `headers` emptied, URL `username`/`password`/`search`/`hash` stripped. Host/path preserved so the server still launches and reaches its endpoint — just anonymous. Source map is never mutated.

**Plugin `.mcp.json` landmine:** `claude-agent-sdk` 0.1.x handles `--plugin-dir` (skills/commands/hooks/agents) but does **not** mount the plugin's `.mcp.json` MCP servers. slaude works around this by loading each installed plugin's `.mcp.json` in `src/config/plugins.ts` (`loadInstalledPluginMcps`) and merging them into `Options.mcpServers`. `npx` is also rewritten to `bunx` so plugins authored for Node still work on slaude's bun-only base image.

**Per-session mount:** the gateway's `McpResolver` resolves `mcpServers` fresh per session; the private-services override is applied when the thread is `/1on1`-locked. `GET /readyz` and `POST /mcp` style flows use this same resolver.

---

## Validation — bun run validate-soul <a id="validation"></a>

Validate `~/.slaude/SOUL.md` against the required schema at any time — locally, in CI, or before a deploy.

```bash
bun run validate-soul
# alias: bun src/cli/validate.ts

# Exit codes
#   0 — ok (all required fields present; warnings may still print)
#   1 — missing required fields (name, access.manager, or mandate.global), or a SOUL.md with no agent.yaml
#   2 — an agent.yaml that does not compile (the message names the persona and the key)
```

**What it does (`src/cli/validate.ts` + `src/soul/validate.ts`):**

1. `readFileAgent()` compiles each `agent.yaml` under `$SLAUDE_HOME` (the default persona's and each named persona's) with the same parser a synced file uses: no model call. A persona with a `SOUL.md` and no `agent.yaml` is reported with the command that converts it.
2. `validateSoul(data)` — check the three required fields; emit warnings for empty `approvers`, empty channels, redundant backup manager, invalid `redactPatterns` regexes.
3. Print each persona's `missing` to stderr, its `warnings` to stderr, and `ok` to stdout; exit with the code above.

```bash
# Success
$ bun run validate-soul
[validate] ok

# Missing required fields — still exits 1
$ bun run validate-soul
[validate] missing required fields:
  - identity.name
  - mandate
[validate] warnings:
  - approvers is empty — request_approval blocks will fall back to env or accept anyone
  - allowedChannels + trustedChannels both empty — only manager/backup can chat outside DMs

# Extraction failure — no auth configured (exit 2)
$ bun run validate-soul
[validate] failed to load SOUL.md: missing auth: set ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN

# Warnings only — still exit 0 (review but deploy is not blocked)
$ bun run validate-soul
[validate] warnings:
  - approvers is empty — request_approval blocks will fall back to env or accept anyone
[validate] ok
```

> **CI recipe.** Fail the build on `exit 1` (missing identity), allow `exit 0` with warnings (triage later), and treat `exit 2` as a provider/config error — distinct from a bad `SOUL.md`.

```yaml
# .github/workflows/validate.yml
- run: bun run validate-soul
# exit 0 → green (warnings are non-blocking)
# exit 1 → red — SOUL.md missing required fields
# exit 2 → red — extraction failure (check ANTHROPIC_API_KEY / CLAUDE_CODE_OAUTH_TOKEN)
```

> **When to re-validate.** `SOUL.md` is re-read on every inbound message (`soulData()` applies runtime overlays per call and the extractor cache is keyed by `sha256(SOUL.md)`), but running `validate-soul` explicitly surfaces the `missing`/`warnings` breakdown and the exit code — useful after editing `SOUL.md`, after a `/soul` runtime override, or in a preflight check before `docker build`.

---

## Quick reference — copy-paste starters

```bash
# 1. Tokens — .env
SLACK_BOT_TOKEN=xoxb-1234567890-XXXXXXXXXXXX
SLACK_APP_TOKEN=xapp-1-A111-abc123def456
ANTHROPIC_API_KEY=sk-ant-...

# 2. Minimal SOUL.md → validate → boot
cat > ~/.slaude/SOUL.md << 'MD'
# Persona
## Identity
- Name: Slaude
## Reporting
- Manager: U0MANAGER123
## Mandate
- Own the #engineering Slack surface — triage, ship, keep context warm.
MD
bun run validate-soul   # → [validate] ok
bun run dev

# 3. Full SOUL.md once the team grows — add trusted channels, redaction, approvers
#    See the section cookbook above and the minimal valid example.

# 4. External MCP — .mcp.json with env substitution
cat > ~/.slaude/.mcp.json << 'JSON'
{
  "mcpServers": {
    "grafana": { "type": "http", "url": "${GRAFANA_URL}", "headers": { "Authorization": "Bearer ${GRAFANA_API_KEY}" } }
  },
  "privateServices": ["grafana"]
}
JSON

# 5. Dependencies — slaude.json + lock + frozen install (Dockerfile)
cat > ~/.slaude/slaude.json << 'JSON'
{ "skills": [{ "source": "example/repo/my-skill@v1.0.0" }], "knowledge": [{ "label": "team-wiki", "git": "github:example/wiki", "ref": "main" }] }
JSON
bun run install-deps          # resolve shas → slaude.lock
bun run install-deps --frozen # verify at build time (fails if lock is stale)
```

Related pages: [Getting Started](../start/getting-started.md) · [Architecture](../start/architecture.md) · [Guides](../guides/index.md) · [Deployment & Ops](../deploy/index.md)
