import type { PermissionMode } from "../../agent/manager";

export const MODE_ALIASES: Record<string, PermissionMode> = {
  ask: "default",
  default: "default",
  "accept-edits": "acceptEdits",
  edits: "acceptEdits",
  acceptedits: "acceptEdits",
  plan: "plan",
  bypass: "bypassPermissions",
  yolo: "bypassPermissions",
  bypasspermissions: "bypassPermissions",
  "dont-ask": "dontAsk",
  dontask: "dontAsk",
  deny: "dontAsk",
};

export const MODE_LABELS: Record<PermissionMode, string> = {
  default: "ask (default — prompt per tool)",
  acceptEdits: "accept-edits (auto-allow Read/Write/Edit; still ask for Bash etc.)",
  bypassPermissions: "bypass (YOLO — every tool auto-allowed)",
  plan: "plan (no execution; planning only)",
  dontAsk: "dont-ask (deny anything not pre-approved)",
};

export type SlashHit =
  | { kind: "mode"; mode: PermissionMode }
  | { kind: "mode-help" }
  | { kind: "abort" }
  | { kind: "help" }
  | { kind: "session" }
  | { kind: "ingest" }
  | { kind: "ignore"; target: "user"; userId: string; duration: string | null }
  | { kind: "ignore"; target: "thread"; duration: string | null }
  | { kind: "unignore"; target: "user"; userId: string }
  | { kind: "unignore"; target: "thread" }
  | { kind: "cron-add"; cronExpr: string; prompt: string; target: "thread" | "channel"; whenActive: "fire" | "skip" }
  | { kind: "cron-list" }
  | { kind: "heartbeat-status" }
  | { kind: "heartbeat-now" }
  | { kind: "kb"; action: "status" | "refresh"; label?: string }
  | { kind: "cron-remove"; id: string }
  | { kind: "cron-pause"; id: string }
  | { kind: "cron-resume"; id: string }
  | { kind: "cron-edit"; id: string; cronExpr: string; prompt: string; target: "thread" | "channel"; whenActive: "fire" | "skip" }
  | { kind: "one-on-one"; action: "on" | "off"; scope: string }
  | { kind: "one-on-one"; action: "lock" }
  | { kind: "remote"; action: "on"; addr: string; dir?: string }
  | { kind: "remote"; action: "off" | "status" | "key" }
  | { kind: "env"; action: "status" | "list" | "off" }
  | { kind: "env"; action: "key"; kindName?: string }
  | { kind: "env"; action: "use"; name: string; dir?: string }
  | { kind: "env"; action: "add"; kindName?: string; name?: string; fields?: Record<string, string>; dir?: string }
  | { kind: "env"; action: "edit"; name: string; fields?: Record<string, string>; newName?: string; dir?: string }
  | { kind: "env"; action: "rm"; name: string }
  | { kind: "mention-only"; action: "on" | "off" }
  | { kind: "mcp"; action: "status" | "connect" | "disconnect"; server?: string }
  | { kind: "soul"; field: "trust" | "allow" | "dm" | "block"; action: "add" | "remove"; value: string }
  | { kind: "soul-list" }
  | { kind: "soul-clear"; field: "trust" | "allow" | "dm" | "block" | "all" }
  | { kind: "model"; id?: string }
  | { kind: "bash"; command: string }
  | { kind: "compact" }
  | { kind: "new" }
  | { kind: "box"; action: "status" | "refresh" }
  | { kind: "link" };

/** One descriptor per agent slash command — the single source of truth for every help
 *  surface (Slack `/help`, the sim REPL `/help`). Add a command here and it shows up
 *  everywhere; the parser branch below is the only other place to touch. */
export interface SlashSpec { usage: string; summary: string }
export const AGENT_COMMANDS: SlashSpec[] = [
  { usage: "/mode <name>", summary: "set the tool-permission mode (per session/thread)" },
  { usage: "/abort", summary: "cancel the current turn" },
  { usage: "/1on1 [lock | off]", summary: "start a private 1on1 (locked to you); `lock` re-restricts after open; `off` releases — to open to guests, ask the agent directly" },
  { usage: "/env [list | use <name> [dir] | add | edit <name> | rm <name> | off | key [kind]]", summary: "choose where this thread's shell + file tools run: one of your saved environments (tailcat, ssh, …) or the server; no arg shows status and your environments" },
  { usage: "/remote [off | key | <addr> [dir]]", summary: "alias for a tailcat environment: run this thread's shell + file tools on your own machine (locks the thread to you); no arg shows status and, when off, a private Connect button" },
  { usage: "/mention-only [off]", summary: "reply only when @-mentioned in this thread; `off` restores normal" },
  { usage: "/mcp [connect|disconnect <server>]", summary: "list/connect/disconnect OAuth HTTP MCP servers — in 1on1: as you; outside 1on1: manager manages the agent's shared identity" },
  { usage: "/ignore @user [dur]", summary: "ignore a user (optional duration, e.g. 1h, 30m)" },
  { usage: "/ignore-thread [dur]", summary: "ignore this thread (optional duration)" },
  { usage: "/unignore @user", summary: "stop ignoring a user" },
  { usage: "/unignore-thread", summary: "stop ignoring this thread" },
  { usage: `/cron-add "<expr>" "<prompt>" [channel] [passive]`, summary: "schedule a prompt; `channel` posts to channel root, `passive` skips when a human is active" },
  { usage: "/cron-list", summary: "list scheduled crons" },
  { usage: "/heartbeat status", summary: "what the agent is doing on its own, and what it costs (manager only)" },
  { usage: "/heartbeat now", summary: "run this channel's wake now, at the root of a proactive channel (manager only)" },
  { usage: "/kb status", summary: "each knowledge base: commit, last refresh and outcome (manager only)" },
  { usage: "/kb refresh [label]", summary: "fetch the latest commit of every knowledge base, or one, and re-import what changed (manager only)" },
  { usage: `/cron-edit <id> "<expr>" "<prompt>" [channel] [passive]`, summary: "update a scheduled cron's expression, prompt, target, and passive mode" },
  { usage: "/cron-pause <id>", summary: "pause a scheduled cron without deleting it" },
  { usage: "/cron-resume <id>", summary: "resume a paused cron and recompute its next run" },
  { usage: "/cron-remove <id>", summary: "remove a scheduled cron" },
  { usage: "/soul <trust|allow|dm|block> <add|remove> <id>", summary: "manager-only: runtime override of soul ACLs (channels/users) — immediate, shadows SOUL.md" },
  { usage: "/soul list", summary: "show runtime soul overrides vs SOUL.md base" },
  { usage: "/soul clear <trust|allow|dm|block|all>", summary: "manager-only: drop runtime overrides (revert to SOUL.md)" },
  { usage: "/model [id]", summary: "show or set this thread's model (manager/approver) — no arg lists available models" },
  { usage: "/bash <command>", summary: "run a shell command on the server (gated — approval required)" },
  { usage: "/link", summary: "connect your account so any agent can use your integrations (replies privately)" },
  { usage: "/compact", summary: "summarize and compact the conversation context" },
  { usage: "/new", summary: "start this channel's session over; the old one stays in the console (manager or this channel's approvers)" },
  { usage: "/session", summary: "show this session's manager, approvers, your role, 1on1 state and channel settings (replies privately)" },
  { usage: "/help", summary: "show this help" },
];

/**
 * The box commands. Kept out of AGENT_COMMANDS: they are commands only where
 * the deployment has boxes switched on (elsewhere `/box ...` is plain text, as
 * it always was), and help lists them only there.
 */
export const BOX_COMMANDS: SlashSpec[] = [
  { usage: "/box [status]", summary: "show the sandbox image this thread runs on and whether a newer one exists" },
  { usage: "/box refresh", summary: "move this thread to its box's current image; home, workspace and conversation are kept (manager or this channel's approvers)" },
];

const HELP_NAMES = new Set(["help", "h", "?"]);

function parseCronCreateTail(t: string): Pick<Extract<SlashHit, { kind: "cron-add" }>, "cronExpr" | "prompt" | "target" | "whenActive"> | null {
  // Match: "expr" "prompt" [channel|thread] [passive]   (both flags optional, any order)
  const quoteMatch = t.match(/^"([^"]+)"\s+"([^"]+)"((?:\s+(?:channel|thread|passive))*)$/);
  if (!quoteMatch) return null;
  const flags = quoteMatch[3] ?? "";
  const target = /\bchannel\b/.test(flags) ? "channel" : "thread";
  const whenActive = /\bpassive\b/.test(flags) ? "skip" : "fire";
  return { cronExpr: quoteMatch[1]!, prompt: quoteMatch[2]!, target, whenActive };
}

function parseCronEditTail(t: string): Extract<SlashHit, { kind: "cron-edit" }> | null {
  const match = t.match(/^(\S+)\s+"([^"]+)"\s+"([^"]+)"((?:\s+(?:channel|thread|passive))*)$/);
  if (!match) return null;
  const flags = match[4] ?? "";
  return {
    kind: "cron-edit",
    id: match[1]!,
    cronExpr: match[2]!,
    prompt: match[3]!,
    target: /\bchannel\b/.test(flags) ? "channel" : "thread",
    whenActive: /\bpassive\b/.test(flags) ? "skip" : "fire",
  };
}

/** Strip optional backtick or triple-backtick wrapping from a raw /bash tail. */
function extractBashCommand(raw: string): string {
  const s = raw.trim();
  // Triple-backtick fence: ```...``` or ```\n...\n```
  const triple = s.match(/^```(?:[^\n]*\n)?([\s\S]*?)```$/);
  if (triple) return triple[1]!.trim();
  // Single-backtick wrapping: `command`
  const single = s.match(/^`([^`]+)`$/);
  if (single) return single[1]!.trim();
  return s;
}

export function parseSlashCommand(text: string): SlashHit | null {
  const t = text.trim();
  if (!t.startsWith("/")) return null;
  const [head, ...rest] = t.slice(1).split(/\s+/);
  const arg = rest.join(" ").toLowerCase();
  const cmd = (head ?? "").toLowerCase();
  if (cmd === "mode") {
    if (!arg) return { kind: "mode-help" };
    const mode = MODE_ALIASES[arg];
    if (!mode) return { kind: "mode-help" };
    return { kind: "mode", mode };
  }
  if (cmd === "session" && !arg) {
    return { kind: "session" };
  }
  if (cmd === "abort" || cmd === "stop" || cmd === "cancel") {
    return { kind: "abort" };
  }
  if (cmd === "ingest") {
    return { kind: "ingest" };
  }
  if (cmd === "ignore") {
    const mentionMatch = t.match(/<@([UW][A-Z0-9]+)>/);
    const userId = mentionMatch?.[1];
    if (!userId) return null;
    const dur = rest.filter((r) => !r.startsWith("<@"))[0] ?? null;
    return { kind: "ignore", target: "user", userId, duration: dur };
  }
  if (cmd === "ignore-thread") {
    const dur = rest[0] ?? null;
    return { kind: "ignore", target: "thread", duration: dur };
  }
  if (cmd === "unignore") {
    const mentionMatch = t.match(/<@([UW][A-Z0-9]+)>/);
    const userId = mentionMatch?.[1];
    if (!userId) return null;
    return { kind: "unignore", target: "user", userId };
  }
  if (cmd === "unignore-thread") {
    return { kind: "unignore", target: "thread" };
  }
  if (cmd === "cron-add") {
    const parsed = parseCronCreateTail(t.replace(/^\/cron-add\s+/, ""));
    return parsed ? { kind: "cron-add", ...parsed } : null;
  }
  if (cmd === "heartbeat" && (arg === "" || arg === "status")) {
    return { kind: "heartbeat-status" };
  }
  if (cmd === "heartbeat" && arg === "now") {
    return { kind: "heartbeat-now" };
  }
  if (cmd === "kb") {
    if (arg === "" || arg === "status") return { kind: "kb", action: "status" };
    if (rest[0]?.toLowerCase() === "refresh" && rest.length <= 2) return { kind: "kb", action: "refresh", ...(rest[1] ? { label: rest[1] } : {}) };
    return null;
  }
  if (cmd === "cron-list") {
    return { kind: "cron-list" };
  }
  if (cmd === "cron-remove") {
    const id = rest[0];
    if (!id) return null;
    return { kind: "cron-remove", id };
  }
  if (cmd === "cron-pause" || cmd === "cron-resume") {
    const id = rest[0];
    if (!id) return null;
    return { kind: cmd as "cron-pause" | "cron-resume", id };
  }
  if (cmd === "cron-edit") {
    return parseCronEditTail(rest.join(" "));
  }
  if (cmd === "cron") {
    const sub = (rest[0] ?? "").toLowerCase();
    const tail = rest.slice(1).join(" ");
    if (sub === "list" || sub === "ls") return { kind: "cron-list" };
    if (sub === "add" || sub === "create") {
      const parsed = parseCronCreateTail(tail);
      return parsed ? { kind: "cron-add", ...parsed } : null;
    }
    if (sub === "remove" || sub === "rm" || sub === "delete") {
      const id = rest[1];
      return id ? { kind: "cron-remove", id } : null;
    }
    if (sub === "pause" || sub === "resume") {
      const id = rest[1];
      return id ? { kind: `cron-${sub}` as "cron-pause" | "cron-resume", id } : null;
    }
    if (sub === "edit" || sub === "update") {
      return parseCronEditTail(tail);
    }
    return null;
  }
  if (cmd === "1on1") {
    const sub = (rest[0] ?? "").toLowerCase();
    if (sub === "off") return { kind: "one-on-one", action: "off", scope: "" };
    if (sub === "lock") return { kind: "one-on-one", action: "lock" };
    return { kind: "one-on-one", action: "on", scope: "" };
  }
  if (cmd === "remote") {
    const sub = (rest[0] ?? "").toLowerCase();
    if (!rest[0] || sub === "status") return { kind: "remote", action: "status" };
    if (sub === "off") return { kind: "remote", action: "off" };
    if (sub === "key") return { kind: "remote", action: "key" };
    const dir = rest.slice(1).join(" ").trim();
    return dir ? { kind: "remote", action: "on", addr: rest[0], dir } : { kind: "remote", action: "on", addr: rest[0] };
  }
  if (cmd === "env") {
    return parseEnvCommand(rest);
  }
  if (cmd === "mention-only") {
    return { kind: "mention-only", action: arg === "off" ? "off" : "on" };
  }
  if (cmd === "soul") {
    const sub = (rest[0] ?? "").toLowerCase();
    if (sub === "list") return { kind: "soul-list" };
    if (sub === "clear") {
      const f = (rest[1] ?? "").toLowerCase();
      if (!["trust", "allow", "dm", "block", "all"].includes(f)) return null;
      return { kind: "soul-clear", field: f as "trust" | "allow" | "dm" | "block" | "all" };
    }
    if (["trust", "allow", "dm", "block"].includes(sub)) {
      const action = (rest[1] ?? "").toLowerCase();
      if (action !== "add" && action !== "remove") return null;
      const value = rest[2]; // case-preserved: raw ids / <#…|name> / <@…> wrappers
      if (!value) return null;
      return { kind: "soul", field: sub as "trust" | "allow" | "dm" | "block", action, value };
    }
    return null;
  }
  if (cmd === "mcp") {
    const sub = (rest[0] ?? "").toLowerCase();
    if (sub === "connect") {
      return { kind: "mcp", action: "connect", server: rest[1] };
    }
    if (sub === "disconnect") {
      return { kind: "mcp", action: "disconnect", server: rest[1] };
    }
    return { kind: "mcp", action: "status" };
  }
  if (cmd === "model") {
    const id = rest[0]; // case-preserved provider id; ignore trailing tokens
    return id ? { kind: "model", id } : { kind: "model" };
  }
  if (cmd === "bash") {
    // Work on the raw tail (after "/bash ") to preserve newlines and spacing
    // from triple-backtick fences before \s+ splitting destroyed them.
    const tail = t.replace(/^\/bash\s*/i, "");
    const command = extractBashCommand(tail);
    if (!command) return null;
    return { kind: "bash", command };
  }
  if (cmd === "link") {
    return { kind: "link" };
  }
  if (cmd === "compact") {
    return { kind: "compact" };
  }
  if (cmd === "new") {
    return { kind: "new" };
  }
  if (cmd === "box") {
    // Anything else after /box is not a command: it reaches the model as text.
    if (rest.length > 1) return null;
    if (arg === "" || arg === "status") return { kind: "box", action: "status" };
    if (arg === "refresh") return { kind: "box", action: "refresh" };
    return null;
  }
  if (HELP_NAMES.has(cmd)) {
    return { kind: "help" };
  }
  return null;
}

export function helpText(o: { channelSessionRoot?: boolean; boxes?: boolean } = {}): string {
  // Render the command table inside a code fence with the summary column aligned
  // to a single gutter (longest usage + 2). Slack renders fences monospace, so
  // space-padding lines up cleanly; tabs render at inconsistent widths and are
  // avoided. Usages are NOT backtick-wrapped — backticks show literally inside a
  // fence.
  // `/new` is a command only at a channel session's root; elsewhere it is plain text.
  const listed = o.channelSessionRoot === false ? AGENT_COMMANDS.filter((c) => c.usage !== "/new") : AGENT_COMMANDS;
  // The box commands sit just before /help, and only where boxes are switched on.
  const commands = o.boxes ? [...listed.slice(0, -1), ...BOX_COMMANDS, ...listed.slice(-1)] : listed;
  const gutter = Math.max(...commands.map((c) => c.usage.length)) + 2;
  const cmds = commands.map((c) => c.usage.padEnd(gutter) + c.summary).join("\n");
  const modes = Object.values(MODE_ALIASES)
    .filter((v, i, a) => a.indexOf(v) === i)
    .map((m) => `  • \`/mode ${humanModeName(m)}\` — ${MODE_LABELS[m]}`)
    .join("\n");
  return ["*slaude commands*", "```", cmds, "```", "tool-permission modes:", modes].join("\n");
}

export function humanModeName(m: PermissionMode): string {
  switch (m) {
    case "default":
      return "ask";
    case "acceptEdits":
      return "accept-edits";
    case "bypassPermissions":
      return "bypass";
    case "plan":
      return "plan";
    case "dontAsk":
      return "dont-ask";
  }
}

/** `key=value` arguments; anything else is positional. */
function splitKv(args: string[]): { pos: string[]; kv: Record<string, string> } {
  const pos: string[] = [];
  const kv: Record<string, string> = {};
  for (const a of args) {
    const m = a.match(/^([A-Za-z][A-Za-z0-9_]*)=(.*)$/);
    if (m) kv[m[1]!] = m[2]!;
    else pos.push(a);
  }
  return { pos, kv };
}

function parseEnvCommand(rest: string[]): SlashHit | null {
  const sub = (rest[0] ?? "").toLowerCase();
  if (!rest[0] || sub === "status") return { kind: "env", action: "status" };
  if (sub === "list" || sub === "ls") return { kind: "env", action: "list" };
  if (sub === "off") return { kind: "env", action: "off" };
  if (sub === "key") return rest[1] ? { kind: "env", action: "key", kindName: rest[1].toLowerCase() } : { kind: "env", action: "key" };
  if (sub === "use") {
    const name = rest[1]?.toLowerCase();
    if (!name) return null;
    const dir = rest.slice(2).join(" ").trim();
    return dir ? { kind: "env", action: "use", name, dir } : { kind: "env", action: "use", name };
  }
  if (sub === "rm" || sub === "remove" || sub === "delete") {
    const name = rest[1]?.toLowerCase();
    return name ? { kind: "env", action: "rm", name } : null;
  }
  if (sub === "add") {
    if (!rest[1]) return { kind: "env", action: "add" };
    const { pos, kv } = splitKv(rest.slice(2));
    const { dir, ...fields } = kv;
    return {
      kind: "env",
      action: "add",
      kindName: rest[1].toLowerCase(),
      name: pos[0] ?? "",
      fields,
      ...(dir !== undefined ? { dir } : {}),
    };
  }
  if (sub === "edit") {
    const name = rest[1]?.toLowerCase();
    if (!name) return null;
    const { kv } = splitKv(rest.slice(2));
    const { dir, name: newName, ...fields } = kv;
    return {
      kind: "env",
      action: "edit",
      name,
      fields,
      ...(newName !== undefined ? { newName } : {}),
      ...(dir !== undefined ? { dir } : {}),
    };
  }
  return null;
}
