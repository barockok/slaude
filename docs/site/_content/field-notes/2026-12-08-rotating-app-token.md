---
title: "A rotating Slack app-level token: refresh, keep the pair, hand it to Bolt"
date: 2026-12-08
---

# A rotating Slack app-level token: refresh, keep the pair, hand it to Bolt

**Date:** 2026-12-08
**Status:** implemented after `v0.46.0-rc.52`. Verified against a fake token endpoint and the real `@slack/web-api` client. Not yet run against Slack.

## The gap

Slack lets an app turn on token rotation for its app-level tokens. The switch is one way: Slack does not let it be turned off. An app-level token is then no longer a long-lived `xapp-` value but a pair, an `xoxe.xapp-` access token that expires 12 hours after issue and a single-use `xoxe-1-` refresh token.

slaude read one static `SLACK_APP_TOKEN` and passed it to Bolt. A rotating token works that way only until it lapses. After that every `apps.connections.open` answers `token_expired`. The Socket Mode client treats that as recoverable and retries without end, so the process stays up and looks healthy while no event reaches it, and a restart does the same. So an app with rotation on could not be run for more than 12 hours.

## What the refresh looks like

`POST oauth.v2.access`, form encoded, with `client_id`, `client_secret`, `grant_type=refresh_token` and `refresh_token`. The answer carries `access_token`, `refresh_token`, `expires_in` (43200) and `token_type: "app_level"`. So the app's client id and secret are needed even though the app is never installed through OAuth here.

Slack keeps the previous access token valid until its own expiry (an app-level token can have two live access tokens), so refreshing early does not interrupt an open connection.

## Decisions

- **The environment pair is a seed, the state file is the truth.** The refresh token is single use: once redeemed, the value in the environment is spent and the only working pair is the one just returned. It is written to a state file (mode `0600`, beside the database by default) before it is used, and read back at the next boot. The file records a hash of the environment refresh token it descends from, so setting a new `SLACK_APP_REFRESH_TOKEN` replaces a stale file without anyone deleting it.
- **Refuse the boot when the file cannot be written, before redeeming.** Redeeming first and failing to store after would leave the next boot with a dead pair and no way back except a new token from the Slack app settings. A probe write comes first. A write that fails later (the volume went read-only mid-run) keeps the new pair in memory and says so loudly.
- **Refresh at first boot.** A token from the environment carries no expiry, so the first boot refreshes once to learn it. After that the stored expiry decides.
- **A failed refresh never stops the gateway.** The current token stays in use and the refresh is retried with a capped backoff. If the token really has lapsed, Slack says so on the next connection, which is the same failure as before this change.
- **A lapsed token heals at the next retry.** Because the Socket Mode client keeps retrying on `token_expired`, and the interceptor refreshes a due token before every `apps.connections.open`, a process that somehow ends up on an expired token reconnects by itself once a refresh succeeds.
- **One process.** Two processes on one pair would spend each other's refresh tokens. The state is a file, not a database row, and there is no lock: a rotating token is for a single socket-mode process. HTTP mode does not use an app-level token at all.

## Handing the token to Bolt

Bolt's Socket Mode client builds its own Web API client at construction and bakes the app token into a static `Authorization` header. There is no setter. Two ways around it were considered:

- reach into the client and replace its private Web API client after each refresh;
- pass a request interceptor.

The second needs no private field. `App` forwards `installerOptions.clientOptions` to the Socket Mode client, and `@slack/web-api` accepts a `requestInterceptor` there. That client only ever calls `apps.connections.open`, so the interceptor does two things on each call: refresh if the token is due, then set the header to the current token. A test builds a real `WebClient` the way the Socket Mode client does (static header plus interceptor) against a local server and checks which token arrives, so an upgrade that changes the header merge order fails a test instead of a deployment.

## Also changed

The secret redaction pattern for Slack tokens matched `xox[baprs]-` only. It now also masks `xapp-`, `xoxe.xapp-` and `xoxe-` values. `SLACK_APP_REFRESH_TOKEN` is on the gateway-only list, so it is stripped from the agent child's environment and refused on a node.

## Open

- The refresh has not been run end to end against Slack from inside the gateway. Seen with a static setup on a rotating token: the open websocket outlived the access token by roughly an hour, then dropped, and every reconnect answered `token_expired`. The design does not depend on that timing, because the client reconnects with the current token either way.
- A rotating token on more than one gateway replica is unsupported. It would need the pair in the shared database with a lock around the refresh.
