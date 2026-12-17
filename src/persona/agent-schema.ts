/**
 * The shape of `personas/<name>/agent.yaml`, defined once.
 *
 * `parseAgentYaml` (agent-def.ts) parses a file with `AgentSchema`, and
 * `scripts/gen-agent-schema.ts` turns the same schema into
 * `docs/site/schemas/agent.schema.json` for editors. Every field's `.describe()` text is
 * written for the operator who edits the file; it shows up as the hover help.
 *
 * What lives here is the shape: keys, types, patterns, lengths, which values
 * may be null. Rules that need more than one value stay in agent-def.ts: the
 * name matching its directory, repeated entries, a valid regular expression,
 * and the soul's own `## Channel` sections.
 *
 * Error messages never carry the offending value. A message here may name the
 * kind of thing expected and a pattern, nothing from the input. Keys are echoed
 * only through `safeKey` (see agent-def.ts).
 */
import { z } from "zod";
import { GUARDRAIL_SLUG_RE } from "../guardrails/format";
import { SKILL_SLUG_RE } from "../skills/loader";
import { BOX_NAME_RE } from "../box/definition";
import { CHANNEL_ID_RE, USER_ID_RE } from "../refs/ids";
import { anchored, CHANNEL_REF_SRC, parseRef, SRC, USER_REF_SRC } from "../refs/parse";
import type { RefRole } from "../refs/types";
import { aliasIssues, ALIAS_MAX_COUNT, ALIAS_MIN_LENGTH } from "./aliases";
import { ENV_ALLOW_MAX, ENV_DEF_NAME_RE } from "../remote/definitions/name";

export { CHANNEL_ID_RE, USER_ID_RE };

/** Where the docs site serves the generated JSON Schema (docs/site/build.mjs copies docs/site/schemas/). */
export const AGENT_SCHEMA_URL = "https://barockok.github.io/slaude/schemas/agent.schema.json";
/** First line of an exported agent.yaml: editors running yaml-language-server read the schema from it. */
export const AGENT_YAML_MODELINE = `# yaml-language-server: $schema=${AGENT_SCHEMA_URL}`;

/** The legacy boundary forms: `channel:<id>` (the bare Slack shortcut), the trust classes and dm. */
export const BOUNDARY_RE = /^(?:channel:[CGD][A-Z0-9]+|trust:(?:public|trusted)|dm)$/;
export const DESCRIPTION_MAX = 2000;
/** The one `session` value there is. */
export const SESSION_VALUES = ["channel"] as const;
export const ENGAGE_LEVELS = ["mention", "addressed", "contribute"] as const;
export const THREADS_MODES = ["legacy", "own", "off"] as const;
export const ENGAGE_MODES = ["shadow", "on"] as const;

const NO_VALUE = "has no value: list entries, write [] for none, or remove the key for all";

/**
 * A type error message that depends on what was written: a bare `key:` (null)
 * can mean something other than a wrong type, and a missing required key reads
 * differently again. Only the kind of mistake is looked at, never the value.
 */
const typeMessage = (m: { other: string; null?: string; missing?: string }): z.RawCreateParams => ({
  errorMap: (issue, ctx) => {
    if (issue.code !== z.ZodIssueCode.invalid_type) return { message: ctx.defaultError };
    if (ctx.data === undefined && m.missing) return { message: m.missing };
    if (ctx.data === null && m.null) return { message: m.null };
    return { message: m.other };
  },
});

const text = (what: string) => z.string(typeMessage({ other: `must be ${what}` }));

/**
 * A reference field. The shape (a typed reference of the right kind, or the
 * legacy bare Slack id) is one pattern, so the JSON Schema carries it; what
 * only code can check (an email's domain, say) is a refinement. Messages name
 * the kinds, never the value. The typed form is the one to write: the bare id
 * is accepted for one more release and warned about when the file compiles.
 */
const refField = (role: "user" | "channel", opts: { required?: boolean } = {}) => {
  const what = role === "user" ? "user reference (slack:user:<id>, email:<address>, ...)" : "channel reference (slack:channel:<id>, ...)";
  const bare = role === "user" ? SRC.bareUser : SRC.bareChannel;
  const typed = role === "user" ? USER_REF_SRC : CHANNEL_REF_SRC;
  const msg = `must be a ${what}, or a bare Slack ${role === "user" ? "user" : "channel"} id (deprecated)`;
  const re = new RegExp(anchored(`${typed}|${bare}`));
  return z
    .string(typeMessage({ other: msg, ...(opts.required ? { missing: "is required", null: "is required" } : {}) }))
    .regex(re, msg)
    .superRefine((v, ctx) => {
      const why = refProblem(v, role);
      if (why) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `is not a valid reference: ${why}` });
    });
};
/** Why a string that has the right shape is still not a usable reference, or undefined. Fixed text, no value. */
function refProblem(v: string, role: "user" | "channel"): string | undefined {
  if ((role === "user" ? USER_ID_RE : CHANNEL_ID_RE).test(v)) return undefined;
  const r = parseRef(v, [role]);
  return r.ok ? undefined : r.reason;
}
const refList = (role: "user" | "channel") =>
  z.array(refField(role), typeMessage({ other: `must be a list of ${role} references` }));
const userRef = () => refField("user");
const channelRef = () => refField("channel");
const slugs = (re: RegExp, nullMessage?: string) => {
  const msg = `must be a slug (${re.source})`;
  return z.array(z.string(typeMessage({ other: msg })).regex(re, msg), typeMessage({ other: "must be a list of slugs", null: nullMessage }));
};
// z.record builds its result with plain assignment, so a `__proto__` key in
// provider or mcp is dropped from the parsed value (it does not become the
// prototype). The old code passed the YAML map through untouched; the key is
// never meaningful in either, and the JSON Schema still allows it.
const mapping = (msg = "must be a mapping") => z.record(z.unknown(), typeMessage({ other: msg }));
/** A key may be left out or written as a bare `key:`; both mean "not set". */
const optional = <T extends z.ZodTypeAny>(s: T) => s.nullable().optional();

const SLACK_USER_MSG = "must be a Slack user reference such as slack:user:U0EXAMPLE, or a bare Slack id (deprecated), as text";
const BOUNDARY_MSG = "must be a channel reference (slack:channel:<id>), trust:public, trust:trusted or dm";
const BOUNDARY_FIELD_RE = new RegExp(anchored(`${CHANNEL_REF_SRC}|${SRC.selector}|${SRC.legacyBoundary}`));

const scopedEntry = z
  .object(
    {
      boundary: z
        .string(typeMessage({ other: BOUNDARY_MSG }))
        .regex(BOUNDARY_FIELD_RE, BOUNDARY_MSG)
        .superRefine((v, ctx) => {
          if (BOUNDARY_RE.test(v)) return;
          const r = parseRef(v, ["channel", "selector"]);
          if (!r.ok) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `is not a valid reference: ${r.reason}` });
        })
        .describe(
          "Where this sub-mandate applies: a channel reference such as slack:channel:C0EXAMPLE for one channel, trust:public or trust:trusted for every channel of that class, or dm for direct messages. Each boundary may appear once. The older channel:<id> is accepted for one more release with a warning; write slack:channel:<id>. Example: slack:channel:C0EXAMPLE",
        ),
      mode: z
        .unknown()
        .describe(
          "How the text combines with the global mandate: override (replace it, the default), extend (add to it) or reduce (restrict it). Matching ignores case and surrounding spaces. A value that is none of these is accepted with a warning and read as extend, so a typo keeps the global mandate instead of replacing it. Example: extend",
        )
        .optional(),
      text: z
        .string(typeMessage({ other: "must be non-empty text" }))
        .regex(/\S/, "must be non-empty text")
        .describe("The sub-mandate itself, in the agent's own voice of duty. An extend or reduce is carried whole, so keep it under 600 characters. Example: Also watch the deploy queue."),
    },
    typeMessage({ other: "must be a mapping with boundary, mode and text" }),
  )
  .strict();

const approverEntry = z
  .object(
    {
      user: refField("user", { required: true }).describe("The approver, as a user reference such as slack:user:U0EXAMPLE. A bare Slack user id is accepted for one more release with a warning. Required. Example: slack:user:U0EXAMPLE"),
      scope: optional(
        z
          .string(typeMessage({ other: "must be a string" }))
          .regex(/\S/, "must be non-empty text")
          .describe("What this person may approve, in plain words. Leave it out for an approver of anything (a catch-all). Example: budget changes"),
      ),
      catchall: optional(
        z
          .boolean(typeMessage({ other: "must be true or false" }))
          .describe("true if this person is asked when no other approver's scope fits. Defaults to true when scope is left out, false otherwise."),
      ),
      channel: optional(
        channelRef().describe(
          "Make this person an approver for one channel only, as a channel reference such as slack:channel:C0EXAMPLE (a bare Slack channel id is accepted for one more release with a warning). Leave it out for an approver everywhere. Example: slack:channel:C0EXAMPLE",
        ),
      ),
    },
    typeMessage({ other: "must be a mapping with user, scope and catchall" }),
  )
  .strict();

const accessSchema = z
  .object(
    {
      manager: optional(userRef().describe("The person who manages this agent and can approve for it, as a user reference. Write slack:user:U0EXAMPLE; a bare Slack user id is accepted for one more release with a warning. Example: slack:user:U0EXAMPLE")),
      backupManager: optional(userRef().describe("Who covers when the manager is away, as a user reference. Write slack:user:U0EXAMPLE; a bare Slack user id is accepted for one more release with a warning. Example: slack:user:U0EXAMPLE")),
      approvers: optional(
        z
          .array(approverEntry, typeMessage({ other: "must be a list of { user, scope, catchall }" }))
          .describe("People who may approve what the agent asks to do, each for a scope of work and optionally one channel."),
      ),
      channels: optional(
        z
          .object(
            {
              public: optional(refList("channel").describe("Channels where the agent may speak with anyone present, as channel references. Write slack:channel:C0EXAMPLE; bare Slack channel ids are accepted for one more release with a warning. Example: [slack:channel:C0EXAMPLE]")),
              trusted: optional(refList("channel").describe("Channels whose members the agent trusts with more, such as the team's own channel, as channel references. Write slack:channel:C0EXAMPLE; bare Slack channel ids are accepted for one more release with a warning. Example: [slack:channel:C0EXAMPLE]")),
            },
            typeMessage({ other: "must be a mapping" }),
          )
          .strict()
          .describe("Which channels the agent works in, by trust class."),
      ),
      dm: optional(refList("user").describe("Users the agent answers in direct messages, as user references. Write slack:user:U0EXAMPLE; bare Slack user ids are accepted for one more release with a warning. Example: [slack:user:U0EXAMPLE]")),
      blocked: optional(refList("user").describe("Users the agent ignores everywhere, as user references. Write slack:user:U0EXAMPLE; bare Slack user ids are accepted for one more release with a warning. Example: [slack:user:U0EXAMPLE]")),
      redact: optional(
        z
          .array(
            z.string(typeMessage({ other: "must be a non-empty regular expression" })).min(1, "must be a non-empty regular expression"),
            typeMessage({ other: "must be a list of regular expressions" }),
          )
          .describe("Patterns (JavaScript regular expressions, matched case-insensitively) whose matches are masked before the agent's text reaches Slack. Example: [\"project-[a-z]+\"]"),
      ),
      approvalTimeoutSeconds: optional(
        z
          .number(typeMessage({ other: "must be a non-negative whole number" }))
          .int("must be a non-negative whole number")
          .min(0, "must be a non-negative whole number")
          .describe("Seconds to wait for an approval before denying. 0 or unset uses the default. Example: 120"),
      ),
    },
    typeMessage({ other: "must be a mapping" }),
  )
  .strict();

const CHANNEL_KEY_RE = new RegExp(anchored(`${CHANNEL_REF_SRC}|${SRC.bareChannel}`));

const engageEnum = <T extends readonly [string, ...string[]]>(values: T, what: string) =>
  z.enum(values as unknown as [T[number], ...T[number][]], {
    errorMap: (_issue, ctx) =>
      ctx.data === null ? { message: "has no value: set it, or remove the key" } : { message: `must be ${what}` },
  });

const engageSchema = z
  .object(
    {
      level: engageEnum(ENGAGE_LEVELS, "mention, addressed or contribute")
        .describe("When the agent takes part without an @mention in this channel: mention (only when mentioned, or in a thread it is already in; the default), addressed (also when a message is in effect said to it), or contribute (also when it plausibly has something useful to add). Leave the key out for the deployment default (SLAUDE_ENGAGE_DEFAULT, itself mention unless set). Restricted channels always stay at mention. Example: addressed")
        .optional(),
      mode: engageEnum(ENGAGE_MODES, "shadow or on")
        .describe("shadow decides and logs but acts exactly as mention does; on acts on the decision. Leave the key out for shadow. Example: shadow")
        .optional(),
    },
    typeMessage({ other: "must be a mapping with level and mode" }),
  )
  .strict();

const channelEntry = z
  .object(
    {
      session: z
        .literal("channel", {
          errorMap: (issue, ctx) =>
            ctx.data === null
              ? { message: "has no value: set it, or remove the key" }
              : { message: 'must be "channel"' },
        })
        .describe('Set to "channel" to keep one long-lived session for this channel instead of one per thread. The only value there is; leave the key out for the default. Example: channel')
        .optional(),
      proactive: z
        .boolean(typeMessage({ other: "must be true or false", null: "has no value: set it, or remove the key" }))
        .describe("true lets the agent wake in this channel on its own and speak up; false keeps it silent here. Setting it implies a channel session. Leave the key out to change nothing.")
        .optional(),
      compactAt: optional(
        z
          .number(typeMessage({ other: "must be a non-negative whole number" }))
          .int("must be a non-negative whole number")
          .min(0, "must be a non-negative whole number")
          .describe("Estimated size, in tokens, at which this channel's long-lived session is tidied by compaction (the hard threshold is twice this value). 0 switches compaction off for this channel. Leave the key out for the deployment default (SLAUDE_CHANNEL_COMPACT_TOKENS). Only has an effect where SLAUDE_CHANNEL_COMPACT is on or shadow. Example: 80000"),
      ),
      threads: optional(
        engageEnum(THREADS_MODES, "legacy, own or off").describe("How the channel wake treats threads in this channel: legacy (today's behaviour; the default), own (the wake never works a thread topic itself and hands the thread to its own session), or off (the wake ignores threads). Leave the key out for the deployment default (SLAUDE_CHANNEL_THREADS, itself legacy unless set). Example: own")
),
      threadsQuietMinutes: optional(
        z
          .number(typeMessage({ other: "must be a whole number from 1 to 1440" }))
          .int("must be a whole number from 1 to 1440")
          .min(1, "must be a whole number from 1 to 1440")
          .max(1440, "must be a whole number from 1 to 1440")
          .describe("How many minutes a thread must have been quiet before the wake may hand it over to its own session (only used where threads is own). Leave the key out for the deployment default (SLAUDE_THREAD_HANDOVER_QUIET_MINUTES, itself 30 unless set). Example: 45"),
      ),
      engage: optional(engageSchema.describe("Whether the agent takes part in this channel without an @mention, and whether that is live or only logged. Leave the key out for the deployment default at shadow.")),
    },
    typeMessage({ other: "must be a mapping" }),
  )
  .strict();


const proactiveSchema = z
  .object(
    {
      enabled: z
        .boolean(typeMessage({ other: "must be true or false", null: "has no value: set it, or remove the key" }))
        .describe("Deprecated, no effect: there is no agent-level round any more. Proactive is per channel (channels.<ref>.proactive). Remove the key.")
        .optional(),
      read: optional(
        refList("channel").describe("Deprecated, no effect: read_channel reaches only channels the agent works in on its own. Remove the key."),
      ),
      watch: optional(
        z
          .array(z.string(typeMessage({ other: "must be a source name" })).regex(/^[^,#\r\n\u2028\u2029]+$/, "must be one source name, without commas, # or line breaks"), typeMessage({ other: "must be a list of source names", null: NO_VALUE }))
          .describe("Deprecated, no effect: there is no summarising round to read sources. Remove the key."),
      ),
      quietHours: optional(
        z
          .string(typeMessage({ other: "must be a window such as 21:00-08:00" }))
          .regex(/^\d{1,2}:\d{2}\s*[-\u2013]\s*\d{1,2}:\d{2}$/, "must be a window such as 21:00-08:00")
          .describe("Hours when the agent does not post proactively, local time, as HH:MM-HH:MM. A window that ends before it starts wraps midnight. Example: 21:00-08:00"),
      ),
      maxPerDay: optional(
        z
          .number(typeMessage({ other: "must be a whole number" }))
          .int("must be a whole number")
          .positive("must be at least 1")
          .describe("Most proactive posts to one recipient per day, unless a channel sets its own. Example: 6"),
      ),
    },
    typeMessage({ other: "must be a mapping" }),
  )
  .strict();

const BOX_REF_MSG = "must be a box name (lower case letters, digits and hyphens, at most 41 characters), the directory name under boxes/";
const ENV_REF_MSG = "must be an environment reference such as env:team-sandbox (lower case letters, digits and hyphens, at most 41 characters after env:)";
const ENV_REF_RE = new RegExp(ENV_DEF_NAME_RE.source.replace(/^\^/, "^env:"));
/** `env:<name>` and nothing else: an internal env reference whose name is also a valid definition name. */
const envRef = z
  .string(typeMessage({ other: ENV_REF_MSG }))
  .regex(ENV_REF_RE, ENV_REF_MSG)
  .superRefine((v, ctx) => {
    const r = parseRef(v, ["other"]);
    if (!r.ok || r.ref.kind !== "internal" || r.ref.type !== "env" || !ENV_DEF_NAME_RE.test(r.ref.id)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: ENV_REF_MSG });
    }
  });

/** What an agent.yaml `environment:` key may hold. Configuration is never written here: it lives in environments/<name>.yaml. */
export const ENVIRONMENT_INLINE_MSG = "environment configuration cannot be written in agent.yaml: define it in environments/<name>.yaml and refer to it as env:<name>";
const environmentSchema = z
  .object(
    {
      allow: z
        .array(envRef, typeMessage({ other: "must be a list of environment references", missing: "is required", null: "is required" }))
        .min(1, "must list at least one environment")
        .max(ENV_ALLOW_MAX, `lists more than ${ENV_ALLOW_MAX} environments`)
        .describe("Shared environments this agent may use, as env:<name> references to files under environments/. A thread runs on one only after /env use env:<name>, and only for turns of an agent that allows it. 1 to 16 entries, no repeats. Required. Example: [env:team-sandbox]"),
      default: optional(
        envRef.describe("One of the allowed environments to use by default. It is read and checked to be in allow, and is not applied yet: a thread still needs /env use. Example: env:team-sandbox"),
      ),
    },
    typeMessage({ other: "must be a mapping with allow and default" }),
  )
  .strict();

export const AgentSchema = z
  .object(
    {
      name: z
        .string(typeMessage({ other: "must be a string", missing: "is required" }))
        .describe("The agent's name. Must equal the name of the directory the file sits in (personas/<name>/agent.yaml). Required. Example: ana"),
      description: optional(
        z
          .string(typeMessage({ other: "must be a string" }))
          .max(DESCRIPTION_MAX, `is longer than ${DESCRIPTION_MAX} characters`)
          .describe(`One or two lines on what the agent is for; it becomes the agent's role. At most ${DESCRIPTION_MAX} characters. Example: Handles support questions for the platform team.`),
      ),
      aliases: optional(
        z
          .array(
            z.string(typeMessage({ other: "must be a string" })).min(ALIAS_MIN_LENGTH, `must be at least ${ALIAS_MIN_LENGTH} characters`),
            typeMessage({ other: "must be a list of names", null: "has no value: list names, or remove the key" }),
          )
          .max(ALIAS_MAX_COUNT, `has more than ${ALIAS_MAX_COUNT} aliases`)
          .superRefine((list, ctx) => {
            for (const i of aliasIssues(list)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: i.message, ...(i.index === null ? {} : { path: [i.index] }) });
          })
          .describe(`Other names the agent answers to when a channel lets it join in without an @mention. Each is one word of at least ${ALIAS_MIN_LENGTH} characters, not a common word, and different from the others without regard to case; at most ${ALIAS_MAX_COUNT}. The agent's own name always counts. Example: [ana, anabot]`),
      ),
      model: optional(text("a string").describe("Model the agent runs on, provider-qualified. Leave out for the deployment default. Example: provider/model-name")),
      // A bare id is any text without a colon (an unquoted one can read as a YAML number); the typed form is checked as a user reference.
      slackUserId: optional(
        z
          .union(
            [
              z.string().regex(new RegExp(anchored(USER_REF_SRC)), SLACK_USER_MSG).superRefine((v, ctx) => {
                const r = parseRef(v, ["user"]);
                if (!r.ok) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `is not a valid reference: ${r.reason}` });
              }),
              z.string().regex(/^[^:]*$/, SLACK_USER_MSG),
              z.number(),
            ],
            { errorMap: () => ({ message: SLACK_USER_MSG }) },
          )
          .describe("The agent's own Slack user, as a user reference. Write slack:user:U0EXAMPLE; a bare Slack user id is accepted for one more release with a warning. Example: slack:user:U0EXAMPLE"),
      ),
      userToken: optional(
        text("a string").describe("Slack user token to post as the agent's own user, as a placeholder that CI fills in, never the token itself. Example: ${PERSONA_ANA_XOXP}"),
      ),
      provider: optional(
        mapping().describe("Provider credentials and endpoint for this agent (apiKey, baseUrl, and so on). Give credentials as references such as env://PERSONA_ANA_KEY, never as values."),
      ),
      runsOn: optional(text("a string").describe("Label of the machines this agent runs on. Leave out to run anywhere. Example: finance")),
      soul: z
        .string(typeMessage({ other: "must be a non-empty text block (identity and voice)", missing: "must be a non-empty text block (identity and voice)" }))
        .regex(/\S/, "must be a non-empty text block (identity and voice)")
        .describe("Who the agent is and how it sounds: identity, voice, values. Plain prose in a block (soul: |). Required. Mandates and access go in their own keys, not here."),
      mandate: optional(
        z
          .object(
            {
              global: optional(text("a string").describe("What the agent is responsible for everywhere. Example: Answer support questions and keep the runbook current.")),
              scoped: optional(
                z
                  .array(scopedEntry, typeMessage({ other: "must be a list of sub-mandates" }))
                  .describe("Different duties for one channel, a trust class or direct messages. The most specific match applies."),
              ),
            },
            typeMessage({ other: "must be a mapping" }),
          )
          .strict()
          .describe("What the agent is asked to do, globally and per place."),
      ),
      access: optional(accessSchema.describe("Who manages the agent, who approves for it, and where and with whom it works.")),
      mcp: optional(
        mapping().describe("External tool servers, in the same shape as a .mcp.json file: mcpServers: { <name>: { type, url, headers } }. Give secrets as ${PERSONA_*} placeholders."),
      ),
      skills: slugs(SKILL_SLUG_RE, NO_VALUE)
        .describe("Skills this agent may use, by name. Leave the key out for every installed skill; write [] for none. A bare `skills:` is refused. Example: [release-notes, triage]")
        .optional(),
      guardrails: optional(
        slugs(GUARDRAIL_SLUG_RE).describe("Owner guardrails that apply to this agent, by name, in addition to the shared ones. Example: [no-outbound-email]"),
      ),
      memory: optional(
        z
          .object(
            {
              kbSources: z
                .array(z.string(typeMessage({ other: "must be a knowledge-base id" })), typeMessage({ other: "must be a list of knowledge-base ids", null: NO_VALUE }))
                .describe("Knowledge bases the agent reads. Leave the key out for the default; write [] for none. A bare `kbSources:` is refused. Example: [kb-handbook]")
                .optional(),
              background: optional(mapping().describe("Settings for background learning passes, such as budgetUsd and timezone. Example: { budgetUsd: 2, timezone: UTC }")),
            },
            typeMessage({ other: "must be a mapping" }),
          )
          .strict()
          .describe("Knowledge bases and background learning."),
      ),
      box: optional(
        z
          .string(typeMessage({ other: BOX_REF_MSG }))
          .regex(BOX_NAME_RE, BOX_REF_MSG)
          .describe("The box (boxes/<name>/box.yaml) this agent's sessions run in: a reviewed image plus a policy, one sandbox per session. A plain name. Leave the key out to run unboxed. It takes effect only where the deployment has boxes switched on. Example: ruby-dev"),
      ),
      environment: optional(environmentSchema.describe("Which shared environments (environments/<name>.yaml) this agent may run threads on. Leave the key out for none. Only references go here: the machine itself is defined in its own file.")),
      proactive: optional(proactiveSchema.describe("What is not about one channel: further channels to read, sources to watch, quiet hours and the post cap. Waking is set per channel under channels.")),
      channels: optional(
        z
          .record(
            z.string().regex(CHANNEL_KEY_RE, "must be a channel reference (slack:channel:<id>) or a bare Slack channel id"),
            optional(channelEntry),
            typeMessage({ other: "must be a mapping" }),
          )
          .describe("Per-channel behaviour, keyed by channel reference. Write slack:channel:C0EXAMPLE; a bare Slack channel id key is accepted for one more release with a warning. Example: { \"slack:channel:C0EXAMPLE\": { session: channel, proactive: true } }"),
      ),
    },
    typeMessage({ other: "must be a mapping of the agent's fields" }),
  )
  .strict()
  .describe("A slaude agent: one file per persona, at personas/<name>/agent.yaml. Unknown keys are refused at every level.");

/** A fragment name in `soulInclude`: the file `fragments/<name>.md` of an agents repository. */
export const SOUL_INCLUDE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;

/**
 * What an author writes in a repository's `personas/<name>/agent.yaml`: the runtime
 * file plus `soulInclude`, which `slaude bundle` resolves into `soul`. The editor JSON
 * Schema is generated from this; the runtime keeps parsing with `AgentSchema`, which
 * refuses the key.
 */
export const AuthoredAgentSchema = AgentSchema.extend({
  soulInclude: z
    .array(
      z.string(typeMessage({ other: "must be a fragment name" })).regex(SOUL_INCLUDE_NAME_RE, "must be a fragment name: lowercase letters, digits and hyphens"),
      typeMessage({ other: "must be a list of fragment names" }),
    )
    .optional()
    .describe("Names of shared text fragments (fragments/<name>.md in the agents repository) appended to the soul, in this order, when the bundle is built. Each name once. Example: [conduct]"),
});

export { CHANNEL_KEY_RE };
export type AgentFile = z.infer<typeof AgentSchema>;
