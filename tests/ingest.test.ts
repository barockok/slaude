import { describe, test, expect, beforeEach, mock } from "bun:test";
import { mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { paths, SLAUDE_HOME } from "../src/config/home";
import { db } from "../src/db/schema";
import * as ingest from "../src/knowledge/ingest";

beforeEach(async () => {
  await db.run("DELETE FROM kb_ingest_jobs");
  if (existsSync(paths.knowledge)) rmSync(paths.knowledge, { recursive: true, force: true });
  mkdirSync(paths.knowledge, { recursive: true });
});

describe("ingest", () => {
  test("rejects when no slaude_knowledge declared in manifest", async () => {
    writeFileSync(join(SLAUDE_HOME, "slaude.json"), JSON.stringify({ plugins: [], skills: [], knowledge: [] }));
    const r = await ingest.run({ triggeredBy: "U123" });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/slaude_knowledge/i);
  });

  test("rejects when another ingest is running", async () => {
    writeFileSync(join(SLAUDE_HOME, "slaude.json"), JSON.stringify({
      slaude_knowledge: { label: "wiki", git: "x", ref: "main" },
    }));
    mkdirSync(join(paths.knowledge, "wiki"), { recursive: true });
    await db.run(
      "INSERT INTO kb_ingest_jobs (id, label, status, triggered_by, started_at, heartbeat_at) VALUES ('existing', 'wiki', 'running', 'U999', ?, ?)",
      [Date.now(), Date.now()],
    );
    const r = await ingest.run({ triggeredBy: "U123" });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/already running/i);
  });

  test("happy path: acquires lock, runs sub-query, releases lock", async () => {
    writeFileSync(join(SLAUDE_HOME, "slaude.json"), JSON.stringify({
      slaude_knowledge: { label: "wiki", git: "https://example.com/wiki.git", ref: "main" },
    }));
    const kbDir = join(paths.knowledge, "wiki");
    mkdirSync(join(kbDir, "raw"), { recursive: true });
    writeFileSync(join(kbDir, "README.md"), "# wiki schema\nIngest workflow: read raw/, write to wiki/.\n");
    writeFileSync(join(kbDir, "raw", "note-1.md"), "captured note\n");

    const subqueryMock = mock(async () => ({ turns: 3, pages_changed: 2 }));
    const pushMock = mock(async () => ({ sha: "f".repeat(40) }));
    const r = await ingest.run({
      triggeredBy: "U123",
      _runSubQuery: subqueryMock,
      _pushWiki: pushMock,
    });
    expect(r.ok).toBe(true);
    expect(subqueryMock).toHaveBeenCalledTimes(1);
    expect(pushMock).toHaveBeenCalledTimes(1);

    const remaining = await db.query("SELECT status FROM kb_ingest_jobs WHERE status='running'");
    expect(remaining.length).toBe(0);
  });

  test("rejects with invalid slaude.json", async () => {
    writeFileSync(join(SLAUDE_HOME, "slaude.json"), "{not-json");
    const r = await ingest.run({ triggeredBy: "U123" });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/invalid slaude\.json/);
  });

  test("rejects when KB dir does not exist", async () => {
    writeFileSync(join(SLAUDE_HOME, "slaude.json"), JSON.stringify({
      slaude_knowledge: { label: "missing", git: "x", ref: "main" },
    }));
    const r = await ingest.run({ triggeredBy: "U123" });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/does not exist/);
  });

  test("releases lock and returns error on sub-query failure", async () => {
    writeFileSync(join(SLAUDE_HOME, "slaude.json"), JSON.stringify({
      slaude_knowledge: { label: "wiki", git: "x", ref: "main" },
    }));
    const kbDir = join(paths.knowledge, "wiki");
    mkdirSync(kbDir, { recursive: true });
    writeFileSync(join(kbDir, "README.md"), "# wiki\n");

    const r = await ingest.run({
      triggeredBy: "U123",
      _runSubQuery: mock(async () => { throw new Error("subq failed"); }),
      _pushWiki: mock(async () => ({ sha: "f".repeat(40) })),
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/subq failed/);
    const remaining = await db.query("SELECT status FROM kb_ingest_jobs WHERE status='running'");
    expect(remaining.length).toBe(0);
  });

  test("defaultPushWiki pushes raw/ and wiki/ to git", async () => {
    const { execSync } = await import("node:child_process");
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const bareDir = mkdtempSync(join(tmpdir(), "slaude-ingest-bare-"));
    try {
      execSync(`git init --bare -b main "${bareDir}"`, { stdio: "pipe" });
      writeFileSync(join(SLAUDE_HOME, "slaude.json"), JSON.stringify({
        slaude_knowledge: { label: "wiki", git: bareDir, ref: "main" },
      }));
      const kbDir = join(paths.knowledge, "wiki");
      mkdirSync(join(kbDir, "raw"), { recursive: true });
      mkdirSync(join(kbDir, "wiki"), { recursive: true });
      writeFileSync(join(kbDir, "README.md"), "# wiki\n");
      writeFileSync(join(kbDir, "raw", "note.md"), "raw note\n");
      writeFileSync(join(kbDir, "wiki", "page.md"), "wiki page\n");

      const r = await ingest.run({
        triggeredBy: "U123",
        _runSubQuery: mock(async () => ({ turns: 1, pages_changed: 1 })),
      });
      expect(r.ok).toBe(true);
    } finally {
      rmSync(bareDir, { recursive: true, force: true });
    }
  });

  test("invalid lockfile is silently reset during ingest", async () => {
    writeFileSync(join(SLAUDE_HOME, "slaude.json"), JSON.stringify({
      slaude_knowledge: { label: "wiki", git: "https://example.com/wiki.git", ref: "main" },
    }));
    writeFileSync(join(SLAUDE_HOME, "slaude.lock"), "{not-json");
    const kbDir = join(paths.knowledge, "wiki");
    mkdirSync(kbDir, { recursive: true });
    writeFileSync(join(kbDir, "README.md"), "# wiki\n");

    const r = await ingest.run({
      triggeredBy: "U123",
      _runSubQuery: mock(async () => ({ turns: 1, pages_changed: 1 })),
      _pushWiki: mock(async () => ({ sha: "f".repeat(40) })),
    });
    expect(r.ok).toBe(true);
    const lock = JSON.parse(readFileSync(join(SLAUDE_HOME, "slaude.lock"), "utf8"));
    expect(lock.version).toBe(1);
  });

  test("leaves a version 2 lock byte-identical but still ingests", async () => {
    writeFileSync(join(SLAUDE_HOME, "slaude.json"), JSON.stringify({
      slaude_knowledge: { label: "wiki", git: "https://example.com/wiki.git", ref: "main" },
    }));
    const v2 = JSON.stringify({ version: 2, manifest_sha256: "a".repeat(64), marketplaces: {}, skills: {}, knowledge: {} }, null, 2) + "\n";
    writeFileSync(join(SLAUDE_HOME, "slaude.lock"), v2);
    const kbDir = join(paths.knowledge, "wiki");
    mkdirSync(kbDir, { recursive: true });
    writeFileSync(join(kbDir, "README.md"), "# wiki\n");
    const pushMock = mock(async () => ({ sha: "f".repeat(40) }));
    const r = await ingest.run({
      triggeredBy: "U123",
      _runSubQuery: mock(async () => ({ turns: 1, pages_changed: 1 })),
      _pushWiki: pushMock,
    });
    expect(r.ok).toBe(true);
    expect(pushMock).toHaveBeenCalledTimes(1);
    expect(readFileSync(join(SLAUDE_HOME, "slaude.lock"), "utf8")).toBe(v2);
  });

  test("a version 1 lock gets its wiki_sha recorded", async () => {
    writeFileSync(join(SLAUDE_HOME, "slaude.json"), JSON.stringify({
      slaude_knowledge: { label: "wiki", git: "https://example.com/wiki.git", ref: "main" },
    }));
    writeFileSync(join(SLAUDE_HOME, "slaude.lock"), JSON.stringify({ version: 1, generated_at: "2020-01-01T00:00:00.000Z", marketplaces: {}, skills: {}, knowledge: {} }));
    const kbDir = join(paths.knowledge, "wiki");
    mkdirSync(kbDir, { recursive: true });
    writeFileSync(join(kbDir, "README.md"), "# wiki\n");
    const r = await ingest.run({
      triggeredBy: "U123",
      _runSubQuery: mock(async () => ({ turns: 1, pages_changed: 1 })),
      _pushWiki: mock(async () => ({ sha: "e".repeat(40) })),
    });
    expect(r.ok).toBe(true);
    const lock = JSON.parse(readFileSync(join(SLAUDE_HOME, "slaude.lock"), "utf8"));
    expect(lock.version).toBe(1);
    expect(lock.slaude_knowledge.wiki_sha).toBe("e".repeat(40));
  });

  test("defaultRunSubQuery counts turns and page changes", async () => {
    const { defaultRunSubQuery } = await import("../src/knowledge/ingest");
    const kbDir = join(paths.knowledge, "wiki");
    mkdirSync(kbDir, { recursive: true });
    writeFileSync(join(kbDir, "README.md"), "# schema\n");
    const mockQuery = () =>
      (async function* () {
        await new Promise((r) => setTimeout(r, 1));
        yield { type: "result" };
        await new Promise((r) => setTimeout(r, 1));
        yield {
          type: "assistant",
          message: {
            content: [
              { type: "tool_use", name: "Write", input: {} },
              { type: "tool_use", name: "Edit", input: {} },
            ],
          },
        };
        await new Promise((r) => setTimeout(r, 1));
        yield { type: "result" };
      })() as any;
    const result = await defaultRunSubQuery({ kbDir, readme: "# schema", rawFiles: ["a.md"] }, mockQuery);
    expect(result.turns).toBe(2);
    expect(result.pages_changed).toBe(2);
  });

  test("defaultRunSubQuery with passthrough query covers inner generator", async () => {
    const { mock: bunMock } = await import("bun:test");
    // A snapshot: mock.module patches the namespace in place and is process-wide,
    // so the real exports must go back or every later file gets this fake query.
    const realSdk = { ...(await import("@anthropic-ai/claude-agent-sdk")) };
    bunMock.module("@anthropic-ai/claude-agent-sdk", () => ({
      ...realSdk,
      query: ({ prompt }: any) => prompt,
    }));
    try {
      const { defaultRunSubQuery } = await import("../src/knowledge/ingest");
      const kbDir = join(paths.knowledge, "wiki");
      mkdirSync(kbDir, { recursive: true });
      writeFileSync(join(kbDir, "README.md"), "# schema\n");
      const result = await defaultRunSubQuery({ kbDir, readme: "# schema", rawFiles: ["a.md"] });
      expect(result.turns).toBe(0);
      expect(result.pages_changed).toBe(0);
    } finally {
      bunMock.module("@anthropic-ai/claude-agent-sdk", () => realSdk);
    }
  });
});

describe("defaultRunSubQuery env", () => {
  test("passes a scrubbed environment to the SDK child", async () => {
    process.env.SLAUDE_DEPLOY_TOKEN = "d".repeat(40);
    process.env.PERSONA_X = "secret";
    process.env.KEEP_ME = "1";
    let captured: any = null;
    const fake = ((args: any) => {
      captured = args;
      return (async function* () { yield { type: "result" }; })();
    }) as never;
    try {
      await ingest.defaultRunSubQuery({ kbDir: "/tmp/kb", readme: "r", rawFiles: [] }, fake);
    } finally {
      delete process.env.SLAUDE_DEPLOY_TOKEN;
      delete process.env.PERSONA_X;
      delete process.env.KEEP_ME;
    }
    const env = captured.options.env as Record<string, string | undefined>;
    expect(env.SLAUDE_DEPLOY_TOKEN).toBeUndefined();
    expect(env.PERSONA_X).toBeUndefined();
    expect(env.KEEP_ME).toBe("1");
  });
});
