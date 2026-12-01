import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { WebClient } from "@slack/web-api";
import { env } from "../config/env";
import { paths } from "../config/home";
import type { Persona, PersonaConfig } from "./types";
import type { EffectivePersona } from "./effective";
import type { PersonaBackground, PersonaDefinition, PersonaProvider } from "./sync/payload";
import { effectivePersonas, isManaged, stateVersion } from "../db/personas";
import { resolveDbConfig } from "../db/client";
import { SoulDataSchema, type SoulData } from "../soul/data";
import { __resetSoulDataMemo, setSoulData } from "../soul/extract";
import { aliasConflicts } from "./aliases";
import { assertNamedDefault } from "./disk-check";
import { readFileAgent, type FileAgent } from "./file-agent";

export type { Persona, PersonaConfig };

/** A managed tenant's `default` row: its effective model and mcp, and its
 *  provider references (desired layer; not overridable). */
export type DefaultPersonaFields = {
  model: string | null; mcp: unknown; provider?: PersonaProvider | null; runsOn?: string | null;
  /** Desired layer, not overridable: null = every installed KB. */
  kbSources?: string[] | null;
  background?: PersonaBackground | null;
  /** Desired layer: set when the default persona comes from an agent.yaml. */
  definition?: PersonaDefinition | null;
  /** Its stored structure, only with a definition: a boot checks that it parses. */
  soulJson?: unknown;
  /** Set only for a default persona defined by $SLAUDE_HOME/agent.yaml: its soul text. */
  soulMd?: string;
};

export interface PersonaRegistry {
  lookupByUserId(slackUserId: string): Persona | null;
  lookupByName(name: string): Persona | null;
  list(): Persona[];
  isMultiPersonaMode(): boolean;
  /** True when this snapshot is a synced tenant's effective state (the
   *  database), false for the filesystem. A managed registry is complete: a
   *  persona it does not list is not live. */
  isManaged(): boolean;
  /** The retired (tombstoned) persona whose Slack identity this is, or null.
   *  Always null for a filesystem registry, and for an identity a live persona
   *  now holds. */
  tombstonedPersonaFor(slackUserId: string): string | null;
  /** Managed snapshots only: the `default` persona's effective model and mcp,
   *  or null when the tenant has no live `default` row. The default persona is
   *  not in `list()`. Absent on a filesystem registry. */
  defaultPersona?(): DefaultPersonaFields | null;
}

/** The config.json of a persona directory, or null when it has none. */
function readPersonaConfig(name: string, configPath: string): Partial<PersonaConfig> | null {
  if (!existsSync(configPath)) return null;
  // A config.json that does not read would drop the persona's user token and post as the bot: stop instead.
  try {
    const c = JSON.parse(readFileSync(configPath, "utf8")) as Partial<PersonaConfig>;
    if (c && typeof c === "object" && !Array.isArray(c)) return c;
  } catch { /* reported below */ }
  throw new Error(`persona '${name}': config.json is not a valid JSON object`);
}

/**
 * A persona defined by an agent.yaml on disk. Its Slack identity is the file's
 * `slackUserId`, else config.json's; its token only ever comes from config.json.
 * It carries the same fields a database-backed persona does, so readers that
 * ask for the definition work unchanged.
 */
function fileAgentPersona(name: string, configPath: string, a: FileAgent): Persona {
  const cfg = readPersonaConfig(name, configPath);
  const slackUserId = a.slackUserId ?? (typeof cfg?.slackUserId === "string" ? cfg.slackUserId : "");
  if (!slackUserId) throw new Error(`persona '${name}': no Slack user: set slackUserId in agent.yaml or config.json`);
  const slackApiUrl = env.slack.apiUrl();
  const cfgToken = typeof cfg?.userToken === "string" && cfg.userToken ? cfg.userToken : undefined;
  if (a.userToken && cfgToken) throw new Error(`persona '${name}': userToken is set in both agent.yaml and config.json; keep it in one place`);
  const userToken = a.userToken ?? cfgToken;
  return {
    name,
    slackUserId,
    soulMd: a.soulMd,
    config: { slackUserId, name, ...(userToken ? { userToken } : {}) },
    outClient: userToken ? new WebClient(userToken, slackApiUrl ? { slackApiUrl } : undefined) : null,
    soulJson: a.soulJson,
    definition: a.definition,
    ...(a.model !== undefined ? { model: a.model } : {}),
    ...(a.mcp !== undefined ? { mcp: a.mcp } : {}),
  };
}

function loadPersonas(): Persona[] {
  const root = paths.personas;
  if (!existsSync(root)) return [];

  const out: Persona[] = [];
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return [];
  }

  const named = env.defaultPersona();
  for (const entry of entries) {
    // The named default persona is the default, not a persona of its own.
    if (entry === named) continue;
    const dir = join(root, entry);
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }

    const configPath = join(dir, "config.json");
    const soulPath = join(dir, "SOUL.md");

    // An agent.yaml defines the persona. A malformed one stops the process: skipping
    // the persona would let its name fall through to the default persona.
    const fileAgent = readFileAgent(dir, entry);
    if (fileAgent) {
      for (const w of fileAgent.warnings) console.warn(`[persona] ${w}`);
      out.push(fileAgentPersona(entry, configPath, fileAgent));
      continue;
    }

    if (!existsSync(configPath) || !existsSync(soulPath)) {
      console.warn(`[persona] skipping ${entry}: missing config.json or SOUL.md`);
      continue;
    }

    let config: PersonaConfig;
    try {
      config = JSON.parse(readFileSync(configPath, "utf8")) as PersonaConfig;
      if (!config.slackUserId || typeof config.slackUserId !== "string") {
        throw new Error("missing slackUserId");
      }
    } catch (e) {
      console.warn(`[persona] skipping ${entry}: invalid config.json —`, e);
      continue;
    }

    const slackApiUrl = env.slack.apiUrl();
    const outClient = config.userToken
      ? new WebClient(config.userToken, slackApiUrl ? { slackApiUrl } : undefined)
      : null;
    out.push({ name: entry, slackUserId: config.slackUserId, soulPath, config, outClient });
  }

  return out;
}

function snapshot(
  personas: Persona[],
  managed?: {
    tombstoned: Array<{ name: string; slackUserId: string }>;
    defaultPersona: DefaultPersonaFields | null;
  },
  fileDefault?: DefaultPersonaFields | null,
): PersonaRegistry {
  // Names two personas would both answer to: a bad file stops boot (as any bad
  // agent.yaml does); a managed snapshot only warns, so a sync can never take a
  // running gateway down.
  const clashes = aliasConflicts(
    personas.map((p) => ({ name: p.name, aliases: p.soulJson == null ? [] : (SoulDataSchema.safeParse(p.soulJson).data?.aliases ?? []) })),
  );
  if (clashes.length) {
    if (!managed) throw new Error(`agent.yaml aliases: ${clashes.join("; ")}`);
    for (const c of clashes) console.warn(`[persona] ${c}`);
  }
  const byUserId = new Map<string, Persona>(personas.map((p) => [p.slackUserId, p]));
  const byName = new Map<string, Persona>(personas.map((p) => [p.name, p]));
  const retired = new Map<string, string>(
    (managed?.tombstoned ?? []).filter((t) => !byUserId.has(t.slackUserId)).map((t) => [t.slackUserId, t.name]),
  );
  return {
    lookupByUserId: (id) => byUserId.get(id) ?? null,
    lookupByName: (name) => byName.get(name) ?? null,
    list: () => personas,
    isMultiPersonaMode: () => personas.length > 0,
    isManaged: () => managed !== undefined,
    tombstonedPersonaFor: (id) => retired.get(id) ?? null,
    ...(managed ? { defaultPersona: () => managed.defaultPersona } : fileDefault ? { defaultPersona: () => fileDefault } : {}),
  };
}

/** TEST SEAM ONLY: the file-registry snapshot of the given personas (throws on an alias clash). */
export function buildSnapshotForTest(personas: unknown[]): PersonaRegistry {
  return snapshot(personas as Persona[]);
}

/** The default persona defined by $SLAUDE_HOME/agent.yaml, as the fields a managed `default` row carries; null without the file. */
function loadFileDefault(): DefaultPersonaFields | null {
  // With SLAUDE_DEFAULT_PERSONA the file is personas/<name>/agent.yaml; the id stays `default`.
  const named = env.defaultPersona();
  if (named) assertNamedDefault(named, paths.home, paths.personas);
  const a = named ? readFileAgent(join(paths.personas, named), named, process.env, true) : readFileAgent(paths.home, "default");
  if (!a) return null;
  for (const w of a.warnings) console.warn(`[persona] ${w}`);
  if (a.mcp !== undefined) refuseMcpClash(a.mcp);
  return { model: a.model ?? null, mcp: a.mcp ?? null, definition: a.definition, soulJson: a.soulJson, soulMd: a.soulMd };
}

/** The default persona's agent.yaml mcp merges with the machine `.mcp.json`; a server in both is refused. */
function refuseMcpClash(fileMcp: unknown): void {
  const machine = join(paths.home, ".mcp.json");
  if (!existsSync(machine)) return;
  let theirs: string[];
  try {
    theirs = Object.keys((JSON.parse(readFileSync(machine, "utf8")) as { mcpServers?: object }).mcpServers ?? {});
  } catch { return; } // an unreadable machine file is reported where it is loaded
  for (const server of Object.keys((fileMcp as { mcpServers?: object } | null)?.mcpServers ?? {})) {
    if (theirs.includes(server)) {
      throw new Error(`persona 'default': agent.yaml mcp server '${server}' is also in .mcp.json; a server may be defined in one place only`);
    }
  }
}

export function loadPersonaRegistry(): PersonaRegistry {
  return snapshot(loadPersonas(), undefined, loadFileDefault());
}

export interface PersonaState {
  registry: PersonaRegistry;
  /** Null when the tenant has never been synced: it reads the filesystem. */
  managed: { defaultPersona: EffectivePersona | null } | null;
}

/**
 * One source per tenant, never a merge: a tenant that has never been synced
 * reads the filesystem exactly as before; the first sync flips it to effective
 * state from the database. Tombstoned personas are excluded, so their Slack
 * identity stops routing while their rows stay intact. The default persona is
 * not in the snapshot — its soul is served by `personaSoulText()`.
 *
 * sqlite has no persona tables, so it is always the filesystem, decided from
 * configuration rather than from a failed query. On Postgres a failed read
 * throws: falling back to the filesystem on a transient error would flip a
 * managed tenant onto a source it no longer uses.
 */
async function loadPersonaState(tenant: string): Promise<PersonaState> {
  if (resolveDbConfig().dialect === "sqlite" || !(await isManaged(tenant))) {
    return { registry: loadPersonaRegistry(), managed: null };
  }
  const everyRow = await effectivePersonas(tenant, { includeTombstoned: true });
  const all = everyRow.filter((p) => p.tombstonedAt === null);
  const tombstoned = everyRow
    .filter((p) => p.tombstonedAt !== null && p.slackUserId)
    .map((p) => ({ name: p.name, slackUserId: p.slackUserId! }));
  const slackApiUrl = env.slack.apiUrl();
  const personas: Persona[] = all
    .filter((p) => p.name !== "default" && p.slackUserId)
    .map((p) => ({
      name: p.name,
      slackUserId: p.slackUserId!,
      soulMd: p.soulMd,
      config: { slackUserId: p.slackUserId!, name: p.name, ...(p.userToken ? { userToken: p.userToken } : {}) },
      outClient: p.userToken ? new WebClient(p.userToken, slackApiUrl ? { slackApiUrl } : undefined) : null,
      model: p.model,
      mcp: p.mcp ?? null,
      provider: p.provider ?? null,
      runsOn: p.runsOn ?? null,
      kbSources: p.kbSources ?? null,
      background: p.background ?? null,
      soulJson: p.soulJson ?? null,
      ...(p.definition ? { definition: p.definition } : {}),
    }));
  const def = all.find((p) => p.name === "default") ?? null;
  const defaultFields = def
    ? { model: def.model, mcp: def.mcp ?? null, provider: def.provider ?? null, runsOn: def.runsOn ?? null, kbSources: def.kbSources ?? null, background: def.background ?? null, ...(def.definition ? { definition: def.definition, soulJson: def.soulJson } : {}) }
    : null;
  return { registry: snapshot(personas, { tombstoned, defaultPersona: defaultFields }), managed: { defaultPersona: def } };
}

export async function buildPersonaRegistry(tenant: string): Promise<PersonaRegistry> {
  return (await loadPersonaState(tenant)).registry;
}

let stateLoader: (tenant: string) => Promise<PersonaState> = loadPersonaState;

/** Test seam: replace how a rebuild reads the tenant's state (null restores). */
export function __setPersonaStateLoader(f: ((tenant: string) => Promise<PersonaState>) | null) {
  stateLoader = f ?? loadPersonaState;
}

let registry: PersonaRegistry | null = null;
/** Bumped on every install; a rebuild that started before a newer install
 *  discards its result instead of overwriting fresher state. */
let generation = 0;
let inflight: Promise<void> | null = null;
let managedDefaultSoul: string | null = null;
/** Whether the installed default soul pair came from a managed `default` row. */
let defaultPairFromDb = false;

/** The managed `default` persona's soul text, or null when the tenant is not
 *  managed or has no `default` row (then the global SOUL.md is the soul). */
export function getManagedDefaultSoul(): string | null {
  return managedDefaultSoul;
}

export function setManagedDefaultSoul(s: string | null) {
  managedDefaultSoul = s;
}

export function setPersonaRegistry(r: PersonaRegistry) {
  generation++;
  registry = r;
  notifyInstalled(r);
}

/**
 * Listeners told of every installed snapshot (boot, reload signal, poll, and
 * setPersonaRegistry). The agent manager closes warm sessions of personas no
 * longer live; the gateway drops or re-points their routes. A listener that
 * throws is logged and never blocks the install or the other listeners.
 */
const installListeners = new Set<(r: PersonaRegistry) => void>();
export function onPersonaRegistryInstalled(fn: (r: PersonaRegistry) => void): () => void {
  installListeners.add(fn);
  return () => { installListeners.delete(fn); };
}
function notifyInstalled(r: PersonaRegistry) {
  for (const fn of [...installListeners]) {
    try {
      fn(r);
    } catch (e) {
      console.error("[persona] registry install listener failed:", (e as Error).message);
    }
  }
}

/** A named persona a managed registry does not list (retired or removed). */
export class PersonaNotLiveError extends Error {
  constructor(readonly persona: string) {
    super(`persona '${persona}' is not live on this tenant (retired or removed); refusing to act as the default persona`);
  }
}

/**
 * The live persona `name`, or null when an UNMANAGED (filesystem) registry does
 * not list it — the long-standing fallback to the default persona. A managed
 * registry is complete, so a name it does not list throws PersonaNotLiveError:
 * defaulting would hand a retired persona's thread the default's identity,
 * credentials and brain slice.
 */
export function livePersona(name: string, r: PersonaRegistry = getPersonaRegistry()): Persona | null {
  const p = r.lookupByName(name);
  if (p) return p;
  if (r.isManaged()) throw new PersonaNotLiveError(name);
  return null;
}

/**
 * The model a session of persona `name` (undefined = the default persona)
 * defaults to on a MANAGED tenant: its effective model — the git value or a
 * runtime override — or null when it sets none (the caller falls back to
 * SLAUDE_MODEL). On a filesystem registry: the model of an agent.yaml that sets
 * one, else undefined (a session keeps the model its row was created with).
 */
export function managedPersonaModel(name: string | undefined, r: PersonaRegistry = getPersonaRegistry()): string | null | undefined {
  if (!r.isManaged()) {
    // A filesystem persona has a model only when its agent.yaml sets one.
    const own = !name || name === "default" ? r.defaultPersona?.()?.model : r.lookupByName(name)?.model;
    return own ?? undefined;
  }
  if (!name || name === "default") return r.defaultPersona?.()?.model ?? null;
  return r.lookupByName(name)?.model ?? null;
}

/**
 * The model a run of persona `name` uses when nothing per-thread applies (a
 * background pass): the managed persona's effective model, else SLAUDE_MODEL,
 * else "" (none configured). Same precedence a session row with no model
 * follows (manager #sessionModel); a filesystem registry carries no persona
 * model, so its sessions were created with SLAUDE_MODEL as well.
 */
export function personaDefaultModel(name: string | undefined, r: PersonaRegistry = getPersonaRegistry()): string {
  return managedPersonaModel(name, r) ?? env.model() ?? "";
}

/**
 * The provider references of persona `name` (undefined = the default persona)
 * on a managed tenant, or null when it names none (always null on a filesystem
 * registry). References only; values are resolved at bundle build.
 */
export function managedPersonaProvider(name: string | undefined, r: PersonaRegistry = getPersonaRegistry()): PersonaProvider | null {
  if (!r.isManaged()) return null;
  if (!name || name === "default") return r.defaultPersona?.()?.provider ?? null;
  return r.lookupByName(name)?.provider ?? null;
}

/**
 * A persona's agent.yaml additions (undefined name = the default persona), or
 * null when it has no agent.yaml.
 */
export function managedPersonaDefinition(name: string | undefined, r: PersonaRegistry = getPersonaRegistry()): PersonaDefinition | null {
  // A filesystem persona has one only when an agent.yaml on disk defines it.
  if (!name || name === "default") return r.defaultPersona?.()?.definition ?? null;
  return r.lookupByName(name)?.definition ?? null;
}

/** The skill slugs persona `name` may use; null = every skill (no list set). */
export function skillsAllowedFor(name: string | null | undefined, r: PersonaRegistry = getPersonaRegistry()): string[] | null {
  return managedPersonaDefinition(name ?? undefined, r)?.skills ?? null;
}

/** Names of the live personas (the default included) that set provider references. */
export function personasWithProvider(r: PersonaRegistry = getPersonaRegistry()): string[] {
  if (!r.isManaged()) return [];
  const out = r.list().filter((p) => p.provider).map((p) => p.name);
  if (r.defaultPersona?.()?.provider) out.unshift("default");
  return out;
}

/**
 * The node label persona `personaId` runs on (node labels spec §4.5). Signed
 * into the job token and payload at dispatch; the /v1 gate requires it among
 * the calling node's labels. A managed persona's `runs_on`, or "default" when it
 * sets none; a filesystem (or sqlite) persona has no row and is always
 * "default", as is a name the snapshot does not list.
 */
export function runsOnFor(personaId: string | undefined, r: PersonaRegistry = getPersonaRegistry()): string {
  if (!r.isManaged()) return "default";
  const label = !personaId || personaId === "default" ? r.defaultPersona?.()?.runsOn : r.lookupByName(personaId)?.runsOn;
  return label ?? "default";
}

/** Every node label a live persona (the default included) runs on — the
 *  persona half of "labels in use" (node labels spec §4.7). */
export function labelsInUse(r: PersonaRegistry = getPersonaRegistry()): string[] {
  const out = new Set<string>(["default"]);
  if (!r.isManaged()) return [...out];
  out.add(runsOnFor("default", r));
  for (const p of r.list()) out.add(p.runsOn ?? "default");
  return [...out];
}

/**
 * Build the tenant's state and install it: the registry snapshot, plus the
 * default persona's soul pair — its text and its structured soul, always from
 * one source, so approvals and ACLs never disagree with the soul in the prompt:
 *  - a managed `default` row: both from the row;
 *  - none (unmanaged, or no live `default` row): an unmanaged tenant takes the file default
 *    (its agent.yaml) at boot; a managed tenant with no `default` row has an empty structure, so
 *    nobody is admitted. Only a switch
 *    away from the row reloads them; boot already set the disk pair;
 *  - a row whose structure fails validation: the previous pair stays (neither
 *    half is installed), while the rest of the snapshot still installs.
 * Boot, the reload signal and the poll all go through here, so they cannot
 * drift. Resolves true only when this call installed a snapshot; false when a
 * newer rebuild superseded it.
 */
export async function refreshPersonaState(tenant: string): Promise<boolean> {
  const ticket = ++generation;
  const state = await stateLoader(tenant);
  let pair: { text: string | null; data: SoulData; fromDb: boolean } | null = null;
  const def = state.managed?.defaultPersona ?? null;
  if (def) {
    const parsed = SoulDataSchema.safeParse(def.soulJson);
    if (parsed.success) pair = { text: def.soulMd, data: parsed.data, fromDb: true };
    else if (def.definition) {
      // Never the disk soul's ACLs for an agent.yaml default: empty, and sessions refuse to boot.
      console.error(`[persona] the default persona's compiled structure is invalid tenant=${tenant}; it has no access until a sync repairs it`);
      pair = { text: def.soulMd, data: SoulDataSchema.parse({}), fromDb: true };
    } else console.error(`[persona] the default persona's soul structure is invalid tenant=${tenant}; keeping the previous default soul`);
  } else if (state.registry.defaultPersona?.()?.soulMd !== undefined) {
    // $SLAUDE_HOME/agent.yaml: compiled at load, so a pair that does not parse is a bug, not data.
    const f = state.registry.defaultPersona!()!;
    pair = { text: f.soulMd!, data: SoulDataSchema.parse(f.soulJson), fromDb: true };
  } else if (defaultPairFromDb) {
    // Back from a managed row to a home with no agent.yaml: no structure, so nobody is admitted.
    pair = { text: null, data: SoulDataSchema.parse({}), fromDb: false };
  }
  if (ticket !== generation) return false; // a newer install won
  registry = state.registry;
  if (pair) {
    managedDefaultSoul = pair.text;
    setSoulData(pair.data);
    defaultPairFromDb = pair.fromDb;
  }
  notifyInstalled(state.registry);
  return true;
}

/**
 * A reload signal. The current snapshot keeps serving — dropping it would make
 * the next access lazily rebuild from disk, flipping a managed tenant onto the
 * filesystem — while a rebuild from the tenant's source runs in the background.
 * Synchronous to callers; a failed rebuild is logged and the snapshot stays.
 */
export function invalidatePersonaRegistry() {
  const run = refreshPersonaState("default").then(
    () => {},
    (e) => { console.warn("[persona] registry rebuild failed:", (e as Error).message); },
  );
  const tracked: Promise<void> = run.finally(() => {
    if (inflight === tracked) inflight = null;
  });
  inflight = tracked;
}

/** Resolves once the most recent background rebuild has finished. */
export async function whenPersonaRegistrySettled(): Promise<void> {
  while (inflight) await inflight;
}

/** Rebuild the snapshot whenever the tenant's state version changes. The reload
 *  signal makes this faster; the poll makes it certain. */
export function startRegistryRevalidation(tenant: string, everyMs = 10_000): () => void {
  let last: string | null = null;
  let running = false;
  const t = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const v = await stateVersion(tenant);
      if (v === last) return;
      // Record the version only when this rebuild installed it: a superseded
      // one installed nothing, and the rebuild that superseded it may fail.
      if (await refreshPersonaState(tenant)) last = v;
    } catch (e) {
      console.warn("[persona] registry revalidation failed:", (e as Error).message);
    } finally {
      running = false;
    }
  }, everyMs);
  t.unref?.();
  return () => clearInterval(t);
}

/** Test helper: forget every installed snapshot, in-flight rebuild and default
 *  soul pair, including the structured-soul memo the pair writes into. */
export function __resetPersonaRegistry() {
  __resetSoulDataMemo();
  generation++;
  registry = null;
  inflight = null;
  managedDefaultSoul = null;
  defaultPairFromDb = false;
  stateLoader = loadPersonaState;
}

/**
 * The installed snapshot. Lazy init loads the filesystem ONLY when nothing has
 * been installed yet (tests, call sites that run before boot); once a snapshot
 * is installed it is never dropped, so this never falls back to disk.
 */
export function getPersonaRegistry(): PersonaRegistry {
  if (!registry) registry = loadPersonaRegistry();
  return registry;
}
