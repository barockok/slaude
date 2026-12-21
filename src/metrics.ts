/**
 * Prometheus-compatible metrics registry. Hand-rendered text format —
 * no external prom-client dep. Singleton accessed via `metrics`.
 *
 * Static labels (env `SLAUDE_METRICS_LABELS="agent=hermes,env=prod"`)
 * are appended to every series so operators can tag a deploy.
 */

export type LabelMap = Record<string, string>;

type Counter = {
  type: "counter";
  help: string;
  series: Map<string, number>;
};

type Gauge = {
  type: "gauge";
  help: string;
  series: Map<string, number>;
};

type Histogram = {
  type: "histogram";
  help: string;
  buckets: number[];
  /** seriesKey → { counts per bucket (cumulative at render), sum, count } */
  series: Map<string, { counts: number[]; sum: number; count: number }>;
};

type Metric = Counter | Gauge | Histogram;

/** Parse `"a=1,b=2"` → `{a:"1",b:"2"}`. Tolerant: empty parts dropped, malformed dropped. */
export function parseLabels(raw: string | undefined): LabelMap {
  if (!raw) return {};
  const out: LabelMap = {};
  for (const part of raw.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (!k || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(k)) continue;
    out[k] = v;
  }
  return out;
}

/** Render Prometheus label-set body, e.g. `{a="1",b="2"}` or `""` if empty. */
function renderLabels(labels: LabelMap): string {
  const keys = Object.keys(labels).sort();
  if (keys.length === 0) return "";
  const body = keys
    .map((k) => `${k}="${labels[k]!.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`)
    .join(",");
  return `{${body}}`;
}

/** Deterministic key for a label-set so counters/gauges can index series. */
function seriesKey(labels: LabelMap): string {
  return renderLabels(labels);
}

export class Registry {
  #metrics = new Map<string, Metric>();
  #static: LabelMap;

  constructor(staticLabels: LabelMap = {}) {
    this.#static = staticLabels;
  }

  setStaticLabels(labels: LabelMap) {
    this.#static = labels;
  }

  counter(name: string, help: string): {
    inc: (labels?: LabelMap, by?: number) => void;
  } {
    let m = this.#metrics.get(name);
    if (!m) {
      m = { type: "counter", help, series: new Map() };
      this.#metrics.set(name, m);
    }
    const counter = m as Counter;
    return {
      inc: (labels = {}, by = 1) => {
        const key = seriesKey(labels);
        counter.series.set(key, (counter.series.get(key) ?? 0) + by);
        // Stash labels alongside the key for render time.
        labelStore.set(`${name}|${key}`, labels);
      },
    };
  }

  gauge(name: string, help: string): {
    set: (value: number, labels?: LabelMap) => void;
    /** Drop one series (a label set that no longer exists). */
    remove: (labels: LabelMap) => void;
    /** The label sets currently exported. */
    labelSets: () => LabelMap[];
  } {
    let m = this.#metrics.get(name);
    if (!m) {
      m = { type: "gauge", help, series: new Map() };
      this.#metrics.set(name, m);
    }
    const gauge = m as Gauge;
    return {
      set: (value, labels = {}) => {
        const key = seriesKey(labels);
        gauge.series.set(key, value);
        labelStore.set(`${name}|${key}`, labels);
      },
      remove: (labels) => {
        const key = seriesKey(labels);
        gauge.series.delete(key);
        labelStore.delete(`${name}|${key}`);
      },
      labelSets: () => [...gauge.series.keys()].map((k) => labelStore.get(`${name}|${k}`) ?? {}),
    };
  }

  /**
   * Prometheus histogram (fixed buckets, cumulative `_bucket{le=...}` +
   * `_sum` + `_count` on render). Needed for latency SLOs the spec states as
   * percentiles (§8: claim-latency p95 < 500ms) — a gauge of the last
   * observation cannot answer `histogram_quantile()`.
   */
  histogram(name: string, help: string, buckets: number[]): {
    observe: (value: number, labels?: LabelMap) => void;
  } {
    let m = this.#metrics.get(name);
    if (!m) {
      m = { type: "histogram", help, buckets: [...buckets].sort((a, b) => a - b), series: new Map() };
      this.#metrics.set(name, m);
    }
    const hist = m as Histogram;
    return {
      observe: (value, labels = {}) => {
        const key = seriesKey(labels);
        let s = hist.series.get(key);
        if (!s) {
          s = { counts: hist.buckets.map(() => 0), sum: 0, count: 0 };
          hist.series.set(key, s);
        }
        // Non-cumulative per-bucket increments; cumulated at render time.
        const idx = hist.buckets.findIndex((b) => value <= b);
        if (idx >= 0) s.counts[idx]!++;
        s.sum += value;
        s.count++;
        labelStore.set(`${name}|${key}`, labels);
      },
    };
  }

  render(): string {
    const out: string[] = [];
    const names = Array.from(this.#metrics.keys()).sort();
    for (const name of names) {
      const m = this.#metrics.get(name)!;
      out.push(`# HELP ${name} ${m.help}`);
      out.push(`# TYPE ${name} ${m.type}`);
      const keys = Array.from(m.series.keys()).sort();
      for (const key of keys) {
        const dynLabels = labelStore.get(`${name}|${key}`) ?? {};
        const merged: LabelMap = { ...this.#static, ...dynLabels };
        if (m.type === "histogram") {
          const s = m.series.get(key)!;
          let cum = 0;
          for (let i = 0; i < m.buckets.length; i++) {
            cum += s.counts[i]!;
            out.push(`${name}_bucket${renderLabels({ ...merged, le: String(m.buckets[i]) })} ${cum}`);
          }
          out.push(`${name}_bucket${renderLabels({ ...merged, le: "+Inf" })} ${s.count}`);
          out.push(`${name}_sum${renderLabels(merged)} ${s.sum}`);
          out.push(`${name}_count${renderLabels(merged)} ${s.count}`);
        } else {
          out.push(`${name}${renderLabels(merged)} ${m.series.get(key)}`);
        }
      }
    }
    return out.join("\n") + "\n";
  }
}

// Module-scoped label store keyed by `${metricName}|${seriesKey}`. Lets render
// merge static labels w/ the original dynamic labels (we don't store labels
// in the series map itself because keys are already the rendered form).
const labelStore = new Map<string, LabelMap>();

// Import env solely for its dotenv side-effect — guarantees ~/.slaude/.env is
// loaded before we read SLAUDE_METRICS_LABELS at module init.
import { env as _env } from "./config/env";
void _env;

export const metrics = new Registry(parseLabels(process.env.SLAUDE_METRICS_LABELS));

// Pre-declared metric handles so callers don't have to remember names.
export const m = {
  buildInfo: metrics.gauge("slaude_build_info", "Build identity of this process: always 1, the labels carry version, bundle and lock (12 hex characters or none)."),
  processStartTimeSeconds: metrics.gauge("process_start_time_seconds", "Start time of this process in Unix seconds (a change between scrapes is a restart)."),
  sessionsLive: metrics.gauge("slaude_sessions_live", "Number of live SDK sessions in this process."),
  decisionRequestsTotal: metrics.counter("slaude_decision_requests_total", "Decision-adapter requests, labeled by adapter and outcome (ok|timeout|error)."),
  gateDecisionsTotal: metrics.counter("slaude_gate_decisions_total", "Decision-gate decisions, labeled by action (run|record|record_doubt|drop), source (adapter|rules) and mode (shadow|on)."),
  gateShadowDisagreeTotal: metrics.counter("slaude_gate_shadow_disagree_total", "Shadow-mode gate decisions that differ from what happened, labeled by would (run|record|record_doubt|drop) and actual (the same set)."),
  engageTotal: metrics.counter("slaude_engage_total", "Implicit-engagement phase 0 decisions (observe only, nothing acts on them), labeled by tier (0|1|2|3|existing), outcome (pass|run|classify|existing) and level (addressed|contribute)."),
  engageClassifierTotal: metrics.counter("slaude_engage_classifier_total", "Implicit-engagement phase 1 shadow classifier outcomes (nothing acts on them), labeled by result (run|pass), reason (answer|budget|breaker|timeout|error|noadapter|pass_memory|cooldown|input|answered|stale) and level (addressed|contribute). No channel label."),
  engageActTotal: metrics.counter("slaude_engage_act_total", "Implicit-engagement phase 2 run decisions in a channel whose engage mode is on, labeled by tier (1|2|3), outcome (acted|lost_claim|cap|forced_shadow|classifier_pass|error) and level (addressed|contribute). No channel label."),
  engageTruncatedTotal: metrics.counter("slaude_engage_truncated_total", "Messages whose text was cut to the engagement ladder's length bound."),
  turnsTotal: metrics.counter("slaude_turns_total", "Completed turns, labeled by result."),
  toolCallsTotal: metrics.counter("slaude_tool_calls_total", "Tool invocations, labeled by tool name."),
  tokensTotal: metrics.counter("slaude_tokens_total", "Tokens consumed, labeled by kind, channel_id, and model."),
  contextWindowPct: metrics.gauge("slaude_context_window_pct", "Most recent context-window usage fraction (0..1)."),
  stopGuardBlockedTotal: metrics.counter("slaude_stop_guard_blocked_total", "Times the Stop hook blocked an agent from stopping."),
  stopGuardFailedTotal: metrics.counter("slaude_stop_guard_failed_total", "Times the Stop hook blocked but the agent still stopped without satisfying the guard."),
  errorsTotal: metrics.counter("slaude_errors_total", "Errors raised during a turn, labeled by kind."),
  slackDropsTotal: metrics.counter("slaude_slack_drops_total", "Inbound Slack events dropped before processing, labeled by reason."),
  slackAppTokenRefreshTotal: metrics.counter("slaude_slack_app_token_refresh_total", "Refreshes of a rotating Slack app-level token (SLACK_APP_REFRESH_TOKEN), labeled by result (ok|error). Absent with a static token."),
  slackAppTokenExpirySeconds: metrics.gauge("slaude_slack_app_token_expiry_seconds", "Unix time at which the current rotating Slack app-level token expires. Absent with a static token; alert when it is close to now and not moving."),
  kbRefreshTotal: metrics.counter("slaude_kb_refresh_total", "Knowledge base refreshes, labeled by kb and outcome (imported|unchanged|cloned|failed)."),
  ephemeralReplyFailuresTotal: metrics.counter("slaude_ephemeral_reply_failures_total", "Private (ephemeral) refusals at a channel session root that could not be posted; the sender got the error reaction instead, nothing went public."),
  privateNoticeSentTotal: metrics.counter("slaude_private_notice_sent_total", "Private gateway notices delivered, labeled by class (info|failure|sensitive) and path (ephemeral|dm). A delivered ephemeral can still go unseen."),
  privateNoticeDroppedTotal: metrics.counter("slaude_private_notice_dropped_total", "Private gateway notices that could not be delivered by ephemeral or DM and were dropped (never posted publicly), labeled by class."),
  channelSessionRecordFailuresTotal: metrics.counter("slaude_channel_session_record_failures_total", "Channel-session messages that failed to be recorded into the session (no model run was due)."),
  disengagedSuppressedTotal: metrics.counter("slaude_disengaged_suppressed_total", "Messages recorded into a disengaged thread's session transcript but suppressed by the UserPromptSubmit hook (no model run)."),
  userTurnsTotal: metrics.counter("slaude_user_turns_total", "Inbound user turns, labeled by user_id + user_name (opt-in via SLAUDE_METRICS_PER_USER=1)."),
  httpRequestsTotal: metrics.counter("slaude_http_requests_total", "Slack ingress HTTP responses (/slack/*), labeled by route and status."),
  v1JobEventsTotal: metrics.counter("slaude_v1_job_events_total", "Node job telemetry received on /v1/jobs/:id (ack|fail), labeled by event."),
  nodeCredentialExpirySeconds: metrics.gauge(
    "slaude_node_credential_expiry_seconds",
    "Seconds until a signed node credential the gateway has seen expires, labeled by credential id (bounded to 64 ids).",
  ),
  nodeLegacyAuthTotal: metrics.counter(
    "slaude_node_legacy_auth_total",
    "/v1 requests authenticated with the legacy shared token while SLAUDE_NODE_KEY is set.",
  ),
  gateDeniedTotal: metrics.counter(
    "slaude_gate_denied_total",
    "/v1 requests the label gate refused with 403 (the job's label is not among the node's labels), labeled by route-table route name.",
  ),
  memoryGatewayFailuresTotal: metrics.counter("slaude_memory_gateway_failures_total", "Node memory calls to the gateway that failed, labeled by kind (<op>:<status>|timeout|network|unsupported). The turn runs without memory."),
  uploadTotal: metrics.counter("slaude_upload_total", "Direct uploads (upload_begin and upload_complete on the /v1 tool plane), labeled by result (begun|completed|too_large|rate_limited|begin_failed|bad_handle|refused|complete_failed|suppressed). Sizes are declared sizes: the gateway never sees the bytes."),
  v1ToolCallsTotal: metrics.counter("slaude_v1_tool_calls_total", "REST tool-plane invocations on /v1/tools/<server>/<tool>, labeled by server, tool (a memory tool under its memory_* name) and alias (true when called by its deprecated kb_* name)."),
  // Node runtime (spec §6).
  nodeSessionsLive: metrics.gauge("slaude_node_sessions_live", "Warm SDK Query sessions held by this node."),
  nodeAuthPaused: metrics.gauge(
    "slaude_node_auth_paused",
    "1 while this node has paused its claim loops because the gateway refused its credential (401), else 0. /healthz stays 200 meanwhile; alert on this.",
  ),
  nodeGatewaySecretsPresent: metrics.gauge(
    "slaude_node_gateway_secrets_present",
    "Gateway-only variables found in this node's environment at boot (0 = the Secret split is done).",
  ),
  nodeTurnsTotal: metrics.counter("slaude_node_turns_total", "Turn jobs processed by this node, labeled by result (done|error|skipped|requeued|moved|deduped|handed_back)."),
  // Boxes on a node (box spec, "Capacity, admission and autoscaling"). All 0 on a node that offers no sandbox.
  nodeBoxesRunning: metrics.gauge("slaude_node_boxes_running", "Sandboxes running on this node (warm sessions that hold one, a turn running or not)."),
  nodeBoxesCapacity: metrics.gauge("slaude_node_boxes_capacity", "The most sandboxes this node runs at once (SLAUDE_NODE_MAX_BOXES). Occupancy is running divided by capacity."),
  nodeBoxesFull: metrics.gauge(
    "slaude_node_boxes_full",
    "1 while this node has paused its label queues because it has no room for another sandbox, else 0. /readyz stays 200 meanwhile; every node of a label at 1 means the label needs more nodes.",
  ),
  nodeBoxesParked: metrics.gauge("slaude_node_boxes_parked", "Sessions whose files are parked on this node's disk: flushed, no sandbox, no memory, no capacity slot."),
  boxMemoryReservedBytes: metrics.gauge("slaude_box_memory_reserved_bytes", "Memory the running sandboxes on this node have set aside: each box's reserve plus the sandbox overhead."),
  boxAdmissionTotal: metrics.counter("slaude_box_admission_total", "Sandbox starts decided by this node's admission, labeled by result (admit|make-room|full)."),
  boxPressureEvictionsTotal: metrics.counter("slaude_box_pressure_evictions_total", "Idle sessions parked early because the supervisor's memory passed 90 percent of its limit."),
  // No session, persona or host label on any box metric (box spec, "Observability").
  boxStartSeconds: metrics.histogram(
    "slaude_box_start_seconds",
    "Time one phase of a sandbox start took on this node, labeled by tier, phase (pull: making the image present; hydrate: the session's files from the store; start: the sandbox itself) and result (ok|error).",
    [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20, 40, 80, 160],
  ),
  boxResumeSeconds: metrics.histogram(
    "slaude_box_resume_seconds",
    "Time from a claimed turn to its sandbox being ready, labeled by kind (warm: the sandbox was running; parked: the files were on this node; cold: they came from the store). The first-turn budget is the cold p95.",
    [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20, 40, 80, 160],
  ),
  boxPackSeconds: metrics.histogram(
    "slaude_box_pack_seconds",
    "Time one flush or hydrate of a packed unit took, labeled by unit (hm: home; wx: workspace extras) and op (flush|hydrate). A flush that found nothing changed is counted too.",
    [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20, 40, 80],
  ),
  boxPackBytesTotal: metrics.counter("slaude_box_pack_bytes_total", "Bytes of packed units stored (op=flush) or downloaded (op=hydrate), labeled by unit (hm|wx) and op."),
  boxHomeBytes: metrics.histogram(
    "slaude_box_home_bytes",
    "Size of a session's home at each flush, before compression.",
    [1048576, 10485760, 52428800, 104857600, 262144000, 524288000, 1073741824, 2147483648, 5368709120],
  ),
  boxEgressTotal: metrics.counter("slaude_box_egress_total", "Connections boxes asked this node's egress proxies for, labeled by decision (allowed|refused)."),
  boxImagePullSeconds: metrics.histogram(
    "slaude_box_image_pull_seconds",
    "Time one fetch and unpack of a box image took on this node, labeled by result (ok|error).",
    [1, 2.5, 5, 10, 20, 40, 80, 160, 320],
  ),
  boxImagesCached: metrics.gauge("slaude_box_images_cached", "Box images unpacked on this node's disk."),
  boxQuotaExceededTotal: metrics.counter(
    "slaude_box_quota_exceeded_total",
    "Flushes that found a packed unit over its limit, labeled by kind (home|extras) and state (over: stored, the agent is told; refused: over twice the limit, not stored).",
  ),
  nodeTurnDuration: metrics.histogram(
    "slaude_node_turn_duration_seconds",
    "Wall-clock duration of turn jobs run on this node (lock wait included).",
    [1, 2.5, 5, 10, 30, 60, 120, 300, 600, 900],
  ),
  nodeClaimLatency: metrics.histogram(
    "slaude_node_queue_claim_latency_seconds",
    "enqueue→claim latency of turn jobs claimed by this node (spec §8 SLO: p95 < 0.5s).",
    [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  ),
  // Gateway ingress (spec §6): accepted Slack events dispatched to handlers
  // (post-signature, post-registry lookup), labeled by event type.
  gatewayEventsTotal: metrics.counter("slaude_gateway_events_total", "Slack events accepted and dispatched by this gateway replica, labeled by event type."),
  // Gateway queue-side (spec §6), set by the reaper leader loop.
  queueDepth: metrics.gauge("slaude_queue_depth", "Turn jobs waiting, delayed or prioritized (not yet claimed), labeled by queue and node label."),
  // Leader liveness: unix seconds of the last completed reaper pass. Lets
  // alerting distinguish "leader gone" from an ex-leader replica that keeps
  // rendering its stale last gauge values on every scrape.
  reaperLastRun: metrics.gauge("slaude_reaper_last_run_timestamp_seconds", "Unix time of the last completed reaper pass on this replica (leader only)."),
  labelUnserved: metrics.gauge(
    "slaude_label_unserved",
    "1 when a node label in use has had waiting turn jobs and no live node for longer than SLAUDE_LABEL_UNSERVED_SECS, else 0; labeled by label (leader only).",
  ),
  nodesAlive: metrics.gauge("slaude_nodes_alive", "Node heartbeat keys currently live."),
  sessionsWarm: metrics.gauge("slaude_sessions_warm", "Sessions registered warm on some node."),
  // Persona provider credentials by reference (WS-A §7). Labels never carry a
  // path, field or value.
  providerCredResolveTotal: metrics.counter("slaude_provider_cred_resolve_total", "Provider credential reference resolutions on this gateway, labeled by scheme (vault|env) and outcome (ok|cached|stale|denied|error)."),
  providerCredStaleServedTotal: metrics.counter("slaude_provider_cred_stale_served_total", "Times a cached provider credential was served past its TTL because Vault could not answer."),
  // Background learning (phase D). Cost is computed from tokens and the price
  // table, never the SDK's figure. Labels never carry scope or content.
  backgroundCostUsdTotal: metrics.counter("slaude_background_cost_usd_total", "USD spent by background learning passes, labeled by agent and pass."),
  wakeGateTotal: metrics.counter("slaude_wake_gate_total", "Heartbeat wake gate decisions per slot, labeled by agent and result (first|next-check|checklist-changed|max-sleep|no-checklist|idle|busy|no-budget)."),
  wakeCostUsd: metrics.histogram("slaude_wake_cost_usd", "USD one heartbeat wake cost, labeled by agent.", [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10]),
  wakeTurns: metrics.histogram("slaude_wake_turns", "Model turns one heartbeat wake took, labeled by agent.", [1, 2, 5, 10, 20, 40, 80, 160]),
  wakeDurationSeconds: metrics.histogram("slaude_wake_duration_seconds", "How long one heartbeat wake ran, labeled by agent.", [10, 30, 60, 120, 300, 600, 900, 1800]),
  wakeCapHitTotal: metrics.counter("slaude_wake_cap_hit_total", "Heartbeat wakes a cap stopped, labeled by agent and cap (usd|turns|minutes)."),
  threadHandoverTotal: metrics.counter("slaude_thread_handover_total", "Wake thread hand-overs, labeled by agent and result (queued, fired, passed, failed, or refused:<rule>)."),
  wakePostsTotal: metrics.counter("slaude_wake_posts_total", "Heartbeat wake posts, labeled by agent and result (posted, or the refusal)."),
  channelCompactTotal: metrics.counter("slaude_channel_compact_total", "Channel session compaction decisions, labeled by agent and result (shadow-soft|shadow-hard while SLAUDE_CHANNEL_COMPACT=shadow; started-soft|started-hard|skipped-budget|skipped-busy with on; ok|error|stopped-budget when a run ends; else the reason nothing was done: under|gap|busy|open-run|paused|off). No channel label."),
  channelSessionInputTokens: metrics.counter("slaude_channel_session_input_tokens_total", "Input tokens of a channel session's model calls, labeled by agent, call (wake|turn|compact) and kind (fresh|cache_read|cache_write). A wake and a compaction count the run's whole usage; a turn counts the turn's summed usage (the last call's prompt when the node did not send the sum). cache_read over the three kinds is the cache-read share."),
  channelCompactCostUsd: metrics.histogram("slaude_channel_compact_cost_usd", "USD one channel session compaction cost, labeled by agent.", [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2]),
  channelCompactTokens: metrics.histogram("slaude_channel_compact_tokens", "Context size of a channel session around a compaction, labeled by agent and when (before|after).", [2_000, 5_000, 10_000, 20_000, 40_000, 60_000, 90_000, 120_000, 200_000, 400_000]),
  channelSessionEstimateTokens: metrics.histogram("slaude_channel_session_estimate_tokens", "Estimated context size of a channel session at each compaction check, labeled by agent.", [5_000, 10_000, 20_000, 40_000, 60_000, 90_000, 120_000, 200_000, 400_000]),
  userMergesTotal: metrics.counter("slaude_user_merges_total", "User record merges by kind (proof|console) and result (merged|noop|refused)."),
  userMergeUndoTotal: metrics.counter("slaude_user_merge_undo_total", "Merge undo attempts by result (undone|refused|preview)."),
  mergeNoticeTotal: metrics.counter("slaude_merge_notice_total", "Merge notices by result (sent|failed|skipped)."),
  actorResolveTotal: metrics.counter("slaude_actor_resolve_total", "Acting-user lookups for access decisions, labeled by result (found|unseen|cached|error)."),
  actorResolveFailuresTotal: metrics.counter("slaude_actor_resolve_failures_total", "Acting-user lookups that failed on a database error."),
  accessShadowTotal: metrics.counter("slaude_access_shadow_total", "Shadow comparisons of the legacy and internal-id access answers, labeled by site and outcome (match|mismatch|new_error|no_team|dropped; legacy_disagrees under internal, where legacy is the reverse shadow)."),
  accessDecisionTotal: metrics.counter("slaude_access_decision_total", "Access decisions made through the seam, labeled by source of the returned answer (legacy|internal|fallback_legacy), site and result. fallback_legacy: the internal path could not answer; ordinary questions got the legacy result, privileged ones a refusal."),
  personSlicesShadowTotal: metrics.counter("slaude_person_slices_shadow_total", "Shadow comparisons of the legacy own memory slice and the verified-only person-slice union (SLAUDE_PERSON_SLICES=shadow), labeled by site and outcome (match|would_widen|would_narrow|no_user|error|dropped). The legacy scope is always the one returned."),
  personSlicesFailuresTotal: metrics.counter("slaude_person_slices_failures_total", "Person-slice resolver failures (a database error or the 250 ms bound); the caller kept the legacy own slice."),
  personSlicesMs: metrics.histogram("slaude_person_slices_ms", "Person-slice resolver time in milliseconds (gate: p95 under 10).", [1, 2, 5, 10, 25, 50, 100, 250]),
  grantsReadFailuresTotal: metrics.counter("slaude_grants_read_failures_total", "Stored agent grant reads that failed; access fell back to the soul-derived grants alone."),
  auditWriteFailuresTotal: metrics.counter("slaude_audit_write_failures_total", "Audit events that could not be written (database row or stdout line). The decision they record still stands."),
  memoryPlaceTotal: metrics.counter("slaude_memory_place_total", "Memory writes measured in shadow, labeled by surface (memory_save|turn_sync|checklist|commitment) and decision (would-write-place|would-write-none|same-as-today). Nothing is redirected."),
  memoryPlaceUnknownTotal: metrics.counter("slaude_memory_place_unknown_total", "Measured writes that would have had no place, labeled by reason (no-boundary|no-team|lookup-failed|unknown-surface|node-no-db)."),
  memoryPlaceFallbackTotal: metrics.counter("slaude_memory_place_fallback_write_total", "Writes made persona-wide while memory places were on because the turn's place could not be worked out (or bound), labeled by surface (memory_save|checklist|commitment) and reason (no-boundary|no-team|lookup-failed|unknown-surface|node-no-db|unbound). The pages carry `place: unknown`."),
  boundaryResolveTotal: metrics.counter("slaude_boundary_resolve_total", "Boundary resolver lookups for session and thread rows, labeled by outcome (hit|miss|found|absent|timeout|error|no_team)."),
  boundaryFillTotal: metrics.counter("slaude_boundary_fill_total", "Rows the boundary fill examined, labeled by table and outcome (filled|existing|ineligible|ambiguous|no_workspace|no_boundary|handed_to_first_sight|error)."),
  boundaryCheckTotal: metrics.counter("slaude_boundary_check_total", "In-row boundary parity checks, labeled by site and outcome (match|both_none|null_row|unresolved|mismatch|locator_mismatch|unverified)."),
  pgGateWaiting: metrics.gauge("slaude_pg_gate_waiting", "Statements, transactions and advisory-lock reservations waiting in this process for a Postgres pool permit (sustained non-zero means the pool is saturated or wedged)."),
  pgGateSlowTotal: metrics.counter("slaude_pg_gate_slow_total", "Times a statement waited more than the slow threshold for a Postgres pool permit, and acquire timeouts (label outcome: slow|timeout)."),
  learningChangesTotal: metrics.counter("slaude_learning_changes_total", "What finished learning runs changed, labeled by agent, pass and kind (skill_new|skill_updated|skill_retired|page_saved|lesson_added|lesson_changed|none). A run that changed nothing counts once as none."),
  nightlyReviewCutShortTotal: metrics.counter("slaude_nightly_review_cut_short_total", "Nightly review runs that saw less than the full day (turns left out of an over-long transcript, or a thread cut at the brain's timeline limit), labeled by agent."),
  backgroundRunsTotal: metrics.counter("slaude_background_runs_total", "Background learning pass runs, labeled by agent, pass and outcome (ok|skipped-budget|stopped-budget|error)."),
  storageFlushTotal: metrics.counter("slaude_storage_flush_total", "Session filesystem flushes to the remote store, labeled by result (ok|error|fenced)."),
  storageFlushDuration: metrics.histogram("slaude_storage_flush_duration_seconds", "Time to commit one session manifest.", [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60]),
  storageFlushBytesTotal: metrics.counter("slaude_storage_flush_bytes_total", "Blob bytes uploaded by flushes."),
  storageFlushPending: metrics.gauge("slaude_storage_flush_pending", "Sessions marked needs-flush on this node (a flush failed and is being retried)."),
  storageFlushPendingAge: metrics.gauge("slaude_storage_flush_pending_age_seconds", "Age of the oldest needs-flush session on this node."),
  storageUnflushedLossTotal: metrics.counter("slaude_storage_unflushed_loss_total", "Claims that ran from an older manifest because the node holding unflushed edits was gone. Each one is lost workspace edits."),
  storageHydrateTotal: metrics.counter("slaude_storage_hydrate_total", "Session hydrations, labeled by result (ok|error) and mode (warm|cold)."),
  storageHydrateDuration: metrics.histogram("slaude_storage_hydrate_duration_seconds", "Time to hydrate a session's files onto local disk.", [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60]),
  storageHydrateBytesTotal: metrics.counter("slaude_storage_hydrate_bytes_total", "Bytes downloaded by hydrations."),
  storageRequestErrorsTotal: metrics.counter("slaude_storage_request_errors_total", "Object store request failures, labeled by op (get|put|head|list|delete)."),
  storageSelfcheckOk: metrics.gauge("slaude_storage_selfcheck_ok", "1 when the last startup self-check of the object store passed, 0 when it failed."),
  skillsInvalidationLag: metrics.histogram("slaude_skills_invalidation_lag_seconds", "Time from a write_skill commit to this node's refreshed skill cache.", [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30]),
};

// Set once at load, so every role that serves this registry reports it.
m.processStartTimeSeconds.set(Math.floor(Date.now() / 1000 - process.uptime()));
