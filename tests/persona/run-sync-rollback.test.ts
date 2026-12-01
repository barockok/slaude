// tests/persona/run-sync-rollback.test.ts
// A pinned older revision (decision 4): SLAUDE_DEPLOY_ALLOW_OLDER=on plus allowOlder plus an audit row.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { db } from "../../src/db/schema";
import { __resetMasterKeyCache } from "../../src/db/crypto";
import * as P from "../../src/db/personas";
import * as AuditEvents from "../../src/db/audit-events";
import { flushAudits } from "../../src/audit/emit";
import { runSync, SyncFailure } from "../../src/persona/sync/run";
import { parseAgentYaml } from "../../src/persona/agent-def";
import { __resetPersonaRegistry } from "../../src/persona/registry";
import { payloadVersionFor } from "../../src/persona/sync/payload";
import { __clearBoxesForTests, boxSetVersion } from "../../src/db/boxes";
import { __resetBoxRegistryForTests } from "../../src/gateway/core/box-registry";
import { boxHighWater } from "../../src/box/high-water";
import { __resetGuardrailKeyForTests } from "../../src/guardrails/integrity";
import { highWater as guardrailHighWater } from "../../src/guardrails/high-water";
import { __clearGuardrailsForTests } from "../../src/db/guardrails";

const T = "default";
const isPg = process.env.SLAUDE_DB === "pg";
const image = (c: string) => `ghcr.io/example/boxes/ruby-dev@sha256:${c.repeat(64)}`;
const g = (slug: string, body: string) => ({ slug, md: `---\nname: ${slug}\n---\n${body}\n` });
const defaultFile = (soul: string) => `name: default\nsoul: ${soul}\nmandate:\n  global: Default mandate.\naccess:\n  manager: UBOSS\n`;

function payload(rev: string, minute: number, o: { soul?: string; boxImage?: string; guardrail?: string } = {}) {
  const personas = [parseAgentYaml("default", defaultFile(o.soul ?? "You are the default.")).spec];
  const boxes = o.boxImage ? [{ name: "ruby-dev", image: o.boxImage }] : undefined;
  return {
    version: payloadVersionFor(personas, [], undefined, boxes),
    revision: rev,
    committedAt: new Date(Date.UTC(2026, 10, 24, 10, minute)).toISOString(),
    personas,
    ...(boxes ? { boxes } : {}),
    ...(o.guardrail ? { guardrails: [g("tone", o.guardrail)] } : {}),
  };
}
const ON = { SLAUDE_BOX: "on", SLAUDE_DEPLOY_ALLOW_OLDER: "on" };
const OFF = { SLAUDE_BOX: "on" };
const run = (p: ReturnType<typeof payload>, env: Record<string, string> = OFF, allowOlder?: boolean) =>
  runSync(T, p, { dryRun: false, env, by: "pipeline", ...(allowOlder === undefined ? {} : { allowOlder }) });
const state = async () => P.syncState(T);

const wipe = async () => {
  for (const t of ["persona_overrides", "persona_sync_state", "personas", "audit_events"]) await db.run(`DELETE FROM ${t}`);
  await __clearBoxesForTests();
  await __clearGuardrailsForTests();
  __resetPersonaRegistry();
  __resetBoxRegistryForTests();
};
beforeEach(async () => {
  process.env.SLAUDE_MASTER_KEY = Buffer.alloc(32, 7).toString("base64");
  __resetMasterKeyCache();
  __resetGuardrailKeyForTests();
  if (isPg) await wipe();
});
afterAll(async () => {
  if (isPg) await wipe();
});

describe.skipIf(!isPg)("sync rollback", () => {
  async function seed() {
    await run(payload("old", 1, { soul: "You are the old default.", boxImage: image("a"), guardrail: "old rule" }));
    await run(payload("new", 2, { soul: "You are the new default.", boxImage: image("b"), guardrail: "new rule" }));
  }
  const older = () => payload("old", 1, { soul: "You are the old default.", boxImage: image("a"), guardrail: "old rule" });
  const rollbackRows = async () => {
    await flushAudits();
    return (await AuditEvents.list({ action: "persona.sync.rollback" })).items;
  };

  test("an older revision is refused by default, with the query alone, and with the switch alone; nothing changes", async () => {
    await seed();
    const before = await state();
    for (const [env, flagValue] of [[OFF, undefined], [OFF, true], [ON, undefined], [ON, false]] as const) {
      const e = await run(older(), env, flagValue).catch((x) => x);
      expect(e).toBeInstanceOf(SyncFailure);
      expect(e.status).toBe(409);
      expect(e.message).toBe("a newer revision is live (new)");
    }
    expect(await state()).toEqual(before);
    expect((await P.effectivePersonas(T))[0]!.soulMd).toBe("You are the new default.");
    expect(await rollbackRows()).toHaveLength(0);
  });

  test("an unknown switch value is the same as off", async () => {
    await seed();
    const e = await run(older(), { ...OFF, SLAUDE_DEPLOY_ALLOW_OLDER: "maybe" }, true).catch((x) => x);
    expect(e.status).toBe(409);
  });

  test("with both, the older revision is applied, audited with both revisions, and version counters only rise", async () => {
    await seed();
    const boxV = await boxSetVersion(T);
    const boxHw = await boxHighWater(T);
    const grHw = await guardrailHighWater(T);
    const before = await state();
    const r = await run(older(), ON, true);
    expect(r.revision).toBe("old");
    expect(r.warnings).toContain("this sync rolls back from revision new to old");
    const after = await state();
    expect(after!.revision).toBe("old");
    expect(after!.committedAt).toBeLessThan(before!.committedAt);
    expect(after!.overrideVersion).toBe(before!.overrideVersion + 1);
    expect((await P.effectivePersonas(T))[0]!.soulMd).toBe("You are the old default.");
    // The box set and guardrail set are new versions of old content: both marks rise, neither falls.
    expect(await boxSetVersion(T)).toBeGreaterThan(boxV);
    expect(await boxHighWater(T)).toBeGreaterThan(boxHw);
    expect(await guardrailHighWater(T)).toBeGreaterThan(grHw);
    const rows = await rollbackRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorKind: "system", actorId: "pipeline", tenantId: T, targetKind: "tenant", targetId: T });
    expect(rows[0]!.details).toMatchObject({ from: "new", to: "old" });
  });

  test("allowing older with a newer payload writes no rollback row", async () => {
    await seed();
    await run(payload("newer", 3, { soul: "You are the newest default.", boxImage: image("b"), guardrail: "new rule" }), ON, true);
    expect(await rollbackRows()).toHaveLength(0);
  });

  test("the audit row is in the same transaction: a failing audit insert rolls the rollback back", async () => {
    await seed();
    const before = await state();
    await db.run(`ALTER TABLE audit_events ADD CONSTRAINT no_rollback_rows CHECK (action <> 'persona.sync.rollback')`);
    try {
      const e = await run(older(), ON, true).catch((x) => x);
      expect(e).toBeInstanceOf(Error);
      expect(await state()).toEqual(before);
      expect((await P.effectivePersonas(T))[0]!.soulMd).toBe("You are the new default.");
    } finally {
      await db.run(`ALTER TABLE audit_events DROP CONSTRAINT no_rollback_rows`);
    }
  });

  test("a dry run with both reports the rollback and changes nothing", async () => {
    await seed();
    const before = await state();
    const r = await runSync(T, older(), { dryRun: true, env: ON, by: "pipeline", allowOlder: true });
    expect(r.warnings).toContain("this sync rolls back from revision new to old");
    expect(await state()).toEqual(before);
    expect(await rollbackRows()).toHaveLength(0);
  });
});
