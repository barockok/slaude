import { soulDataFor } from "./per-persona";

/**
 * The soft compaction threshold (tokens) a persona's agent.yaml sets for a channel
 * (`channels.<ref>.compactAt`), or undefined when it sets none. 0 means compaction is
 * off for the channel. The hard threshold is twice a set value.
 */
export function compactAtFor(personaId: string | null | undefined, channelId: string): number | undefined {
  return soulDataFor(personaId).channelCompact.find((c) => c.channel === channelId)?.compactAt;
}
