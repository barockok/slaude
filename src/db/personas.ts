// src/db/personas.ts
/**
 * The two persona layers and the live revision. This is the only module that
 * reads or writes persona_overrides and persona_sync_state, and the only one
 * that encrypts personas.user_token or any mcp value.
 *
 * Effective state comes from mergeEffective (src/persona/effective.ts); nothing
 * here combines the layers itself.
 */
import { randomUUID } from "node:crypto";
import { guardedProjection } from "./account-projection";
import { ensureRefs, type RecordEntry, type RefUse } from "../domain/sync-refs";
import type { DomainEvent } from "./domain";
import type { EnvironmentsReport } from "../remote/definitions/sync";
import type { BoxSyncReport } from "./boxes";
import type { DbClient } from "./client";
import { db, dbDialect } from "./schema";
import * as AuditEvents from "./audit-events";
import { GLOBAL_SCOPE, versionScope } from "./skill-versions";
import { encrypt, decrypt, isEncrypted } from "./crypto";
import { mergeEffective, sameDesired, type DesiredPersona, type EffectivePersona, type Override, type OverrideField } from "../persona/effective";

/** The persona tables exist on Postgres only; sqlite has no persona sync. */
export const PERSONA_SYNC_NEEDS_PG = "persona sync requires Postgres (SLAUDE_DB=pg); this deployment runs on sqlite";

export class NotManagedError extends Error {
  readonly status = 409 as const;
  constructor(tenant: string) { super(`tenant '${tenant}' is not managed as code yet — run a sync first`); }
}
export class NameTakenError extends Error {
  readonly status = 409 as const;
  constructor(name: string) { super(`persona '${name}' is managed in git`); }
}
export class IdentityTakenError extends Error {
  readonly status = 409 as const;
  constructor(name: string) { super(`persona '${name}' cannot take a Slack identity another persona already uses`); }
}
export class PersonaNotFoundError extends Error {
  readonly status = 404 as const;
  constructor(name: string) { super(`no live persona named '${name}'`); }
}
export class StaleRevisionError extends Error {
  readonly status = 409 as const;
  constructor(readonly live: string) { super(`a newer revision is live (${live})`); }
}

export interface ApplyResult {
  created: string[]; updated: string[]; unchanged: string[]; tombstoned: string[]; overridesWiped: number;
  /** Declared domain records this sync created (ids and masked references). */
  records?: RecordEntry[];
  /** Audit events for those records; the caller emits them after commit. */
  domainEvents?: DomainEvent[];
  /** The record writes failed and were rolled back to a savepoint; the persona sync still committed. */
  recordsFailed?: boolean;
  /** Environment definitions this sync wrote (names only); absent when the payload carried no `environments` list. */
  environments?: EnvironmentsReport;
  /** Boxes this sync wrote (names, versions and a diff summary); absent when the payload carried no `boxes` list. */
  boxes?: BoxSyncReport;
}

type Row = {
  name: string; slack_user_id: string | null; user_token: string | null; model_default: string | null;
  soul_md: string; soul_json: unknown; mcp_json: unknown; provider_json: unknown; runs_on: string | null; kb_sources: unknown; background: unknown; definition: unknown;
  origin: "git" | "runtime"; tombstoned_at: number | null;
};

const ROW_COLUMNS =
  "name, slack_user_id, user_token, model_default, soul_md, soul_json, mcp_json, provider_json, runs_on, kb_sources, background, definition, origin, tombstoned_at";

// provider_json holds references only (WS-A §4), never a value, so it is
// stored as plain JSONB: an operator can read which secret a persona names.
const providerJson = (p: DesiredPersona["provider"]) => (p ? JSON.stringify(p) : null);
// kb_sources: null = every installed KB, [] = none (WS-C §4.1), so an empty
// array is stored as itself, never collapsed to null.
const kbSourcesJson = (k: DesiredPersona["kbSources"]) => (k == null ? null : JSON.stringify(k));
// background: null = the defaults (environment budget, UTC).
const backgroundJson = (b: DesiredPersona["background"]) => (b == null ? null : JSON.stringify(b));
// definition: null = the older layout; an object (even empty) = an agent.yaml.
const definitionJson = (d: DesiredPersona["definition"]) => (d == null ? null : JSON.stringify(d));

// mcp is stored as an encrypted string inside the JSONB column, so the column
// type stays as 0001 defined it while the value is never plaintext at rest.
const encJson = (v: unknown) => (v == null ? null : JSON.stringify(encrypt(JSON.stringify(v))));
const decJson = (v: unknown) => {
  if (v == null) return null;
  // The driver may hand back the JSONB string already parsed (the envelope) or
  // still JSON-quoted; either way the plaintext is only ever the decrypted value.
  let s: unknown = v;
  if (typeof s === "string" && !isEncrypted(s)) s = JSON.parse(s);
  return typeof s === "string" && isEncrypted(s) ? JSON.parse(decrypt(s)) : s;
};
const parseJson = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);

function toDesired(r: Row): DesiredPersona {
  return {
    name: r.name,
    slackUserId: r.slack_user_id,
    userToken: r.user_token ? decrypt(r.user_token) : null,
    model: r.model_default,
    soulMd: r.soul_md,
    soulJson: parseJson(r.soul_json),
    mcp: decJson(r.mcp_json),
    provider: (parseJson(r.provider_json) as DesiredPersona["provider"]) ?? null,
    runsOn: r.runs_on ?? null,
    kbSources: (parseJson(r.kb_sources) as string[] | null) ?? null,
    background: (parseJson(r.background) as DesiredPersona["background"]) ?? null,
    definition: (parseJson(r.definition) as DesiredPersona["definition"]) ?? null,
    origin: r.origin,
    tombstonedAt: r.tombstoned_at == null ? null : Number(r.tombstoned_at),
  };
}

export async function syncState(tenant: string) {
  const r = await db.one<{ revision: string; committed_at: number; override_version: number }>(
    `SELECT revision, committed_at, override_version FROM persona_sync_state WHERE tenant_id = ?`, [tenant]);
  return r ? { revision: r.revision, committedAt: Number(r.committed_at), overrideVersion: Number(r.override_version) } : null;
}

/**
 * Whether migration 0014 (personas.provider_json) is applied. A gateway run
 * with SLAUDE_MIGRATE_ON_BOOT=0 against an older schema would otherwise fail a
 * sync with a raw SQL error; sync checks this first and refuses by name.
 */
export async function providerColumnPresent(): Promise<boolean> {
  return personasColumnPresent("provider_json");
}

/** Whether migration 0017 (personas.kb_sources) is applied; same reason. */
export async function kbSourcesColumnPresent(): Promise<boolean> {
  return personasColumnPresent("kb_sources");
}

/** Whether migration 0020 (personas.background) is applied; same reason. */
export async function backgroundColumnPresent(): Promise<boolean> {
  return personasColumnPresent("background");
}

/** Whether migration 0036 (personas.definition) is applied; same reason. */
export async function definitionColumnPresent(): Promise<boolean> {
  return personasColumnPresent("definition");
}

async function personasColumnPresent(column: string): Promise<boolean> {
  const r = await db.one<{ n: number }>(
    `SELECT COUNT(*) AS n FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'personas' AND column_name = ?`, [column]);
  return Number(r?.n ?? 0) > 0;
}

export async function isManaged(tenant: string): Promise<boolean> {
  return (await syncState(tenant)) !== null;
}

export async function stateVersion(tenant: string): Promise<string> {
  const s = await syncState(tenant);
  return s ? `${s.revision}:${s.overrideVersion}` : "unmanaged";
}

async function desiredRows(tenant: string, opts: { includeTombstoned?: boolean }): Promise<Row[]> {
  return db.query<Row>(
    `SELECT ${ROW_COLUMNS}
     FROM personas WHERE tenant_id = ? ${opts.includeTombstoned ? "" : "AND tombstoned_at IS NULL"} ORDER BY name`,
    [tenant]);
}

/** The git-desired layer only: no overrides applied. */
export async function desiredPersonas(tenant: string, opts: { includeTombstoned?: boolean } = {}): Promise<DesiredPersona[]> {
  return (await desiredRows(tenant, opts)).map(toDesired);
}

export async function effectivePersonas(tenant: string, opts: { includeTombstoned?: boolean } = {}): Promise<EffectivePersona[]> {
  const rows = await desiredRows(tenant, opts);
  const ovs = await db.query<{ persona_name: string; field: OverrideField; value: string }>(
    `SELECT persona_name, field, value FROM persona_overrides WHERE tenant_id = ?`, [tenant]);
  return rows.map((r) => mergeEffective(
    toDesired(r),
    ovs.filter((o) => o.persona_name === r.name).map((o): Override => ({ field: o.field, value: JSON.parse(decrypt(o.value)) })),
  ));
}

/** One persona's two layers, read by name in a single snapshot of each table,
 *  or null when there is no such row (tombstoned rows only when asked). */
export async function personaByName(
  tenant: string,
  name: string,
  opts: { includeTombstoned?: boolean } = {},
): Promise<{ desired: DesiredPersona; effective: EffectivePersona } | null> {
  const r = await db.one<Row>(
    `SELECT ${ROW_COLUMNS}
     FROM personas WHERE tenant_id = ? AND name = ? ${opts.includeTombstoned ? "" : "AND tombstoned_at IS NULL"}`,
    [tenant, name]);
  if (!r) return null;
  const ovs = await db.query<{ field: OverrideField; value: string }>(
    `SELECT field, value FROM persona_overrides WHERE tenant_id = ? AND persona_name = ?`, [tenant, name]);
  const desired = toDesired(r);
  return { desired, effective: mergeEffective(desired, ovs.map((o): Override => ({ field: o.field, value: JSON.parse(decrypt(o.value)) }))) };
}

/** What a sync records about itself. */
export type SyncMeta = {
  revision: string; committedAt: number; by: string;
  /**
   * Accept a revision older than the live one (a rollback). Set only by runSync, after the gateway switch
   * SLAUDE_DEPLOY_ALLOW_OLDER and the request flag both said yes. A real step back writes one
   * `persona.sync.rollback` audit row in this transaction, so the change and its record commit or fail together.
   */
  allowOlder?: boolean;
};

export async function applySync(
  tenant: string,
  rows: DesiredPersona[],
  meta: SyncMeta,
  /** References the personas carry; missing records are created in this transaction, in state declared. */
  refs?: { uses: RefUse[]; workspaces: string[] },
  /** Written in the same transaction (environment definitions); a throw rolls the personas back too. */
  alsoApply?: (tx: DbClient) => Promise<EnvironmentsReport>,
  /** Written in the same transaction (the box set); a throw rolls the personas back too. */
  applyBoxSet?: (tx: DbClient) => Promise<BoxSyncReport>,
): Promise<ApplyResult> {
  return db.transaction(async (tx) => {
    const now = Date.now();
    // override_version counts EVERY write to the tenant's persona state (syncs
    // included), never resets, so stateVersion never repeats after a change.
    // The ordering check and the write are one statement, so two concurrent
    // syncs cannot both pass it. Same shape as CronJobs.claimDue.
    await tx.run(`INSERT INTO tenants (id, name, status, created_at) VALUES (?, ?, 'active', ?) ON CONFLICT (id) DO NOTHING`,
      [tenant, tenant, now]);
    // Read the live row first (locked on Postgres) only on the rollback path, so the audit row can name both revisions.
    const prior = meta.allowOlder
      ? await tx.one<{ revision: string; committed_at: number }>(
        `SELECT revision, committed_at FROM persona_sync_state WHERE tenant_id = ?${tx.dialect === "pg" ? " FOR UPDATE" : ""}`, [tenant])
      : null;
    const stale = meta.allowOlder ? "" : "WHERE persona_sync_state.committed_at <= excluded.committed_at";
    const claimed = await tx.query<{ tenant_id: string }>(
      `INSERT INTO persona_sync_state (tenant_id, revision, committed_at, synced_at, synced_by, override_version)
       VALUES (?, ?, ?, ?, ?, 1)
       ON CONFLICT (tenant_id) DO UPDATE SET
         revision = excluded.revision, committed_at = excluded.committed_at,
         synced_at = excluded.synced_at, synced_by = excluded.synced_by,
         override_version = persona_sync_state.override_version + 1
       ${stale}
       RETURNING tenant_id`,
      [tenant, meta.revision, meta.committedAt, now, meta.by]);
    if (!claimed.length) {
      const live = await tx.one<{ revision: string }>(`SELECT revision FROM persona_sync_state WHERE tenant_id = ?`, [tenant]);
      throw new StaleRevisionError(live?.revision ?? "unknown");
    }
    if (prior && Number(prior.committed_at) > meta.committedAt) {
      const at = Date.now();
      const details = { from: prior.revision, to: meta.revision, fromCommittedAt: Number(prior.committed_at), toCommittedAt: meta.committedAt };
      await AuditEvents.insert({
        id: `${AuditEvents.timeKey(at)}-${randomUUID().replace(/-/g, "").slice(0, 12)}`, tenantId: tenant, persona: "default", at, actorKind: "system", actorId: meta.by,
        action: "persona.sync.rollback", targetKind: "tenant", targetId: tenant,
        summary: `persona sync rolled back from ${prior.revision} to ${meta.revision}`, details,
      }, JSON.stringify(details), tx);
    }

    const existing = new Map(
      (await tx.query<Row>(`SELECT ${ROW_COLUMNS} FROM personas WHERE tenant_id = ?`, [tenant])).map((r) => [r.name, toDesired(r)]));
    const result: ApplyResult = { created: [], updated: [], unchanged: [], tombstoned: [], overridesWiped: 0 };
    const incoming = new Set(rows.map((r) => r.name));

    for (const r of rows) {
      const prev = existing.get(r.name);
      if (!prev) result.created.push(r.name);
      else if (prev.origin === "git" && sameDesired(prev, r)) result.unchanged.push(r.name);
      else result.updated.push(r.name);
      await tx.run(
        `INSERT INTO personas (id, tenant_id, name, soul_md, soul_json, soul_sha, model_default, mcp_json, provider_json, runs_on, kb_sources, background, definition,
                               slack_user_id, user_token, origin, source_revision, tombstoned_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'git', ?, NULL, ?, ?)
         ON CONFLICT (tenant_id, name) DO UPDATE SET
           soul_md = excluded.soul_md, soul_json = excluded.soul_json, model_default = excluded.model_default,
           mcp_json = excluded.mcp_json, provider_json = excluded.provider_json, runs_on = excluded.runs_on, kb_sources = excluded.kb_sources, background = excluded.background, definition = excluded.definition,
           slack_user_id = excluded.slack_user_id, user_token = excluded.user_token,
           origin = 'git', source_revision = excluded.source_revision, tombstoned_at = NULL, updated_at = excluded.updated_at`,
        [randomUUID(), tenant, r.name, r.soulMd, JSON.stringify(r.soulJson ?? null), r.model, encJson(r.mcp),
         providerJson(r.provider), r.runsOn ?? null, kbSourcesJson(r.kbSources), backgroundJson(r.background), definitionJson(r.definition), r.slackUserId, r.userToken ? encrypt(r.userToken) : null, meta.revision, now, now]);
    }
    for (const [name, prev] of existing) {
      if (incoming.has(name) || prev.tombstonedAt !== null) continue;
      await tx.run(`UPDATE personas SET tombstoned_at = ? WHERE tenant_id = ? AND name = ?`, [now, tenant, name]);
      // Its skill history is private to it: a later persona of this name must not
      // read it. The log has no tenant, so a same-named live persona keeps it.
      const scope = versionScope(name);
      if (scope !== GLOBAL_SCOPE) {
        await tx.run(
          `DELETE FROM skill_versions WHERE scope = ? AND NOT EXISTS (SELECT 1 FROM personas WHERE name = ? AND tombstoned_at IS NULL)`,
          [scope, name],
        );
      }
      result.tombstoned.push(name);
    }
    const wiped = await tx.run(`DELETE FROM persona_overrides WHERE tenant_id = ?`, [tenant]);
    result.overridesWiped = wiped.changes ?? 0;
    if (alsoApply) result.environments = await alsoApply(tx);
    if (applyBoxSet) result.boxes = await applyBoxSet(tx);
    if (refs) {
      // Savepoint: a CHECK, FK, unique or deadlock failure here must not roll back the persona sync.
      const made = await guardedProjection(tx, "sync records", null, () => ensureRefs(refs.uses, refs.workspaces, tx));
      if (made) {
        result.records = made.created;
        result.domainEvents = made.events;
      } else {
        result.recordsFailed = true;
      }
    }
    return result;
  });
}

/**
 * Persona names by state, across tenants: `live` has a row in use, `removed`
 * has only tombstoned rows. Empty on sqlite, which has no personas table.
 */
export async function personaNameStates(): Promise<{ live: Set<string>; removed: Set<string> }> {
  const live = new Set<string>();
  const tombstoned = new Set<string>();
  if (dbDialect() !== "pg") return { live, removed: tombstoned };
  for (const r of await db.query<{ name: string; tombstoned_at: number | string | null }>("SELECT name, tombstoned_at FROM personas")) {
    (r.tombstoned_at === null ? live : tombstoned).add(r.name);
  }
  return { live, removed: new Set([...tombstoned].filter((n) => !live.has(n))) };
}

async function requireManaged(tenant: string) {
  if (!(await isManaged(tenant))) throw new NotManagedError(tenant);
}

export async function setOverride(tenant: string, name: string, field: OverrideField, value: unknown, by: string) {
  await requireManaged(tenant);
  await db.transaction(async (tx) => {
    // First statement: the sync-state row lock serialises with applySync, whose first write is the same row.
    await tx.run(`UPDATE persona_sync_state SET override_version = override_version + 1 WHERE tenant_id = ?`, [tenant]);
    const live = await tx.one<{ name: string }>(
      `SELECT name FROM personas WHERE tenant_id = ? AND name = ? AND tombstoned_at IS NULL`, [tenant, name]);
    if (!live) throw new PersonaNotFoundError(name);
    await tx.run(
      `INSERT INTO persona_overrides (tenant_id, persona_name, field, value, set_by, set_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id, persona_name, field) DO UPDATE SET value = excluded.value, set_by = excluded.set_by, set_at = excluded.set_at`,
      [tenant, name, field, encrypt(JSON.stringify(value)), by, Date.now()]);
  });
}

export async function clearOverride(tenant: string, name: string, field: OverrideField): Promise<boolean> {
  await requireManaged(tenant);
  return db.transaction(async (tx) => {
    // First statement: the sync-state row lock serialises with applySync, whose first write is the same row.
    await tx.run(`UPDATE persona_sync_state SET override_version = override_version + 1 WHERE tenant_id = ?`, [tenant]);
    const r = await tx.run(`DELETE FROM persona_overrides WHERE tenant_id = ? AND persona_name = ? AND field = ?`, [tenant, name, field]);
    return (r.changes ?? 0) > 0;
  });
}

export async function createRuntimePersona(tenant: string, row: DesiredPersona, by: string) {
  await requireManaged(tenant);
  await db.transaction(async (tx) => {
    // First statement: the sync-state row lock serialises with applySync, whose first write is the same row.
    await tx.run(`UPDATE persona_sync_state SET override_version = override_version + 1 WHERE tenant_id = ?`, [tenant]);
    const taken = await tx.one<{ origin: string }>(`SELECT origin FROM personas WHERE tenant_id = ? AND name = ?`, [tenant, row.name]);
    if (taken?.origin === "git") throw new NameTakenError(row.name);
    if (row.slackUserId) {
      const dup = await tx.one<{ name: string }>(
        `SELECT name FROM personas WHERE tenant_id = ? AND slack_user_id = ? AND name <> ? AND tombstoned_at IS NULL`,
        [tenant, row.slackUserId, row.name]);
      if (dup) throw new IdentityTakenError(row.name);
    }
    const now = Date.now();
    const written = await tx.query<{ name: string }>(
      `INSERT INTO personas (id, tenant_id, name, soul_md, soul_json, model_default, mcp_json, provider_json, runs_on, kb_sources, background, slack_user_id, user_token,
                             origin, source_revision, tombstoned_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'runtime', NULL, NULL, ?, ?)
       ON CONFLICT (tenant_id, name) DO UPDATE SET
         soul_md = excluded.soul_md, soul_json = excluded.soul_json, model_default = excluded.model_default,
         mcp_json = excluded.mcp_json, provider_json = excluded.provider_json, runs_on = excluded.runs_on, kb_sources = excluded.kb_sources, background = excluded.background,
         slack_user_id = excluded.slack_user_id, user_token = excluded.user_token,
         tombstoned_at = NULL, updated_at = excluded.updated_at
       WHERE personas.origin = 'runtime'
       RETURNING name`,
      [randomUUID(), tenant, row.name, row.soulMd, JSON.stringify(row.soulJson ?? null), row.model, encJson(row.mcp),
       providerJson(row.provider), row.runsOn ?? null, kbSourcesJson(row.kbSources), backgroundJson(row.background), row.slackUserId, row.userToken ? encrypt(row.userToken) : null, now, now]);
    // A git row appeared after the read above: never overwrite it.
    if (!written.length) throw new NameTakenError(row.name);
    void by; // audited by the caller: the panel records panel.persona.onboard
  });
}
