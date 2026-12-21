import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kbResultsText, kbStatusText, startKbRefresh } from "../../src/knowledge/kb-command";
import { refreshKbs } from "../../src/knowledge/kb-refresh";

const A = "a".repeat(40);
const B = "b".repeat(40);
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "kb-command-"));
  writeFileSync(
    join(home, "slaude.json"),
    JSON.stringify({ knowledge: [{ label: "docs", git: "git@example.com:org/docs.git", track: "main" }, { label: "specs", git: "git@example.com:org/specs.git", track: "main" }] }),
  );
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("kbStatusText", () => {
  test("a declared KB with no refresh yet says so", () => {
    const t = kbStatusText(home);
    expect(t).toContain("`docs`: not refreshed yet");
    expect(t).toContain("`specs`: not refreshed yet");
  });

  test("shows commit, time and outcome, and the last error of a failed KB", () => {
    const at = Date.UTC(2026, 11, 20, 3, 0, 0);
    writeFileSync(
      join(home, "kb-refresh.json"),
      JSON.stringify({
        docs: { at, commit: A, outcome: "imported" },
        specs: { at, commit: B, outcome: "failed", error: "could not read remote" },
      }),
    );
    const t = kbStatusText(home, at + 5 * 60_000);
    expect(t).toContain("`docs`: aaaaaaa, imported at 2026-12-20T03:00:00.000Z (5 min ago)");
    expect(t).toContain("`specs`: bbbbbbb, failed at 2026-12-20T03:00:00.000Z (5 min ago), last error: could not read remote");
  });

  test("a state entry with no commit reads as no commit", () => {
    writeFileSync(join(home, "kb-refresh.json"), JSON.stringify({ docs: { at: 1, commit: null, outcome: "failed", error: "x" } }));
    expect(kbStatusText(home, 2)).toContain("`docs`: no commit, failed");
  });
});

describe("kbResultsText", () => {
  test("nothing to refresh", () => {
    expect(kbResultsText([])).toBe("Nothing to refresh.");
  });

  test("one line per outcome, with the move and the error", () => {
    const t = kbResultsText([
      { label: "a", from: A, to: B, outcome: "imported" },
      { label: "b", from: A, to: A, outcome: "unchanged" },
      { label: "c", from: null, to: B, outcome: "cloned" },
      { label: "d", from: A, to: A, outcome: "failed", error: "network down" },
      { label: "e", from: null, to: null, outcome: "imported" },
    ]);
    expect(t).toContain("- `a`: imported (aaaaaaa to bbbbbbb)");
    expect(t).toContain("- `b`: unchanged (aaaaaaa)");
    expect(t).toContain("- `c`: cloned (bbbbbbb)");
    expect(t).toContain("- `d`: failed (aaaaaaa), error: network down");
    expect(t).toContain("- `e`: imported (no commit)");
  });
});

describe("startKbRefresh", () => {
  const seams = () => ({
    home,
    log: () => {},
    listOnDisk: () => [],
    importKb: async () => {},
    resolveRemote: () => A,
    clone: (_u: string, _r: string, dir: string) => {
      mkdirSync(join(dir, "docs"), { recursive: true });
      mkdirSync(join(dir, "specs"), { recursive: true });
      return A;
    },
  });

  test("an unknown label names the known ones and starts nothing", async () => {
    const s = startKbRefresh("nope", seams());
    expect(s.started).toBe(false);
    expect(s.first).toContain("No knowledge base named `nope`");
    expect(s.first).toContain("`docs`");
    expect(s.first).toContain("`specs`");
    expect(await s.done).toBe("");
  });

  test("no label refreshes every KB and reports each", async () => {
    const s = startKbRefresh(undefined, seams());
    expect(s.started).toBe(true);
    expect(s.first).toBe("Refreshing 2 knowledge bases.");
    const text = await s.done;
    expect(text).toContain("Knowledge refresh done:");
    expect(text).toContain("`docs`: cloned");
    expect(text).toContain("`specs`: cloned");
  });

  test("a label refreshes just that KB", async () => {
    const s = startKbRefresh("docs", seams());
    expect(s.first).toBe("Refreshing 1 knowledge base.");
    const text = await s.done;
    expect(text).toContain("`docs`: cloned");
    expect(text).not.toContain("specs");
  });

  test("while a refresh is running it answers at once and starts nothing", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const first = refreshKbs({ ...seams(), importKb: async () => void (await gate) });
    const s = startKbRefresh(undefined, seams());
    expect(s.started).toBe(false);
    expect(s.first).toContain("already running");
    release();
    await first;
  });

  test("a refresh that finds the guard held after the check reports it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const s = startKbRefresh("docs", { ...seams(), importKb: async () => void (await gate) });
    const second = startKbRefresh("docs", seams());
    expect(second.first).toContain("already running");
    release();
    expect(await s.done).toContain("`docs`: cloned");
  });
});
