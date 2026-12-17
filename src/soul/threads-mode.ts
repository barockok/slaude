import { env } from "../config/env";
import { soulDataFor } from "./per-persona";

export type ThreadsMode = "legacy" | "own" | "off";

/**
 * How the channel wake treats threads in a channel: the persona's agent.yaml value
 * (`channels.<ref>.threads`), else `SLAUDE_CHANNEL_THREADS`, else `legacy`.
 */
export function threadsModeFor(personaId: string | null | undefined, channelId: string): ThreadsMode {
  return soulDataFor(personaId).channelThreads.find((c) => c.channel === channelId)?.threads ?? env.channelThreads.mode();
}

/**
 * Minutes a thread must be quiet before a hand-over: the persona's agent.yaml value
 * (`channels.<ref>.threadsQuietMinutes`), else `SLAUDE_THREAD_HANDOVER_QUIET_MINUTES`, else 30.
 */
export function threadQuietMinutesFor(personaId: string | null | undefined, channelId: string): number {
  return soulDataFor(personaId).channelThreads.find((c) => c.channel === channelId)?.quietMinutes ?? env.channelThreads.quietMinutes();
}
