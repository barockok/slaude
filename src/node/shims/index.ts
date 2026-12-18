/**
 * Node-side MCP shims (spec §6): the SAME tool names, descriptions and zod
 * schemas the in-process gateway servers mount — imported from
 * src/tools/contracts — with handlers that POST /v1/tools/<server>/<tool>
 * and return the gateway's MCP-shaped result verbatim. The model cannot tell
 * a shim from the in-process server; the wire hop is invisible.
 *
 * Exceptions:
 *   - restOnly contract entries (runtime/can_use_tool) are never mounted —
 *     they are node plumbing, not model tools.
 *   - surface/request_approval blocks the MODEL, not the HTTP call: the REST
 *     endpoint returns {pendingId} (spec §3), so the shim long-polls
 *     /v1/pending/:id and renders the same "approved by ..." text the
 *     in-process handler returns.
 *   - slaude_session (token budget) stays node-local — the worker mounts the
 *     existing createSessionMcp next to these shims.
 *
 * The job token is resolved per call (not captured at mount) so a coalesced
 * follow-up job's fresher token replaces one about to expire mid-session.
 */
import {
  createSdkMcpServer,
  tool,
  type McpServerConfig,
} from "@anthropic-ai/claude-agent-sdk";
import { surfaceContract } from "../../tools/contracts/surface";
import { slackContract } from "../../tools/contracts/slack";
import { runtimeContract } from "../../tools/contracts/runtime";
import { connectContract } from "../../tools/contracts/connect";
import { skillsContract } from "../../tools/contracts/skills";
import { isMemoryToolAlias, kbContract } from "../../tools/contracts/kb";
import { env } from "../../config/env";
import { mcpMountedTools, type ServerContract } from "../../tools/contracts/types";
import { decisionFromApprovalRow } from "../../gateway/slack/approval-gate";
import type { NodeClient, ToolResult } from "../client";
import { pollPending } from "../pending";
import { directUpload } from "../upload";
import { VOICE_QUIET_SLACK_TOOLS, VOICE_QUIET_TOOLS, VOICE_SUPPRESSED_RESULT } from "../../voice/turn-flags";

/** Contract server name → REST path segment (spec §3 tool plane). */
export const REST_SERVER_SEGMENT: Record<string, string> = {
  [surfaceContract.server]: "surface",
  [slackContract.server]: "slack",
  [runtimeContract.server]: "runtime",
  [connectContract.server]: "connect",
  [skillsContract.server]: "skills",
  [kbContract.server]: "kb",
};

export interface ShimDeps {
  client: NodeClient;
  /** Live per-session job token (worker-maintained; newest job wins). */
  tokenFor(sessionId: string): string | undefined;
  /** Abort signal for the session's current turn, when available — stops the
   *  request_approval long-poll on /abort. */
  signalFor?(sessionId: string): AbortSignal | undefined;
  /** True while this session runs a voice-origin turn (voice mode, plan
   *  deviation 3): user-visible surface writes are dropped locally. */
  voiceActive?(sessionId: string): boolean;
  /** The session's working directory (the gateway's session row), for the upload read guard. */
  workingDirFor?(sessionId: string): Promise<string | undefined>;
  /** The session's scratch directory, when it has one: the other place an upload may read from. */
  scratchDirFor?(sessionId: string): string | undefined;
  /** Test seam: the fetch that sends an upload's bytes to Slack. */
  uploadFetch?: typeof fetch;
}

/** The tools a shim mounts: the contract's MCP tools, less the deprecated
 *  memory aliases when SLAUDE_MEMORY_TOOL_ALIASES=0 (as createKbMcp does). */
export function shimMountedTools(contract: ServerContract) {
  const tools = mcpMountedTools(contract);
  if (contract.server !== kbContract.server || env.memoryToolAliases()) return tools;
  return tools.filter((t) => !isMemoryToolAlias(t.name));
}

const errResult = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

function shimServer(contract: ServerContract, sessionId: string, deps: ShimDeps): McpServerConfig {
  const segment = REST_SERVER_SEGMENT[contract.server]!;
  return createSdkMcpServer({ alwaysLoad: true,
    name: contract.server,
    version: "0.1.0",
    tools: shimMountedTools(contract).map((t) =>
      // Return type widened to the SDK's CallToolResult via `any`: our
      // ToolResult is the same MCP shape minus the SDK's index signature.
      tool(t.name, t.description, t.schema, async (args: Record<string, unknown>): Promise<any> => {
        const token = deps.tokenFor(sessionId);
        if (!token) return errResult(`no job token for session ${sessionId} — turn not started via the queue?`);
        const quiet =
          (contract.server === surfaceContract.server && VOICE_QUIET_TOOLS.has(t.name)) ||
          (contract.server === slackContract.server && VOICE_QUIET_SLACK_TOOLS.has(t.name));
        if (quiet && deps.voiceActive?.(sessionId)) return VOICE_SUPPRESSED_RESULT;
        // pass is not a write, but its optional reaction is. The gateway's
        // voice flag is process-local and knows nothing of this node's call,
        // so drop the reaction here and still forward (the gateway logs it).
        if (
          contract.server === surfaceContract.server && t.name === surfaceContract.tools.pass.name &&
          "react" in args && deps.voiceActive?.(sessionId)
        ) {
          const { react: _dropped, ...rest } = args;
          args = rest;
        }
        try {
          if (contract.server === surfaceContract.server && t.name === surfaceContract.tools.request_approval.name) {
            return await requestApprovalOverRest(sessionId, args, token, deps);
          }
          // upload on a node sends the bytes to Slack itself (see ../upload); a gateway that
          // cannot serve that, or a shim with no read guard wired, uses the old path call.
          if (contract.server === surfaceContract.server && t.name === surfaceContract.tools.upload.name && deps.workingDirFor) {
            const out = await directUpload(args as { path: string }, {
              client: deps.client,
              tokenFor: () => deps.tokenFor(sessionId),
              workingDir: () => deps.workingDirFor!(sessionId),
              scratchDir: () => deps.scratchDirFor?.(sessionId),
              signal: deps.signalFor?.(sessionId),
              ...(deps.uploadFetch ? { fetchImpl: deps.uploadFetch } : {}),
            });
            if ("result" in out) return out.result;
            noteUploadFallback(out.fallback);
          }
          return await deps.client.postTool(segment, t.name, args, token, deps.signalFor?.(sessionId));
        } catch (e) {
          return errResult(`${segment}/${t.name} failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }),
    ),
  });
}

let warnedUploadFallback = new Set<string>();
/** Logged once per reason: this gateway cannot serve a direct upload, so the old path call is used. */
function noteUploadFallback(reason: "old-gateway" | "no-capability"): void {
  if (warnedUploadFallback.has(reason)) return;
  warnedUploadFallback.add(reason);
  console.warn(
    reason === "old-gateway"
      ? "[node] upload: this gateway predates direct upload; using the path call (the file must be visible to the gateway)"
      : "[node] upload: the gateway has no upload capability for this surface; using the path call",
  );
}
/** TEST SEAM: let the once-only fallback logs fire again. */
export function __resetUploadFallbackLogs(): void {
  warnedUploadFallback = new Set();
}

/** request_approval: open (→ pendingId) + long-poll + render the same text
 *  the in-process surface handler returns. */
async function requestApprovalOverRest(
  sessionId: string,
  args: Record<string, unknown>,
  token: string,
  deps: ShimDeps,
): Promise<ToolResult> {
  const opened = await deps.client.postTool("surface", "request_approval", args, token);
  if (opened.isError) return opened;
  let pendingId: string;
  try {
    pendingId = (JSON.parse(opened.content[0]?.text ?? "{}") as { pendingId?: string }).pendingId ?? "";
  } catch {
    pendingId = "";
  }
  if (!pendingId) return errResult("approval open returned no pendingId");
  const outcome = await pollPending(deps.client, pendingId, {
    signal: deps.signalFor?.(sessionId),
    jobToken: () => deps.tokenFor(sessionId) ?? token,
  });
  if (outcome === "aborted") return errResult("approval request aborted");
  if (outcome === "notfound") return errResult("approval gate disappeared before a decision");
  if ("refused" in outcome) return errResult(`the gateway refused the approval poll (${outcome.refused.status})`);
  const d = decisionFromApprovalRow({ status: outcome.status, resolvedBy: outcome.resolvedBy });
  return {
    content: [
      {
        type: "text",
        text: d.approved ? `approved by <@${d.by}>` : `denied by <@${d.by}>${d.note ? ` (${d.note})` : ""}`,
      },
    ],
  };
}

/** All REST-backed shim servers for one session, keyed by MCP server name. */
export function buildShimServers(sessionId: string, deps: ShimDeps): Record<string, McpServerConfig> {
  const contracts: ServerContract[] = [
    surfaceContract,
    slackContract,
    runtimeContract,
    connectContract,
    skillsContract,
    kbContract,
  ];
  const servers: Record<string, McpServerConfig> = {};
  for (const c of contracts) servers[c.server] = shimServer(c, sessionId, deps);
  return servers;
}
