import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __clearGuardrailsForTests, applyGuardrailChange, readGuardrails } from "../../src/db/guardrails";
import { bootImportGuardrails } from "../../src/guardrails/boot-import";
import { writeBundleManifest } from "../../src/gitops/bundle-manifest";
import { flushAudits } from "../../src/audit/emit";
import { db } from "../../src/db/client";
import { MAX_GUARDRAIL_BYTES } from "../../src/guardrails/format";
import { ensureGuardrailKeyForPg } from "./helpers";

ensureGuardrailKeyForPg();

const gmd = (slug: string, body = "Prose.") => `---\nname: ${slug}\ndescription: d\n---\n${body}\n`;
const HASH_A = "sha256:" + "a".repeat(64);
const HASH_B = "sha256:" + "b".repeat(64);

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "gr-boot-"));
  __clearGuardrailsForTests();
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  delete process.env.SLAUDE_BUNDLE_GUARDRAILS;
});

function bundle(slugs: Record<string, string>, hash = HASH_A, writeManifest = true) {
  mkdirSync(join(home, "guardrails"), { recursive: true });
  for (const [slug, md] of Object.entries(slugs)) {
    mkdirSync(join(home, "guardrails", slug), { recursive: true });
    writeFileSync(join(home, "guardrails", slug, "GUARDRAIL.md"), md);
  }
  if (!writeManifest) return;
  writeBundleManifest(home, {
    version: 1, stage: "uat", mode: "disk", hash, source: HASH_B, commit: null, slaude: "0.46.0",
    machine: null, defaultPersona: null, lock: null, personas: [], guardrails: Object.keys(slugs), files: [],
  });
}

const quiet = { log: () => {} };

describe("bootImportGuardrails", () => {
  test("no .bundle.json: nothing is called", async () => {
    mkdirSync(join(home, "guardrails/alpha"), { recursive: true });
    writeFileSync(join(home, "guardrails/alpha/GUARDRAIL.md"), gmd("alpha"));
    let called = 0;
    const r = await bootImportGuardrails({ home, ...quiet, importer: (async () => { called++; }) as never });
    expect(r).toBeNull();
    expect(called).toBe(0);
    expect((await readGuardrails()).rows).toEqual([]);
  });

  test("a bundle with no guardrails folder: nothing is called", async () => {
    bundle({});
    rmSync(join(home, "guardrails"), { recursive: true });
    let called = 0;
    expect(await bootImportGuardrails({ home, ...quiet, importer: (async () => { called++; }) as never })).toBeNull();
    expect(called).toBe(0);
  });

  test("first boot creates, recording the bundle hash; the second is unchanged and silent", async () => {
    bundle({ alpha: gmd("alpha"), beta: gmd("beta") });
    const lines: string[] = [];
    const first = await bootImportGuardrails({ home, log: (l) => lines.push(l) });
    expect(first?.created).toEqual(["alpha", "beta"]);
    expect(lines.join("\n")).toMatch(/2 created.*ms/s);
    const stored = await readGuardrails();
    expect(stored.rows.map((r) => [r.slug, r.source, r.updatedBy])).toEqual([
      ["alpha", "file", "bundle:aaaaaaaaaaaa"],
      ["beta", "file", "bundle:aaaaaaaaaaaa"],
    ]);
    await flushAudits();
    const count = async () => (await db.query<{ n: number }>(`SELECT COUNT(*) AS n FROM audit_events WHERE action LIKE 'guardrail.%'`))[0]!.n;
    const before = Number(await count());
    const v = stored.manifest!.version;
    const second = await bootImportGuardrails({ home, ...quiet });
    expect(second?.unchanged).toEqual(["alpha", "beta"]);
    expect(second?.created).toEqual([]);
    expect((await readGuardrails()).manifest!.version).toBe(v);
    await flushAudits();
    expect(Number(await count())).toBe(before);
  });

  test("a removed folder is pruned on the next bundle", async () => {
    bundle({ alpha: gmd("alpha"), beta: gmd("beta") });
    await bootImportGuardrails({ home, ...quiet });
    rmSync(join(home, "guardrails/beta"), { recursive: true });
    bundle({ alpha: gmd("alpha") }, HASH_B);
    const r = await bootImportGuardrails({ home, ...quiet });
    expect(r?.removed).toEqual(["beta"]);
    expect((await readGuardrails()).rows.map((x) => x.slug)).toEqual(["alpha"]);
  });

  test("a hand-imported file guardrail is pruned; SLAUDE_BUNDLE_GUARDRAILS=off keeps it and skips the import", async () => {
    await applyGuardrailChange("default", { upsert: [{ slug: "hand", md: gmd("hand"), source: "file" }], by: "cli:me" });
    bundle({ alpha: gmd("alpha") });
    process.env.SLAUDE_BUNDLE_GUARDRAILS = "off";
    expect(await bootImportGuardrails({ home, ...quiet })).toBeNull();
    expect((await readGuardrails()).rows.map((x) => x.slug)).toEqual(["hand"]);
    delete process.env.SLAUDE_BUNDLE_GUARDRAILS;
    const r = await bootImportGuardrails({ home, ...quiet });
    expect(r?.removed).toEqual(["hand"]);
    expect((await readGuardrails()).rows.map((x) => x.slug)).toEqual(["alpha"]);
  });

  test("git and console guardrails are untouched", async () => {
    await applyGuardrailChange("default", {
      upsert: [{ slug: "from-git", md: gmd("from-git"), source: "git" }, { slug: "from-ui", md: gmd("from-ui"), source: "console" }],
      by: "x",
    });
    bundle({ alpha: gmd("alpha") });
    const r = await bootImportGuardrails({ home, ...quiet });
    expect(r?.removed).toEqual([]);
    expect((await readGuardrails()).rows.map((x) => x.slug).sort()).toEqual(["alpha", "from-git", "from-ui"]);
  });

  test("a bad rule refuses the boot naming the folder and leaves the stored set as it was", async () => {
    await applyGuardrailChange("default", { upsert: [{ slug: "hand", md: gmd("hand"), source: "file" }], by: "cli:me" });
    const v = (await readGuardrails()).manifest!.version;
    bundle({ alpha: gmd("alpha"), broken: gmd("broken", "x".repeat(MAX_GUARDRAIL_BYTES + 1)) });
    let err = "";
    try {
      await bootImportGuardrails({ home, ...quiet });
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    }
    expect(err).toContain(join(home, "guardrails"));
    expect(err).toContain("broken");
    const after = await readGuardrails();
    expect(after.manifest!.version).toBe(v);
    expect(after.rows.map((x) => x.slug)).toEqual(["hand"]);
  });

  test("an unreadable .bundle.json refuses the boot", async () => {
    bundle({ alpha: gmd("alpha") });
    writeFileSync(join(home, ".bundle.json"), "{");
    await expect(bootImportGuardrails({ home, ...quiet })).rejects.toThrow(/not valid JSON/);
  });
});
