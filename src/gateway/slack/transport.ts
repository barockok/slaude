import { App, LogLevel } from "@slack/bolt";
import { env } from "../../config/env";
import { paths } from "../../config/home";
import { m as metric } from "../../metrics";
import type { Transport } from "../core/transport";
import { AppTokenSource } from "./app-token";

/** Production transport: wraps a bolt Socket Mode App. Bolt's App already
 *  satisfies Transport structurally; we wrap it so start/stop are explicit and
 *  the client is exposed as WebClientLike. */
export function createSlackTransport(): Transport {
  // With SLACK_APP_REFRESH_TOKEN set the app-level token rotates: the source
  // refreshes it before expiry and the interceptor hands Bolt's Socket Mode
  // client the current one on every apps.connections.open. Unset, the source
  // is inert and Bolt is built exactly as before.
  const appToken = new AppTokenSource({
    accessToken: env.slack.appToken(),
    refreshToken: env.slack.appRefreshToken(),
    clientId: env.slack.clientId(),
    clientSecret: env.slack.clientSecret(),
    statePath: paths.slackAppToken,
    apiUrl: env.slack.apiUrl(),
    onRefresh: (result, expiresAt) => {
      metric.slackAppTokenRefreshTotal.inc({ result });
      if (expiresAt) metric.slackAppTokenExpirySeconds.set(Math.floor(expiresAt / 1000));
    },
  });
  const app = new App({
    token: env.slack.botToken(),
    appToken: appToken.current(),
    socketMode: true,
    logLevel: LogLevel.INFO,
    ...(appToken.rotating ? { installerOptions: { clientOptions: { requestInterceptor: appToken.interceptor } } } : {}),
  });
  return {
    client: app.client as any,
    action: (idOrRegex, h) => app.action(idOrRegex as any, h as any),
    view: (callbackId, h) => app.view(callbackId, h as any),
    event: (name, h) => app.event(name as any, h as any),
    use: (mw) => app.use(mw as any),
    start: async () => {
      // Before the socket: a stored or freshly refreshed token must be in place
      // for the first apps.connections.open.
      await appToken.start();
      if (appToken.expiresAt()) metric.slackAppTokenExpirySeconds.set(Math.floor(appToken.expiresAt() / 1000));
      await app.start();
    },
    stop: async () => {
      appToken.stop();
      await app.stop();
    },
  };
}
