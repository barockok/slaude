import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openConfined, sessionToolResultsRoot, UploadRefusal } from "../src/gateway/core/confined-file";
import { encodeProjectDir } from "../src/storage/units";

// An upload may read the session's own CLI tool-results directory (where an MCP
// image is saved) and nothing else outside the working directory.

let base: string, home: string, work: string, prev: string | undefined;
const SID = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";

const results = (sid: string, project = encodeProjectDir(work)) => join(home, "projects", project, sid, "tool-results");
const put = (dir: string, name = "shot.jpg") => {
  mkdirSync(dir, { recursive: true });
  const f = join(dir, name);
  writeFileSync(f, "img");
  return f;
};

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "tr-up-")));
  home = join(base, "config");
  work = join(base, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  prev = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = home;
});
afterAll(() => {
  if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = prev;
  rmSync(base, { recursive: true, force: true });
});

describe("session tool-results upload", () => {
  test("this session's tool-results file opens", () => {
    const f = put(results(SID));
    const c = openConfined(f, work, SID);
    expect(c.size).toBe(3);
    c.stream.destroy();
  });

  test("without a session id the same file is refused", () => {
    expect(() => openConfined(put(results(SID, encodeProjectDir(work))), work)).toThrow(UploadRefusal);
  });

  test("another session's results are refused", () => {
    expect(() => openConfined(put(results(OTHER)), work, SID)).toThrow(UploadRefusal);
  });

  test("another project's results are refused", () => {
    expect(() => openConfined(put(results(SID, encodeProjectDir(join(base, "elsewhere")))), work, SID)).toThrow(UploadRefusal);
  });

  test("the home's credentials and the transcript are refused", () => {
    const cred = join(home, ".credentials.json");
    writeFileSync(cred, "{}");
    expect(() => openConfined(cred, work, SID)).toThrow(UploadRefusal);
    const tx = put(join(home, "projects", encodeProjectDir(work)), `${SID}.jsonl`);
    expect(() => openConfined(tx, work, SID)).toThrow(UploadRefusal);
    expect(sessionToolResultsRoot(tx, work, SID)).toBeUndefined();
  });

  test("a symlink in tool-results that points out is refused", () => {
    const dir = results(SID);
    put(dir);
    const secret = join(base, "secret.txt");
    writeFileSync(secret, "s");
    symlinkSync(secret, join(dir, "link.jpg"));
    expect(() => openConfined(join(dir, "link.jpg"), work, SID)).toThrow(UploadRefusal);
  });

  test("a .. path that leaves the directory is refused", () => {
    put(results(SID));
    const cred = join(home, ".credentials.json");
    writeFileSync(cred, "{}");
    expect(() => openConfined(join(results(SID), "..", "..", "..", "..", ".credentials.json"), work, SID)).toThrow(UploadRefusal);
  });

  test("a home outside SLAUDE_HOME and CLAUDE_CONFIG_DIR gives no root", () => {
    const stray = join(base, "stray", "projects", encodeProjectDir(work), SID, "tool-results");
    expect(sessionToolResultsRoot(put(stray), work, SID)).toBeUndefined();
  });
});
