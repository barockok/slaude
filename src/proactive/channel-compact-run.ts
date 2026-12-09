/**
 * Channel session auto-compaction: the run itself (spec 2026-12-09, section 6). It is a turn in the
 * channel's own session whose input is `/compact <instructions>`, dispatched the way a wake is
 * (a silent held route that a person's message waits behind) but with no wake caps: the session
 * boots as its normal kind and nothing is posted. Its ledger run, pass `channel-compact`, is closed
 * with what the compaction used (see compact-settle.ts for what follows).
 */
import { backgroundAgentId, finishSkillCheck, startSkillCheck } from "../background/skill-check";
import { renderPassPrompt } from "../background/prompts";
import * as ChannelWake from "../db/channel-wake-state";
import { channelSessionKey } from "../gateway/core/channel-session";
import { m as metric } from "../metrics";
import { personaDefaultModel } from "../persona/registry";
import { WakeTargetBusyError } from "./wake";

/** The channel session a compaction runs in. */
export interface CompactTarget {
  teamId: string;
  channelId: string;
  threadTs: string;
  personaId: string;
  agentId: string;
}

/** How a compaction's turn reaches its session (the gateway implements it). */
export interface CompactTransport {
  /** Dispatch the input as a silent channel-session turn that carries the run. Throws WakeTargetBusyError when a turn started first. */
  dispatch(target: CompactTarget, input: string, run: { runId: string; agentId: string }): Promise<void>;
  /** Whether a turn or a wake runs on the channel session now. */
  busy(target: CompactTarget): Promise<boolean>;
}

export interface CompactRequest {
  personaId: string;
  channelId: string;
  teamId: string;
  now: number;
  /** Wait up to this long for a turn that is ending (a result's own turn) before giving up as busy. */
  waitIdleMs?: number;
}

export type CompactStartResult = "started" | "busy" | "no-budget" | "no-model" | "failed";

export interface CompactRunDeps {
  transport: CompactTransport;
  /** Seams (tests). */
  startRun?: typeof startSkillCheck;
  sleep?: (ms: number) => Promise<void>;
}

/** The compaction's input: `/compact ` and the instructions on one line. */
export function compactInput(): string {
  return `/compact ${renderPassPrompt("channel-compact", {}).replace(/\s*\n\s*/g, " ").trim()}`;
}

/** Channels whose start is waiting or running here, so a second decision does not queue a second start. */
const starting = new Set<string>();

const POLL_MS = 500;

/** Start one channel's compaction. Never throws. "busy" means nothing ran and nothing changed. */
export async function startChannelCompaction(r: CompactRequest, deps: CompactRunDeps): Promise<CompactStartResult> {
  const named = r.personaId !== "default" ? r.personaId : undefined;
  const agentId = await backgroundAgentId(r.personaId);
  const tag = `[background] agent=${agentId} pass=channel-compact`;
  const count = (result: string) => metric.channelCompactTotal.inc({ agent: agentId, result });
  const key = `${agentId}:${r.channelId}`;
  if (starting.has(key)) return "busy";
  starting.add(key);
  try {
    const target: CompactTarget = { teamId: r.teamId, channelId: r.channelId, threadTs: channelSessionKey(r.channelId), personaId: r.personaId, agentId };
    // A compaction waits for a running turn or wake; a result's own turn is about to end, so it is waited for.
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((res) => setTimeout(res, ms)));
    let waited = 0;
    while (await deps.transport.busy(target).catch(() => true)) {
      if (waited >= (r.waitIdleMs ?? 0)) {
        count("skipped-busy");
        console.log(`${tag}: <#${r.channelId}> has a turn running; its compaction waits`);
        return "busy";
      }
      await sleep(POLL_MS);
      waited += POLL_MS;
    }
    const run = await (deps.startRun ?? startSkillCheck)({ personaId: r.personaId, model: personaDefaultModel(named), scope: `channel-compact:${r.channelId}`, pass: "channel-compact" });
    if (!run.ok) {
      if (run.reason === "budget") {
        count("skipped-budget");
        return "no-budget";
      }
      count("skipped-model");
      return "no-model";
    }
    const close = (outcome: "ok" | "error") => finishSkillCheck({ runId: run.runId, agentId: run.agentId, usage: {}, outcome, pass: "channel-compact" }).catch(() => {});
    try {
      if (!(await ChannelWake.noteCompactStart(run.agentId, r.channelId, run.runId, r.now, r.teamId))) {
        // Another start claimed this channel first: its run owns the row.
        await close("ok");
        count("skipped-busy");
        console.log(`${tag}: <#${r.channelId}> is claimed by another compaction`);
        return "busy";
      }
      await deps.transport.dispatch(target, compactInput(), { runId: run.runId, agentId: run.agentId });
      console.log(`${tag}: compacting <#${r.channelId}>`);
      return "started";
    } catch (e) {
      if (e instanceof WakeTargetBusyError) {
        // A turn started since `busy`: the compaction never ran. The claim goes back and the run closes, spending nothing.
        await ChannelWake.undoCompactStart(run.agentId, r.channelId, run.runId, r.now).catch(() => {});
        await close("ok");
        count("skipped-busy");
        console.log(`${tag}: <#${r.channelId}> started a turn first; its compaction waits`);
        return "busy";
      }
      console.error(`${tag}: could not start in <#${r.channelId}>: ${e instanceof Error ? e.message : String(e)}`);
      await close("error");
      return "failed";
    }
  } catch (e) {
    console.error(`${tag}: could not start in <#${r.channelId}>: ${e instanceof Error ? e.message : String(e)}`);
    return "failed";
  } finally {
    starting.delete(key);
  }
}
