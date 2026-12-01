/**
 * SLAUDE_GUARDRAIL_STATE_DIR: the signing key and the high-water mark can live
 * outside the source folder. Unset keeps today's paths; set copies the legacy
 * files once (never lowering the mark) and the file tools refuse the new
 * directory like the old one.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __resetMasterKeyCache } from "../../src/db/crypto";
import {
  GUARDRAILS_DIR,
  GuardrailKeyError,
  HMAC_KEY_FILE,
  __resetGuardrailKeyForTests,
  guardrailKey,
  guardrailProtectedDirs,
  guardrailStateDir,
  hmacKeyFile,
  peekKeySource,
  rowMac,
} from "../../src/guardrails/integrity";
import { HIGH_WATER_FILE, __resetHighWaterForTests, highWater, highWaterFile, raiseHighWater } from "../../src/guardrails/high-water";
import { guardrailFilesHook } from "../../src/guardrails/hooks";
import { paths } from "../../src/config/home";

const pgOnly = process.env.SLAUDE_DB === "pg";
const sig = { signal: new AbortController().signal };
const row = { slug: "r", md: "m", sha: "s", source: "file", version: 1, enabled: true };

let state: string;
const saved = { key: process.env.SLAUDE_MASTER_KEY, dir: process.env.SLAUDE_GUARDRAIL_STATE_DIR };

function reset() {
  __resetMasterKeyCache();
  __resetGuardrailKeyForTests();
}

beforeEach(() => {
  delete process.env.SLAUDE_MASTER_KEY;
  delete process.env.SLAUDE_GUARDRAIL_STATE_DIR;
  state = join(mkdtempSync(join(tmpdir(), "slaude-gstate-")), "state");
  rmSync(GUARDRAILS_DIR, { recursive: true, force: true });
  reset();
});
afterEach(async () => {
  try {
    chmodSync(join(state, ".."), 0o755);
  } catch {}
  rmSync(join(state, ".."), { recursive: true, force: true });
  rmSync(GUARDRAILS_DIR, { recursive: true, force: true });
  if (saved.key !== undefined) process.env.SLAUDE_MASTER_KEY = saved.key;
  else delete process.env.SLAUDE_MASTER_KEY;
  if (saved.dir !== undefined) process.env.SLAUDE_GUARDRAIL_STATE_DIR = saved.dir;
  else delete process.env.SLAUDE_GUARDRAIL_STATE_DIR;
  reset();
  await __resetHighWaterForTests();
});

describe.skipIf(pgOnly)("guardrail state directory", () => {
  test("unset: the key and the mark stay under $SLAUDE_HOME/guardrails", async () => {
    expect(guardrailStateDir()).toBe(GUARDRAILS_DIR);
    expect(hmacKeyFile()).toBe(HMAC_KEY_FILE);
    expect(highWaterFile()).toBe(HIGH_WATER_FILE);
    expect(guardrailProtectedDirs()).toEqual([GUARDRAILS_DIR]);
    expect(peekKeySource()).toBeNull();
    guardrailKey();
    expect(existsSync(HMAC_KEY_FILE)).toBe(true);
    await raiseHighWater("default", 3);
    expect(JSON.parse(readFileSync(HIGH_WATER_FILE, "utf8"))).toEqual({ default: 3 });
  });

  test("set, nothing to migrate: a fresh key and the mark are created in the new directory only", async () => {
    process.env.SLAUDE_GUARDRAIL_STATE_DIR = state;
    expect(guardrailStateDir()).toBe(state);
    expect(guardrailProtectedDirs()).toEqual([GUARDRAILS_DIR, state]);
    expect(peekKeySource()).toBeNull();
    guardrailKey();
    expect(peekKeySource()).toBe("key-file");
    expect(statSync(join(state, ".hmac-key")).mode & 0o777).toBe(0o600);
    await raiseHighWater("default", 4);
    expect(JSON.parse(readFileSync(join(state, ".high-water.json"), "utf8"))).toEqual({ default: 4 });
    expect(existsSync(HMAC_KEY_FILE)).toBe(false);
    expect(existsSync(HIGH_WATER_FILE)).toBe(false);
  });

  test("set over a legacy key: the key is copied, the stored set still verifies, the old file stays", () => {
    const first = guardrailKey();
    const mac = rowMac("t", row);
    const legacy = readFileSync(HMAC_KEY_FILE, "utf8");
    reset();
    process.env.SLAUDE_GUARDRAIL_STATE_DIR = state;
    expect(peekKeySource()).toBe("key-file");
    const second = guardrailKey();
    expect(second.key.equals(first.key)).toBe(true);
    expect(rowMac("t", row)).toBe(mac);
    expect(readFileSync(join(state, ".hmac-key"), "utf8")).toBe(legacy);
    expect(statSync(join(state, ".hmac-key")).mode & 0o777).toBe(0o600);
    expect(readFileSync(HMAC_KEY_FILE, "utf8")).toBe(legacy);
  });

  test("a blank key file in the new directory is replaced by the legacy key; a real one is kept", () => {
    guardrailKey();
    const legacy = readFileSync(HMAC_KEY_FILE, "utf8");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, ".hmac-key"), "  \n");
    process.env.SLAUDE_GUARDRAIL_STATE_DIR = state;
    reset();
    guardrailKey();
    expect(readFileSync(join(state, ".hmac-key"), "utf8")).toBe(legacy);
    writeFileSync(join(state, ".hmac-key"), `${Buffer.alloc(32, 5).toString("base64")}\n`);
    reset();
    expect(guardrailKey().key.equals(Buffer.alloc(32, 5))).toBe(true);
  });

  test("the mark is copied, and never lowered by the copy", async () => {
    mkdirSync(GUARDRAILS_DIR, { recursive: true });
    writeFileSync(HIGH_WATER_FILE, JSON.stringify({ default: 5, other: 2 }));
    process.env.SLAUDE_GUARDRAIL_STATE_DIR = state;
    expect(await highWater("default")).toBe(5);
    expect(JSON.parse(readFileSync(join(state, ".high-water.json"), "utf8"))).toEqual({ default: 5, other: 2 });
    expect(JSON.parse(readFileSync(HIGH_WATER_FILE, "utf8"))).toEqual({ default: 5, other: 2 });

    // The new directory already holds a higher mark and a lower one: legacy raises, never lowers.
    writeFileSync(join(state, ".high-water.json"), JSON.stringify({ default: 9, other: 1, junk: "x" }));
    reset();
    await __resetHighWaterForTests();
    writeFileSync(join(state, ".high-water.json"), JSON.stringify({ default: 9, other: 1 }));
    reset();
    expect(await highWater("default")).toBe(9);
    expect(await highWater("other")).toBe(2);
  });

  test("a legacy mark that is not valid JSON copies as an empty mark", async () => {
    mkdirSync(GUARDRAILS_DIR, { recursive: true });
    writeFileSync(HIGH_WATER_FILE, "not json");
    process.env.SLAUDE_GUARDRAIL_STATE_DIR = state;
    expect(await highWater("default")).toBe(0);
  });

  test("a failed copy of the key throws and names both variables (no fresh key replaces it)", () => {
    guardrailKey();
    reset();
    mkdirSync(join(state, ".."), { recursive: true });
    writeFileSync(state, "a file where the directory should be");
    process.env.SLAUDE_GUARDRAIL_STATE_DIR = state;
    expect(() => guardrailKey()).toThrow(GuardrailKeyError);
    expect(() => guardrailKey()).toThrow(/SLAUDE_GUARDRAIL_STATE_DIR.*SLAUDE_MASTER_KEY/);
  });

  test("a failed copy of the mark warns and reads as no mark", async () => {
    mkdirSync(join(state, ".."), { recursive: true });
    writeFileSync(state, "a file where the directory should be");
    process.env.SLAUDE_GUARDRAIL_STATE_DIR = state;
    const warns: string[] = [];
    const w = console.warn;
    console.warn = (m: string) => void warns.push(String(m));
    try {
      expect(await highWater("default")).toBe(0);
    } finally {
      console.warn = w;
    }
    expect(warns.join("\n")).toMatch(/cannot copy the guardrail state/);
  });

  test.skipIf(process.getuid?.() === 0)("a read-only home with no usable state directory: the error names both variables", () => {
    mkdirSync(join(state, ".."), { recursive: true });
    chmodSync(join(state, ".."), 0o555);
    process.env.SLAUDE_GUARDRAIL_STATE_DIR = join(state, "nested");
    expect(() => guardrailKey()).toThrow(GuardrailKeyError);
    expect(() => guardrailKey()).toThrow(/SLAUDE_GUARDRAIL_STATE_DIR to a writable directory, or set SLAUDE_MASTER_KEY/);
  });

  test.skipIf(process.getuid?.() === 0)("a key file that cannot be created in an existing read-only state directory", () => {
    mkdirSync(state, { recursive: true });
    chmodSync(state, 0o555);
    process.env.SLAUDE_GUARDRAIL_STATE_DIR = state;
    expect(() => guardrailKey()).toThrow(/cannot create the guardrail signing key.*SLAUDE_MASTER_KEY/);
    chmodSync(state, 0o755);
  });

  test("the master key still wins over any key file", () => {
    process.env.SLAUDE_GUARDRAIL_STATE_DIR = state;
    process.env.SLAUDE_MASTER_KEY = Buffer.alloc(32, 7).toString("base64");
    reset();
    expect(guardrailKey().source).toBe("master-key");
    expect(existsSync(state)).toBe(false);
  });
});

describe("file tools and the state directory", () => {
  const hook = (dir: string) => guardrailFilesHook(() => join(paths.workspaces, "t"), () => ({ guardrailsDir: GUARDRAILS_DIR, extraDirs: [dir], dbFile: null }));
  const run = async (h: ReturnType<typeof hook>, tool: string, input: Record<string, unknown>) =>
    ((await h({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input } as any, "t", sig)) as any).hookSpecificOutput?.permissionDecision;

  test("Read of the key in the state directory is refused, and so is Grep or Glob rooted there", async () => {
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, ".hmac-key"), "secret\n");
    const h = hook(state);
    expect(await run(h, "Read", { file_path: join(state, ".hmac-key") })).toBe("deny");
    expect(await run(h, "Grep", { pattern: "a", path: state })).toBe("deny");
    expect(await run(h, "Glob", { pattern: "*", path: state })).toBe("deny");
    expect(await run(h, "Glob", { pattern: join(state, "*") })).toBe("deny");
    // A file elsewhere is still readable.
    expect(await run(h, "Read", { file_path: join(state, "..", "other.txt") })).toBeUndefined();
  });

  test("a symlink that points into the state directory is refused too", async () => {
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, ".hmac-key"), "secret\n");
    const link = join(state, "..", "link");
    require("node:fs").symlinkSync(state, link);
    expect(await run(hook(state), "Read", { file_path: join(link, ".hmac-key") })).toBe("deny");
  });

  test("Write, Edit and NotebookEdit under the state directory are refused", async () => {
    mkdirSync(state, { recursive: true });
    const h = hook(state);
    expect(await run(h, "Write", { file_path: join(state, ".high-water.json"), content: "{}" })).toBe("deny");
    expect(await run(h, "Edit", { file_path: join(state, ".hmac-key"), old_string: "a", new_string: "b" })).toBe("deny");
    expect(await run(h, "NotebookEdit", { notebook_path: join(state, "n.ipynb") })).toBe("deny");
    // The default directory stays refused when a state directory is set as well.
    expect(await run(h, "Write", { file_path: join(GUARDRAILS_DIR, "x", "GUARDRAIL.md"), content: "x" })).toBe("deny");
    expect(await run(h, "Read", { file_path: HMAC_KEY_FILE })).toBe("deny");
  });

  test("the manager passes the state directory to the hook", () => {
    const src = readFileSync(join(import.meta.dir, "../../src/agent/manager.ts"), "utf8");
    expect(src).toMatch(/extraDirs: guardrailProtectedDirs\(\)/);
  });
});
