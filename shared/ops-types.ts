/**
 * Shared types and pure date/formatting helpers for the CamelRun v2 `/ops`
 * admin dashboard (`console/web/pages/ops/*` and `v2/worker/src/ops-api.ts`).
 *
 * Kept free of any Postgres or Node-only dependencies so both the browser
 * bundle and Cloudflare Workers can import it directly.
 */

export const DAY_MS = 86_400_000;
export const USD_MICROS = 1_000_000;
export const ADMIN_WINDOW_DAYS = [7, 30, 90] as const;
export const ADMIN_MAX_WINDOW_DAYS = 365;
export const ADMIN_COHORT_WEEKS = 12;
export const ADMIN_FREE_CREDIT_ROWS = 200;
export const ADMIN_PROMPT_CHARS = 1500;
export const ADMIN_ACCOUNT_AGENTS = 50;
export const ADMIN_TREND_DAYS = 14;
export const ADMIN_TREND_MAX_DAYS = 90;
export const ADMIN_TIME_ZONE = "America/Chicago";

export type AdminAccountKind = "self_serve" | "operator_made" | "operator";

export interface AdminAccountName {
  tenant: string;
  name: string;
  kind: AdminAccountKind;
  sign_in: "github" | "google" | "email" | null;
  signed_up_at: string | null;
}

export interface AdminWindow {
  days: number;
  start_date: string;
  end_date: string;
  previous_start_date: string;
  incomplete_date: string;
  time_zone: "UTC";
}

export type AdminUsageKind = "models" | "compaction" | "voice" | "images" | "web" | "tool_search" | "compute";

export interface AdminCompare {
  current: number;
  previous: number;
}

export type AdminSourceKind = "plugin" | "ref" | "referrer" | "direct" | "not_captured";

export interface AdminSource {
  source: string;
  kind: AdminSourceKind;
  signups: number;
  made_agent: number;
  activated: number;
  active_two_days: number;
  paying: number;
  median_days_to_first_run: number | null;
}

/**
 * Where a cross-tenant report's figures come from. `d1`: the ops rollup (v2/docs/OPS_ROLLUP.md), as of `as_of`, the
 * newest complete 15-minute slot; `live`: read from every account now (OPS_REPORT_SOURCE=live).
 */
export interface AdminSnapshotInfo {
  source: "d1" | "live";
  /** ISO time the figures are as of. */
  as_of: string;
  /** The rollup slot (`20261202T1745`); null when live. */
  slot: string | null;
  age_seconds: number;
  /** Accounts in the figures. */
  tenants: number;
  /** Of those, accounts whose newest snapshot is from an earlier slot (their read failed in this one). */
  stale_tenants: number;
  /** Accounts the slot (or the live read) could not read. */
  failed_tenants: number;
}

export interface AdminAcquisition {
  snapshot?: AdminSnapshotInfo;
  schema_version: 1;
  range: AdminWindow;
  generated_at: string;
  sources: AdminSource[];
  total: AdminSource;
  daily: { date: string; counts: number[] }[];
  recorded_since: string | null;
}

export interface AdminGrowthDay {
  date: string;
  signups: number;
  github: number;
  google: number;
  email: number;
  active_new: number;
  active_returning: number;
  accounts: number;
}

export interface AdminCohort {
  week: string;
  size: number;
  active: number[];
}

export interface AdminFunnel {
  signed_up: number;
  made_agent: number;
  ran_model: number;
  came_back: number;
}

export interface AdminGrowth {
  snapshot?: AdminSnapshotInfo;
  schema_version: 1;
  range: AdminWindow;
  generated_at: string;
  accounts: number;
  tiles: {
    signups: AdminCompare;
    activated: AdminCompare;
    weekly_active: AdminCompare;
    weekly_returning: AdminCompare;
  };
  daily: AdminGrowthDay[];
  sign_in: { github: number; google: number; email: number };
  funnel: AdminFunnel;
  previous_funnel: AdminFunnel;
  median_days_to_first_run: number | null;
  cohorts: AdminCohort[];
}

export type AdminSpendDay = { date: string } & Record<AdminUsageKind, number>;

export type AdminPayer = "paying" | "free" | "operator" | "unbilled" | "staff";

export interface AdminSpendAccount extends AdminAccountName {
  payer: AdminPayer;
  cost: number;
  responses: number;
}

export interface AdminCheck {
  key: string;
  label: string;
  status: "ok" | "warn" | "bad" | "info";
  value: string;
  detail: string;
}

export interface AdminNode {
  node: string;
  draining: boolean;
  actors: number;
  expires_in_s: number;
}

export interface AdminHealth {
  snapshot?: AdminSnapshotInfo;
  schema_version: 1;
  range: AdminWindow;
  generated_at: string;
  spend: {
    window: AdminCompare;
    month_to_date: number;
    month_projection: number;
    last_month: number;
    daily: AdminSpendDay[];
    by_payer: Record<AdminPayer, number>;
    by_provider: { provider: string; cost: number; responses: number }[];
    top_accounts: AdminSpendAccount[];
    own_key_responses: number;
    platform_responses: number;
  };
  checks: AdminCheck[];
  nodes: AdminNode[];
  /** Production speed from Analytics Engine (v2/worker/src/speed.ts); `available: false` says why it is missing. */
  speed?: AdminSpeed;
}

/** p50/p90/p99 in ms over `runs` (Analytics-Engine-weighted); null percentiles when there were none. */
export interface AdminSpeedStat {
  runs: number;
  p50_ms: number | null;
  p90_ms: number | null;
  p99_ms: number | null;
}

export interface AdminSpeedGroup extends AdminSpeedStat {
  /** image, snapshot, warm, unknown, or none (the run ran no command). */
  boot_source: string;
  /** The instance type that ran most of the run's VM time; "" without a VM. */
  sandbox_size: string;
}

export interface AdminSpeedMetric {
  all: AdminSpeedStat;
  by_boot_source_and_size: AdminSpeedGroup[];
}

export type AdminSpeedWindowKey = "1h" | "24h" | "7d";

export interface AdminSpeedWindow {
  /** VM boot wait of runs that ran a command (warm: the VM was already up). */
  boot: AdminSpeedMetric;
  /** Run start to the first tool call it started. */
  first_tool: AdminSpeedMetric;
  /** Run start to the first model output (text, thinking or a tool call). */
  first_token: AdminSpeedMetric;
  /** The canary's fresh agent: create to its first command finishing its boot and starting (completed checks only). */
  canary_create_to_first_command: AdminSpeedStat & { failed: number };
}

export type AdminSpeed =
  | {
    available: true;
    dataset: string;
    /** Run events carry these columns from 2026-12-04 (`blob15 != ''`); older runs are not counted. */
    since: string;
    windows: Record<AdminSpeedWindowKey, AdminSpeedWindow>;
    alert: { first_tool_p90_threshold_ms: number; min_runs: number };
  }
  | { available: false; reason: string };

export type McpClientKind = "chatgpt" | "codex" | "claude" | "other";

export const MCP_CLIENT_KINDS: readonly McpClientKind[] = ["chatgpt", "codex", "claude", "other"];
export const MCP_CLIENT_LABELS: Record<McpClientKind, string> = {
  chatgpt: "ChatGPT plugin",
  codex: "Codex plugin",
  claude: "Claude plugin",
  other: "Other MCP client",
};

export interface AdminMcp {
  snapshot?: AdminSnapshotInfo;
  schema_version: 1;
  range: AdminWindow;
  generated_at: string;
  daily: { date: string; kind: McpClientKind; signups: number; token_active_accounts: number }[];
  weekly: { week: string; kind: McpClientKind; token_active_accounts: number }[];
  funnel: { kind: McpClientKind; label: string; authorized: number; made_agent: number; ran_turn: number; came_back: number }[];
  limitations: string[];
}

export interface AdminRevenueDay {
  date: string;
  purchases: number;
  amount: number;
  refunds: number;
}

export interface AdminRevenueMonth {
  month: string;
  amount: number;
  refunds: number;
  buyers: number;
}

export type AdminFreeCreditBucket = "untouched" | "tried" | "using" | "nearly_out" | "used_up";

export interface AdminFreeCreditAccount extends AdminAccountName {
  via: "github" | "card" | "operator" | "other";
  given: number;
  used: number;
  left: number;
  bucket: AdminFreeCreditBucket;
  purchased: number;
  responses: number;
  active_days: number;
  last_active: string | null;
}

export interface AdminRevenue {
  snapshot?: AdminSnapshotInfo;
  schema_version: 1;
  range: AdminWindow;
  generated_at: string;
  tiles: {
    revenue: AdminCompare;
    refunds: AdminCompare;
    buyers: AdminCompare;
    first_purchases: AdminCompare;
    paying_accounts: number;
    auto_topup: number;
    outstanding_purchased: number;
    outstanding_free: number;
  };
  daily: AdminRevenueDay[];
  monthly: AdminRevenueMonth[];
  spend: {
    paying_charged: number;
    paying_provider_cost: number;
    free_charged: number;
    free_provider_cost: number;
  };
  free_credit: {
    accounts: number;
    given: number;
    used: number;
    buckets: Record<AdminFreeCreditBucket, number>;
    used_any: number;
    bought: number;
    without: number;
    decisions: { eligible: number; ineligible: number; disabled: number; legacy: number; card_unlocked: number };
    provider_cost: number;
    rows: AdminFreeCreditAccount[];
  };
}

export interface AdminUsageDay {
  date: string;
  self_serve: number;
  operator: number;
  other: number;
}

export interface AdminModelRow {
  model: string;
  responses: number;
  accounts: number;
  cost: number;
  self_serve_responses: number;
  self_serve_accounts: number;
}

export interface AdminConfiguredModel {
  model: string;
  agents: number;
  accounts: number;
  self_serve_agents: number;
  self_serve_accounts: number;
}

export interface AdminFeature {
  key: string;
  label: string;
  agents: number;
  self_serve_agents: number;
}

export interface AdminIntegration {
  key: string;
  label: string;
  accounts: number;
  self_serve_accounts: number;
}

export interface AdminUsageAccount extends AdminAccountName {
  staff: boolean;
  deleted: boolean;
  agents: number;
  responses: number;
  cost: number;
  platform_cost: number;
  active_days: number;
  last_active: string | null;
  models: string[];
  balance: number | null;
  purchased: number;
}

export interface AdminTopAgent {
  agent: string;
  name: string;
  model: string;
  kind: "agent" | "run" | "child";
  deleted: boolean;
  account: AdminAccountName & { staff: boolean };
  responses: number;
  end_users: number;
  active_days: number;
  last_at: string;
}

export interface AdminUsage {
  snapshot?: AdminSnapshotInfo;
  schema_version: 1;
  range: AdminWindow;
  generated_at: string;
  tiles: {
    active_accounts: AdminCompare;
    all_active_accounts?: AdminCompare;
    responses: AdminCompare;
    self_serve_responses: AdminCompare;
    agents_ran: AdminCompare;
    self_serve_agents_ran: AdminCompare;
    end_users: AdminCompare;
    self_serve_end_users: AdminCompare;
    live_agents: number;
    self_serve_live_agents: number;
  };
  daily: AdminUsageDay[];
  attempts_since: string | null;
  models: AdminModelRow[];
  configured_models: AdminConfiguredModel[];
  features: AdminFeature[];
  integrations: AdminIntegration[];
  mcp_clients: { client: string; accounts: number }[];
  accounts: AdminUsageAccount[];
  agents: AdminTopAgent[];
}

export interface AdminAccountAgent {
  agent: string;
  name: string;
  type: string;
  model: string;
  definition: string | null;
  builtins: string[];
  mcp_servers: string[];
  openapi: number;
  app_tools: number;
  code_mode: boolean;
  schedules: number;
  channel: string | null;
  responses: number;
  end_users: number;
  last_at: string | null;
  system_prompt: string;
  system_prompt_length: number;
}

export interface AdminAbuseStatus {
  verified: boolean | null;
  provider: "password" | "github" | "google" | null;
  eligible: boolean;
  exemption: string | null;
  anomalyEligible?: boolean;
  suspended: boolean;
  /** "manual" is an operator suspension and is always enforced. */
  suspensionKind?: "manual" | "automatic" | null;
  suspensionEnforced?: boolean;
  reason: string | null;
    suspendedAt: number | null;
    autoSuspendMode?: "log" | "enforce";
  usage: { day: string; runs: number; vmMinutes: number; r2Bytes: number };
  quotas: { runsPerDay: number; vmMinutesPerDay: number; r2Bytes: number };
  overrides: { runsPerDay?: number; vmMinutesPerDay?: number; r2Bytes?: number } | null;
  recoveryRequiredVms?: Array<{ vmId: string; lineage: string; reason: string }>;
  alerts: Array<{ id: string; at: number; kind: string; reason: string; operator?: string }>;
}

export interface AdminVmRecovery {
  vmId: string;
  lineage: string;
  resumed: boolean;
  error?: { code: string; message: string };
}

export interface AdminSignupInvite {
  id: string;
  expiresAt: number;
  remainingUses: number;
  note: string | null;
  revoked: boolean;
}

/** `TenantDO.getFundingHeadroom` (worker/src/funding-guard.ts). USD, not micros. */
export interface AdminFundingHeadroom {
  tenantId: string;
  billingMode: "prepaid" | "internal";
  effectiveBilling: "prepaid" | "internal";
  operator: boolean;
  balanceUsd: number;
  /** Starter credit left, and the one platform-billed model it pays for (absent from older servers). */
  starterCreditUsd?: number;
  starterCreditModel?: string | null;
  /** What pays for work in plain words, e.g. "starter credit $1.00 (default model azure/gpt-6-luna only); balance $0.00". */
  funding?: string;
  balanceDays: number | null;
  monthlyCapUsd: number;
  capEnforced: boolean;
  monthSpendUsd: number;
  todaySpendUsd: number;
  trailingDailyUsd: number;
  capHeadroomUsd: number | null;
  capHeadroomDays: number | null;
  capUsedFraction: number | null;
  status: "ok" | "warn" | "blocked";
  reasons: string[];
}

/** One operator change to a tenant's billing, cap, limits or credit. Values as stored, as text. */
export interface AdminAuditEntry {
  at: string;
  actor: string;
  action: string;
  field: string;
  old_value: string | null;
  new_value: string | null;
  reason: string | null;
}

/** `PATCH /v2/admin/ops/account`'s effect of a cap or billing change, on a 409 confirmation_required or a dry run. */
export interface AdminCapChangeEffect {
  requiresConfirmation: boolean;
  blocksNow: boolean;
  blocksInDays: number | null;
  after: { monthlyCapUsd: number; capEnforced: boolean; billing: "prepaid" | "internal" };
  monthSpendUsd: number;
  trailingDailyUsd: number;
  message: string;
}

/** `PATCH /v2/admin/ops/account`'s effect of a browser session cap change (`browserEffect`). */
export interface AdminBrowserLimitEffect {
  requiresConfirmation: boolean;
  open: number;
  before: number;
  after: number;
  message: string;
}

export interface AdminAccountDetail {
  schema_version: 1;
  range: AdminWindow;
  generated_at: string;
  account: AdminAccountName & {
    staff: boolean;
    deleted: boolean;
    /** internal: one of camelAI's own products; usage is recorded, funding never refuses work. */
    billing: "prepaid" | "internal" | "none" | null;
    /** The tenant's stored billing mode (internal can also come from configured_first_party). */
    billing_mode?: "prepaid" | "internal";
    /** In BUILDER_CUTOVER_CREDIT_TENANT_ID or APP_RUNTIME_CREDIT_TENANT_IDS. */
    configured_first_party?: boolean;
    /** Internal tenants: the monthly cap refuses work (true) or only alerts (false). */
    hard_monthly_cap?: boolean;
    funding?: AdminFundingHeadroom;
    balance: number;
    purchased: number;
    granted: number;
    infra_credit?: number;
    tier?: string;
    monthly_cap_usd?: number;
    concurrency_limit?: number;
    rate_limit_rpm?: number;
    /** Open Chromium (Browser Run) sessions the account may hold across its agents. */
    browser_session_limit?: number;
    /** Chromium sessions open now across its agents (unexpired leases). */
    browser_sessions_open?: number;
    busy_agents?: number;
    abuse?: AdminAbuseStatus;
  };
  usage: {
    responses: number;
    cost: number;
    platform_cost: number;
    active_days: number;
    models: { model: string; responses: number; cost: number }[];
  };
  daily: { date: string; responses: number }[];
  agents: AdminAccountAgent[];
  live_agents: number;
  channels: { type: string; name: string }[];
  counts: {
    api_keys: number;
    definitions: number;
    repos: number;
    /** @deprecated The same count as `repos`; removed in the release after next. */
    volumes: number;
    schedules: number;
  };
  provider_keys: string[];
  mcp_clients: string[];
  /** Newest first. Absent from older Workers. */
  audit?: AdminAuditEntry[];
}

export interface AdminActivationCoverage {
  status: "full" | "partial" | "none" | "unavailable";
  since: string | null;
}

export interface AdminSignalsDay {
  date: string;
  signups: number;
  activations: number | null;
  payments: number;
  amount_minor: number;
}

export interface AdminSignals {
  snapshot?: AdminSnapshotInfo;
  schema_version: 1;
  range: { start_date: string; end_date: string; time_zone: string };
  generated_at: string;
  summary: {
    signups: number;
    activations: number | null;
    payments: number;
    paying_accounts: number;
    amount_minor: number;
    currency: "USD";
  };
  daily: AdminSignalsDay[];
  activation_coverage: AdminActivationCoverage;
}

export interface AdminTrendDay {
  date: string;
  signups: number;
  returning_active: number;
}

export interface AdminTrend {
  snapshot?: AdminSnapshotInfo;
  schema_version: 1;
  range: { start_date: string; end_date: string; time_zone: "UTC" };
  generated_at: string;
  daily: AdminTrendDay[];
  incomplete_date: string | null;
}

export class AdminWindowError extends Error {}

export function startOfUtcDay(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

export function utcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function parseAdminWindow(raw: number | string, now = Date.now()): {
  days: number;
  from: number;
  until: number;
  previousFrom: number;
  range: AdminWindow;
} {
  const days = typeof raw === "string" && raw.trim() === "" ? 30 : Number(raw);
  if (!Number.isInteger(days) || days < 1 || days > ADMIN_MAX_WINDOW_DAYS) {
    throw new AdminWindowError(`days must be a whole number from 1 to ${ADMIN_MAX_WINDOW_DAYS}`);
  }
  const today = startOfUtcDay(now);
  const from = today - (days - 1) * DAY_MS;
  const until = today + DAY_MS;
  const previousFrom = from - days * DAY_MS;
  return {
    days,
    from,
    until,
    previousFrom,
    range: {
      days,
      start_date: utcDate(from),
      end_date: utcDate(today),
      previous_start_date: utcDate(previousFrom),
      incomplete_date: utcDate(today),
      time_zone: "UTC",
    },
  };
}

export function windowDates(from: number, days: number): string[] {
  return Array.from({ length: days }, (_, index) => utcDate(from + index * DAY_MS));
}

export function freeCreditBucket(given: number, used: number): AdminFreeCreditBucket {
  const cent = 10_000;
  if (used < cent) return "untouched";
  if (given - used < cent) return "used_up";
  const share = used / given;
  return share < 0.25 ? "tried" : share < 0.75 ? "using" : "nearly_out";
}

export function maskSecrets(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[private key hidden]")
    .replace(
      /\b(?:sk-(?:ant-|proj-|or-)?[A-Za-z0-9_-]{16,}|(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{12,}|cr_(?:live|agt|repo)_[A-Za-z0-9_.-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|whsec_[A-Za-z0-9+/=]{16,}|art_[0-9a-f]{16,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|[MN][A-Za-z0-9_-]{23,25}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,})/g,
      (secret) => `${secret.slice(0, 4)}…[hidden]`,
    )
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi, "$1[hidden]");
}

/** Why an account needs a look, most serious first (`GET /v2/admin/ops/customer-health`). */
export type AdminAttentionReason =
  | "first_runs_failed"
  | "consecutive_failures"
  | "abandoned_after_error"
  | "no_successful_run"
  | "high_failure_rate"
  | "activity_dropping"
  | "failed_runs"
  | "tool_failures"
  | "no_second_session"
  | "no_runs";

/**
 * One account's "did it work" view: counts from its agents' stored run rows over the window, never content. Money is
 * integer USD micros. Tool failures are calls recorded `ok: false` (a shell command's nonzero exit is one).
 */
export interface AdminCustomerHealth {
  account: AdminAccountName & { staff: boolean };
  window_days: number;
  first_run_at: string | null;
  last_run_at: string | null;
  runs: {
    total: number;
    completed: number;
    failed: number;
    cancelled: number;
    /** Not finished yet: queued, running or waiting for input. */
    open: number;
    /** completed / (completed + failed + cancelled); null with no finished run. The success rate. */
    completion_rate: number | null;
    /** failed / finished; null with no finished run. */
    failure_rate: number | null;
    /** cancelled / finished; null with no finished run. */
    cancelled_rate: number | null;
  };
  failed_by_code: { code: string; runs: number }[];
  tools: { name: string; calls: number; failed: number }[];
  tool_calls: number;
  tool_failures: number;
  /** Finished runs whose last tool call failed, and how many of those runs failed. */
  ended_after_tool_failure: { runs: number; failed: number };
  /** Longest run of consecutive failed runs among the newest runs. */
  consecutive_failures: number;
  /** The account's first finished runs (oldest first): status and error code only. */
  first_runs: { status: string; error_code: string | null; at: string }[];
  active_days: number;
  /** Runs in the last 7 UTC days (today included) and the 7 before; null when the window is under 14 days. */
  activity: { last_7_days: number; previous_7_days: number } | null;
  spend: number;
  /** Runs, failed runs and spend (USD micros) per model in the window, most runs first. */
  models: { model: string; runs: number; failed: number; spend: number }[];
  /** The account's first run with its own API key or an agent token (not a console or scan-login sign-in key, not admin), as `GET /v2/settings` `firstApiKeyRunAt`; null if none recorded. `credential` is null for a mark from before it was kept. */
  first_api_run: { at: string; credential: "api_key" | "agent_token" | null } | null;
  /** Workspace VM boots in the window (Analytics Engine `vm_boot`); null when analytics is not readable. */
  sandbox_boot: { boots: number; reused: number; p50_ms: number | null; p95_ms: number | null } | null;
  /**
   * Agents created (listed, at most 200), those with any run, those read for this report, and those of the read ones
   * with a completed run ever.
   */
  agents: { listed: number; with_runs: number; read: number; ever_succeeded: number; truncated: boolean };
  attention: { score: number; reasons: AdminAttentionReason[] };
  /**
   * Account mode, only while RUN_FOLLOWUP_TENANT_IDS is set (absent otherwise): completed runs by what the customer did
   * next (Analytics Engine `run_followup`, written in the window). `rate`: regretted / completed; `coverage`: completed
   * runs with any follow-up signal / completed. Null for an account outside the allowlist or without analytics.
   */
  silent_failure_rate?: {
    rate: number | null;
    coverage: number | null;
    completed: number;
    with_signal: number;
    accepted: number;
    regretted: number;
    abandoned: number;
  } | null;
}

export interface AdminCustomerHealthReport {
  schema_version: 1;
  /** new_customers: from the ops rollup (hourly) unless OPS_REPORT_SOURCE=live; account mode is always live. */
  snapshot?: AdminSnapshotInfo;
  generated_at: string;
  mode: "account" | "new_customers";
  /** account: the runs window; new_customers: the signup window (runs since signup). */
  window_days: number;
  /** Boot times come from Analytics Engine; `reason` says why they are missing. */
  sandbox_boot: { available: boolean; reason?: string };
  accounts: AdminCustomerHealth[];
  /** new_customers: accounts in the signup window left out, by why. */
  excluded?: { staff: number; operator: number; unreadable: number; over_limit: number };
}
