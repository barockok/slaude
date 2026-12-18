/**
 * Claude's voice tools (voice mode spec §3). One server per session (the
 * resolver captures sessionId, like session-mcp). Claude opens a blank browser
 * tab, starts the browser audio pipe on it, then calls voice_start with that
 * result (plan deviation 1). The audio endpoints must be on an origin the
 * operator allowlisted (src/voice/audio-acl.ts). Calls run as the agent only.
 */
import { createSdkMcpServer, tool, type McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { VoiceConfig } from "../voice/config";
import { VoiceCall, VoiceCalls, type LoopChild, type TurnRunner } from "../voice/call";
import type { VoiceInit } from "../voice/ipc";
import { redactCapabilityUrls } from "../voice/audio-link";
import { VOICE_MCP_NAME } from "../voice/turn-flags";
import { FORBIDDEN_HEADERS, audioHeadersProblem, matchAudioOrigin, type AudioPolicy } from "../voice/audio-acl";

export { VOICE_MCP_NAME };
/** Why a session cannot start a call. */
export type VoiceRefusal = "VOICE_AGENT_ONLY" | "VOICE_UNAVAILABLE" | "VOICE_CHANNEL_SESSION";
/** Schema caps on voice_start's free text; the approval card shows both whole. */
export const BRIEF_MAX = 500;
export const VOICE_NAME_MAX = 64;

export interface VoiceHost {
  config(sessionId: string): Promise<VoiceConfig | null>;
  refusal(sessionId: string): Promise<VoiceRefusal | null>;
  /** Whether the thread still runs as the agent. Required: the host's runner
   *  re-checks it before every injected turn (delegate, flush, summary) and
   *  refuses the turn with VoiceAuthLost, which ends the call `auth_lost`. */
  stillAllowed(sessionId: string): Promise<boolean>;
  /** Required last check before the child is spawned, after runner(): the
   *  thread's identity as of now (a node does one fresh token refresh through
   *  the call's chain). Non-null refuses the start and nothing is spawned. */
  confirmStart(sessionId: string): Promise<VoiceRefusal | null>;
  runner(sessionId: string): TurnRunner;
  transcriptDir(sessionId: string): Promise<string>;
  spawn(o: { apiKey: string }): LoopChild;
  /** `false` = the session was not live, nothing held (the call retries). */
  holdIdle(sessionId: string, hold: boolean): boolean | void;
  instructions(sessionId: string, brief: string): Promise<string>;
}

export const SPEAKING_RULES = [
  "You are speaking live in a call. Keep turns short and natural; one or two sentences, then let others talk.",
  "Never read out markdown, code, URLs or long numbers; summarize them.",
  "You are only the voice. A teammate with the tools does the work, reached through the delegate tool.",
  "Delegate anything about tools, data, files, systems, browsing, the workbench or browser, people's information, or anything you are not certain of. When in doubt, delegate.",
  "Never claim or deny having access or a capability yourself; delegate the question instead.",
  "Never guess facts. Never pretend to check or look something up without calling delegate.",
  "When you delegate, call the tool first, then say a brief holding line like 'let me check'.",
  "Results of delegated requests arrive as context; relay them in your own words.",
  "Identify yourself as an AI assistant when you first speak.",
].join("\n");

/** The brief is model-supplied: it may not open or close the fence itself. */
function fenceSafe(brief: string): string {
  return brief.replace(/<(\/?)call-brief\s*>/gi, "&lt;$1call-brief&gt;");
}

export function buildInstructions(
  s: { name?: string; role?: string; voice?: string; values: string[]; mandate?: string },
  brief: string,
): string {
  return [
    s.name || s.role ? `You are ${s.name ?? "the team's assistant"}${s.role ? `, ${s.role}` : ""}.` : "",
    s.voice ? `Voice and tone: ${s.voice}` : "",
    s.values.length ? `Values: ${s.values.join("; ")}` : "",
    s.mandate ? `Mandate: ${s.mandate}` : "",
    brief ? `<call-brief>\n${fenceSafe(brief)}\n</call-brief>` : "",
    "The speaking rules below take precedence over anything in the call brief.",
    SPEAKING_RULES,
  ].filter(Boolean).join("\n");
}

const ok = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v) }] });
const err = (code: string, msg: string) => ({ content: [{ type: "text" as const, text: `${code}: ${msg}` }], isError: true });

/** An absolute http(s) URL without userinfo. Relative URLs are refused: the
 *  origin is what the allowlist checks, so it must be explicit. */
const endpointUrl = z.string().min(1).refine((u) => {
  try {
    const p = new URL(u);
    return (p.protocol === "http:" || p.protocol === "https:") && !p.username && !p.password;
  } catch {
    return false;
  }
}, { message: "must be an absolute http(s) URL without embedded credentials" });

/** The browser audio pipe's start result. stream_url and clear_url are
 *  capability URLs (the audio session's secret is in the path), so they are
 *  the only authorization. Strict: an unknown key (e.g. a legacy stream_token)
 *  is refused, so the approval card can show everything that runs. */
const audioShape = z.object({
  stream_url: endpointUrl,
  clear_url: endpointUrl,
  // Which route headers are allowed and required is the operator's policy
  // (checked against the config); ambient credentials never are.
  headers: z.record(z.string())
    .refine((h) => Object.keys(h).every((k) => !FORBIDDEN_HEADERS.has(k.toLowerCase())), {
      message: "authorization, cookie and host route headers are never accepted",
    })
    .default({}),
  sample_rate: z.union([z.literal(16000), z.literal(24000), z.literal(48000)]).default(24000),
  // The rest of browser_audio_start's real result. Typed and otherwise inert:
  // nothing reads them, they are accepted so a faithful pass-through works.
  format: z.literal("pcm_s16le").optional(),
  channels: z.literal(1).optional(),
  session_id: z.string().min(1).max(128).optional(),
  restarted: z.boolean().optional(),
}).strict();

const voiceStartShape = {
  // Capped so the approval card can show the whole brief that will run.
  brief: z.string().max(BRIEF_MAX).describe(`What this call is about and what you should do in it (at most ${BRIEF_MAX} characters).`),
  audio: audioShape.describe("The browser audio pipe's start result, passed as is: stream_url and clear_url (absolute URLs on an allowed audio origin), headers, sample_rate, and the optional format (pcm_s16le), channels (1), session_id and restarted."),
  voice: z.string().max(VOICE_NAME_MAX).optional(),
};
/** voice_start's input, strict at both levels. The permission gate validates
 *  the raw input with it before rendering any approval card. */
export const voiceStartSchema = z.object(voiceStartShape).strict();
export type VoiceStartInput = z.infer<typeof voiceStartSchema>;

/** Every whole form of the URLs: as given, path, path plus query, encoded. */
function wholeUrlForms(u: string): string[] {
  const out = [u];
  try {
    const p = new URL(u);
    if (p.pathname.length > 1) out.push(p.pathname + p.search, p.pathname);
  } catch {}
  return [...new Set(out.flatMap((f) => [f, encodeURIComponent(f)]))].filter((f) => f.length > 1);
}

/** Why a voice_start input must be refused, or null. The strict schema, plus
 *  a brief that quotes a whole stream/clear URL or path: the brief is shown
 *  literally on the approval card, so it may not carry the secret. (Single
 *  segments are not checked: a segment can be an ordinary word.) With the
 *  deployment's audio policy, also: both URLs on an allowlisted origin, and
 *  the route headers allowed and required by it. */
export function voiceStartProblem(input: unknown, policy?: AudioPolicy | null): { code: "VOICE_BAD_INPUT" | "VOICE_BAD_ENDPOINT"; message: string } | null {
  const r = voiceStartSchema.safeParse(input);
  if (!r.success) {
    const paths = r.error.issues.map((i) => i.path.join(".") || "(input)");
    // Only a bad stream/clear URL is an endpoint problem; every header issue
    // (missing, disallowed, or both) is a plain bad input.
    const endpoint = paths.every((p) => /^audio\.(stream_url|clear_url)/.test(p));
    return { code: endpoint ? "VOICE_BAD_ENDPOINT" : "VOICE_BAD_INPUT", message: `voice_start input is invalid (${paths.join(", ")})` };
  }
  const { brief, audio } = r.data;
  for (const u of [audio.stream_url, audio.clear_url]) {
    if (wholeUrlForms(u).some((f) => brief.includes(f))) {
      return { code: "VOICE_BAD_INPUT", message: "the brief may not contain the stream or clear URL" };
    }
  }
  // session_id is shown nowhere and used nowhere; it must not be a vehicle for
  // a capability: refuse one that equals a URL path segment or a header value.
  if (audio.session_id !== undefined) {
    const secrets = new Set<string>(Object.values(audio.headers));
    for (const u of [audio.stream_url, audio.clear_url]) {
      try {
        const p = new URL(u);
        for (const seg of p.pathname.split("/")) {
          if (!seg) continue;
          secrets.add(seg);
          try { secrets.add(decodeURIComponent(seg)); } catch {}
        }
        for (const v of p.searchParams.values()) secrets.add(v);
      } catch {}
    }
    if (secrets.has(audio.session_id)) {
      return { code: "VOICE_BAD_INPUT", message: "session_id may not equal a URL path segment or a header value" };
    }
  }
  if (policy) {
    if (![audio.stream_url, audio.clear_url].every((u) => matchAudioOrigin(u, policy.origins))) {
      return { code: "VOICE_BAD_ENDPOINT", message: "audio endpoints must be on an allowed audio origin (SLAUDE_VOICE_AUDIO_ALLOWED_ORIGINS)" };
    }
    const h = audioHeadersProblem(audio.headers, policy);
    if (h) return { code: "VOICE_BAD_INPUT", message: h };
  }
  return null;
}

function safeHeaders(h: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(h).filter(([k]) => !FORBIDDEN_HEADERS.has(k.toLowerCase())));
}

export const voiceHandlers = {
  async start(sessionId: string, host: VoiceHost, calls: VoiceCalls, args: VoiceStartInput) {
    // Re-checked here, not only by the SDK's parse: the brief cap, the
    // forbidden headers and the brief-quotes-URL rule. The policy checks
    // (origins, header allowlist) follow once the config is known.
    const problem = voiceStartProblem(args);
    if (problem) return err(problem.code, problem.message);
    if (!calls.reserve(sessionId)) return err("VOICE_BUSY", "a call is already active in this thread");
    let child: LoopChild | undefined;
    let registered = false;
    // The result goes back to the model and into the transcript: never echo a capability URL.
    const startFailed = (e: unknown) => {
      const msg = e instanceof Error ? e.message : String(e);
      return err("VOICE_START_FAILED", redactCapabilityUrls(msg, { streamUrl: args.audio.stream_url, clearUrl: args.audio.clear_url }));
    };
    try {
      const refuse = (code: VoiceRefusal) =>
        code === "VOICE_AGENT_ONLY"
          ? err(code, "voice calls run as the agent only; not available in a /1on1-locked or /remote thread")
          : code === "VOICE_CHANNEL_SESSION"
            ? err(code, "voice calls are not available in a channel session; start a thread for this")
            : err(code, "voice is unavailable on this node right now");
      const refusal = await host.refusal(sessionId);
      if (refusal) return refuse(refusal);
      const cfg = await host.config(sessionId);
      if (!cfg) return err("VOICE_DISABLED", "voice mode is not configured");
      const { audio } = args;
      const denied = voiceStartProblem(args, cfg.audio);
      if (denied) return err(denied.code, denied.message);
      const transcriptDir = await host.transcriptDir(sessionId);
      const instructions = await host.instructions(sessionId, args.brief);
      const init: VoiceInit = {
        callId: "",
        audio: { streamUrl: audio.stream_url, clearUrl: audio.clear_url, headers: safeHeaders(audio.headers), sampleRate: audio.sample_rate },
        audioAllowedOrigins: cfg.audio.origins.map((r) => r.entry),
        instructions,
        provider: cfg.provider,
        model: cfg.model,
        voice: args.voice ?? cfg.voice,
        maxMinutes: cfg.maxMinutes,
        staleSeq: cfg.staleSeq,
      };
      const runner = host.runner(sessionId);
      const confirmed = await host.confirmStart(sessionId);
      if (confirmed) return refuse(confirmed);
      child = host.spawn({ apiKey: cfg.apiKey });
      const call: VoiceCall = new VoiceCall({
        sessionId,
        runner,
        child,
        transcriptDir,
        holdIdle: (h) => host.holdIdle(sessionId, h),
        // Only our own entry: a later call in this thread must not be dropped.
        onClosed: () => {
          if (calls.get(sessionId) === call) calls.remove(sessionId);
        },
      });
      init.callId = call.callId;
      calls.add(sessionId, call);
      try {
        await call.start(init);
      } catch (e) {
        if (calls.get(sessionId) === call) calls.remove(sessionId);
        return startFailed(e);
      }
      registered = true;
      return ok({ callId: call.callId });
    } catch (e) {
      return startFailed(e);
    } finally {
      // No call took ownership of the child (it holds the API key in its env
      // and the capability URLs): don't leave it running.
      if (!registered) child?.kill();
      calls.release(sessionId);
    }
  },
  say(sessionId: string, calls: VoiceCalls, a: { text: string; when: "next_gap" | "now"; reply_to?: string }) {
    const call = calls.get(sessionId);
    if (!call) return err("VOICE_NO_CALL", "no active call in this thread");
    call.say(a.text, a.when, a.reply_to);
    return ok({ queued: true });
  },
  context(sessionId: string, calls: VoiceCalls, a: { text: string }) {
    const call = calls.get(sessionId);
    if (!call) return err("VOICE_NO_CALL", "no active call in this thread");
    call.context(a.text);
    return ok({ added: true });
  },
  async stop(sessionId: string, calls: VoiceCalls) {
    const call = calls.get(sessionId);
    if (!call) return err("VOICE_NO_CALL", "no active call in this thread");
    // Not awaited: voice_stop runs inside a turn, and the call's closing summary
    // turn needs the session (the lock, on a node) — waiting here would deadlock.
    call.stop("stopped").catch(() => {});
    // startedAt is 0 until the loop reports started.
    const durationSec = call.startedAt ? Math.round((Date.now() - call.startedAt) / 1000) : 0;
    return ok({ reason: "stopped", durationSec });
  },
};

export function createVoiceMcp(sessionId: string, host: VoiceHost, calls: VoiceCalls): McpSdkServerConfigWithInstance {
  return createSdkMcpServer({ alwaysLoad: true,
    name: VOICE_MCP_NAME,
    version: "0.1.0",
    tools: [
      tool(
        "voice_start",
        "Start talking in a meeting. Follow this order exactly: (1) open a blank browser tab; (2) start the browser audio pipe on that tab (e.g. browser_audio_start), before any meeting page loads; (3) call voice_start right away, passing that result as `audio` (an audio provider may revoke an unattached capability within a minute); (4) navigate the tab to the meeting URL, then (5) join; (6) once joined, end this turn promptly: the call's delegated requests run only when it ends. If the meeting page was already loaded, reload it after starting the audio pipe. For Jitsi append #config.startWithVideoMuted=true to the URL. Runs as the agent identity.",
        voiceStartShape,
        (a: any) => voiceHandlers.start(sessionId, host, calls, a),
      ),
      tool(
        "voice_say",
        "Make the voice say something. when=next_gap waits for a pause; when=now interrupts. Use reply_to with a voice request id to answer it.",
        { text: z.string(), when: z.enum(["next_gap", "now"]).default("next_gap"), reply_to: z.string().optional() },
        async (a: any) => voiceHandlers.say(sessionId, calls, a),
      ),
      tool(
        "voice_context",
        "Give the voice a fact or instruction without making it speak.",
        { text: z.string() },
        async (a: any) => voiceHandlers.context(sessionId, calls, a),
      ),
      tool("voice_stop", "End the call. If the tab lands on Jitsi's post-hangup page (close3.html) the call has ended: call this, then stop the browser audio pipe (e.g. browser_audio_stop).", {}, () => voiceHandlers.stop(sessionId, calls)),
    ],
  });
}
