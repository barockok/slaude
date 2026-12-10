/**
 * Restarts that explain themselves: a small marker file in `$SLAUDE_HOME`
 * records how a process ended, and the next boot reads it, removes it and says
 * so in one log line. A missing file means the previous process left no word
 * (a crash, an OOM kill, a node loss, or a home that does not survive a pod).
 *
 * The write is synchronous and never throws: it runs in the shutdown path and
 * must not block or fail it.
 */
import { closeSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { SLAUDE_HOME } from "./config/home";

export const EXIT_FILE = ".last-exit";

export type ExitRecord = { kind: "signal"; signal: string } | { kind: "clean" } | { kind: "code"; code: number };
/** `kind` is the signal name, `clean`, `exit-<code>` or `unknown`. */
export interface PreviousExit {
  kind: string;
  at?: string;
}

interface Opts {
  home?: string;
  now?: () => Date;
}

/** Write the marker once per process; later calls are ignored (a signal is not overwritten by the exit event). */
let written = false;
export function recordExit(r: ExitRecord, o: Opts = {}): void {
  if (written) return;
  written = true;
  try {
    const body = JSON.stringify({ kind: r.kind, ...(r.kind === "signal" ? { signal: r.signal } : r.kind === "code" ? { code: r.code } : {}), at: (o.now ?? (() => new Date()))().toISOString() });
    const fd = openSync(join(o.home ?? SLAUDE_HOME, EXIT_FILE), "w");
    try {
      writeSync(fd, body);
    } finally {
      closeSync(fd);
    }
  } catch {
    /* a read-only or missing home: the next boot says unknown */
  }
}

/** Test seam: forget that this process wrote its marker. */
export function __resetExitRecordedForTests(): void {
  written = false;
}

/** Read and remove the marker. Never throws. */
export function consumePreviousExit(o: Opts = {}): PreviousExit {
  const file = join(o.home ?? SLAUDE_HOME, EXIT_FILE);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return { kind: "unknown" };
  }
  try {
    rmSync(file, { force: true });
  } catch {
    /* leave it: the next boot overwrites it */
  }
  try {
    const j = JSON.parse(raw) as { kind?: unknown; signal?: unknown; code?: unknown; at?: unknown };
    const at = typeof j.at === "string" ? j.at : undefined;
    const kind =
      j.kind === "signal" && typeof j.signal === "string" && /^[A-Z0-9]{2,12}$/.test(j.signal)
        ? j.signal
        : j.kind === "clean"
          ? "clean"
          : j.kind === "code" && typeof j.code === "number"
            ? `exit-${Math.trunc(j.code)}`
            : null;
    return kind ? { kind, ...(at ? { at } : {}) } : { kind: "unknown" };
  } catch {
    return { kind: "unknown" };
  }
}

export function bootLine(version: string, role: string, prev: PreviousExit): string {
  const how = prev.kind === "unknown" ? "unknown (no exit marker: a crash, an OOM kill or a node loss)" : `${prev.kind}${prev.at ? ` at ${prev.at}` : ""}`;
  return `[slaude] started ${version} role=${role}; previous process ended: ${how}`;
}

/**
 * Wire a process: log the boot line, then record how this process ends. Call
 * once, early. `exit` is recorded for any ending that passed through
 * process.exit (a clean 0 or a code); signals are recorded by `noteSignal`.
 */
export function initLifecycle(a: { version: string; role: string }, o: Opts = {}): PreviousExit {
  const prev = consumePreviousExit(o);
  console.log(bootLine(a.version, a.role, prev));
  process.on("exit", (code) => recordExit(code === 0 ? { kind: "clean" } : { kind: "code", code }, o));
  return prev;
}

/** In a signal handler: record and log the signal before anything is torn down. */
export function noteSignal(signal: string, tag: string, o: Opts = {}): void {
  console.log(`${tag} received ${signal}`);
  recordExit({ kind: "signal", signal }, o);
}
