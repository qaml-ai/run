/**
 * Shared types and pure date/formatting helpers for the CamelRun v2 `/ops`
 * admin dashboard (`console/web/pages/ops/*` and `v2/worker/src/ops-api.ts`).
 *
 * Kept free of any Postgres or Node-only dependencies so both the browser
 * bundle and Cloudflare Workers can import it directly.
 */

import { Schema } from "effect";

const { String: Text, Number: Numeric, Boolean, Literal, Literals, NullOr, optionalKey: Optional } = Schema;

// Report builders update their DTOs in place.
function Struct<const Fields extends Schema.Struct.Fields>(fields: Fields) {
  const mutableFields = Object.fromEntries(
    Object.entries<Schema.Constraint>(fields).map(([key, schema]) => [key, Schema.mutableKey(schema)]),
  ) as { [Key in keyof Fields]: Schema.mutableKey<Fields[Key]> };
  return Schema.Struct(mutableFields);
}

const array = <S extends Schema.Constraint>(item: S) => Schema.mutable(Schema.Array(item));
const NullableText = NullOr(Text);
const NullableNumber = NullOr(Numeric);
const TextArray = array(Text);
const NumberArray = array(Numeric);
const MutableNumber = Schema.mutableKey(Numeric);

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

export const AdminAccountKindSchema = Literals(["self_serve", "operator_made", "operator"]);
export type AdminAccountKind = typeof AdminAccountKindSchema.Type;

const accountNameFields = {
  tenant: Text,
  name: Text,
  kind: AdminAccountKindSchema,
  sign_in: NullOr(Literals(["github", "google", "email"])),
  signed_up_at: NullableText,
};
export const AdminAccountNameSchema = Struct(accountNameFields);
export type AdminAccountName = typeof AdminAccountNameSchema.Type;

const StaffAccountSchema = Struct({ ...accountNameFields, staff: Boolean });
const BillingModeSchema = Literals(["prepaid", "internal"]);

export const AdminWindowSchema = Struct({
  days: Numeric,
  start_date: Text,
  end_date: Text,
  previous_start_date: Text,
  incomplete_date: Text,
  time_zone: Literal("UTC"),
});
export type AdminWindow = typeof AdminWindowSchema.Type;

export const AdminUsageKindSchema = Literals(["models", "compaction", "voice", "images", "web", "tool_search", "compute"]);
export type AdminUsageKind = typeof AdminUsageKindSchema.Type;

export const AdminCompareSchema = Struct({ current: Numeric, previous: Numeric });
export type AdminCompare = typeof AdminCompareSchema.Type;

export const AdminSourceKindSchema = Literals(["plugin", "ref", "referrer", "direct", "not_captured"]);
export type AdminSourceKind = typeof AdminSourceKindSchema.Type;

export const AdminSourceSchema = Struct({
  source: Text,
  kind: AdminSourceKindSchema,
  signups: Numeric,
  made_agent: Numeric,
  activated: Numeric,
  active_two_days: Numeric,
  paying: Numeric,
  median_days_to_first_run: NullableNumber,
});
export type AdminSource = typeof AdminSourceSchema.Type;

export const AdminSnapshotInfoSchema = Struct({
  source: Literals(["d1", "live"]),
  /** ISO time the figures are as of. */
  as_of: Text,
  /** The rollup slot (`20261202T1745`); null when live. */
  slot: NullableText,
  age_seconds: Numeric,
  /** Accounts in the figures. */
  tenants: Numeric,
  /** Of those, accounts whose newest snapshot is from an earlier slot (their read failed in this one). */
  stale_tenants: Numeric,
  /** Accounts the slot (or the live read) could not read. */
  failed_tenants: Numeric,
});
/**
 * Where a cross-tenant report's figures come from. `d1`: the ops rollup (v2/docs/OPS_ROLLUP.md), as of `as_of`, the
 * newest complete 15-minute slot; `live`: read from every account now (OPS_REPORT_SOURCE=live).
 */
export type AdminSnapshotInfo = typeof AdminSnapshotInfoSchema.Type;

const reportFields = { schema_version: Literal(1), generated_at: Text };
const windowedReportFields = { ...reportFields, range: AdminWindowSchema };
const snapshot = Optional(AdminSnapshotInfoSchema);
const snapshotWindowFields = { ...windowedReportFields, snapshot };

export const AdminAcquisitionSchema = Struct({
  ...snapshotWindowFields,
  sources: array(AdminSourceSchema),
  total: AdminSourceSchema,
  daily: array(Struct({ date: Text, counts: NumberArray })),
  recorded_since: NullableText,
});
export type AdminAcquisition = typeof AdminAcquisitionSchema.Type;

export const AdminGrowthDaySchema = Struct({
  date: Text,
  signups: Numeric,
  github: Numeric,
  google: Numeric,
  email: Numeric,
  active_new: Numeric,
  active_returning: Numeric,
  accounts: Numeric,
});
export type AdminGrowthDay = typeof AdminGrowthDaySchema.Type;

export const AdminCohortSchema = Struct({
  week: Text,
  size: Numeric,
  active: NumberArray,
});
export type AdminCohort = typeof AdminCohortSchema.Type;

export const AdminFunnelSchema = Struct({
  signed_up: Numeric,
  made_agent: Numeric,
  ran_model: Numeric,
  came_back: Numeric,
});
export type AdminFunnel = typeof AdminFunnelSchema.Type;

export const AdminGrowthSchema = Struct({
  ...snapshotWindowFields,
  accounts: Numeric,
  tiles: Struct({
    signups: AdminCompareSchema,
    activated: AdminCompareSchema,
    weekly_active: AdminCompareSchema,
    weekly_returning: AdminCompareSchema,
  }),
  daily: array(AdminGrowthDaySchema),
  sign_in: Struct({ github: Numeric, google: Numeric, email: Numeric }),
  funnel: AdminFunnelSchema,
  previous_funnel: AdminFunnelSchema,
  median_days_to_first_run: NullableNumber,
  cohorts: array(AdminCohortSchema),
});
export type AdminGrowth = typeof AdminGrowthSchema.Type;

export const AdminSpendDaySchema = Schema.StructWithRest(
  Struct({ date: Text }),
  [Schema.Record(AdminUsageKindSchema, MutableNumber)],
);
export type AdminSpendDay = typeof AdminSpendDaySchema.Type;

export const AdminPayerSchema = Literals(["paying", "free", "operator", "unbilled", "staff"]);
export type AdminPayer = typeof AdminPayerSchema.Type;

export const AdminSpendAccountSchema = Struct({
  ...accountNameFields,
  payer: AdminPayerSchema,
  cost: Numeric,
  responses: Numeric,
});
export type AdminSpendAccount = typeof AdminSpendAccountSchema.Type;

export const AdminCheckSchema = Struct({
  key: Text,
  label: Text,
  status: Literals(["ok", "warn", "bad", "info"]),
  value: Text,
  detail: Text,
});
export type AdminCheck = typeof AdminCheckSchema.Type;

export const AdminNodeSchema = Struct({
  node: Text,
  draining: Boolean,
  actors: Numeric,
  expires_in_s: Numeric,
});
export type AdminNode = typeof AdminNodeSchema.Type;

export const AdminHealthSchema = Struct({
  ...snapshotWindowFields,
  spend: Struct({
    window: AdminCompareSchema,
    month_to_date: Numeric,
    month_projection: Numeric,
    last_month: Numeric,
    daily: array(AdminSpendDaySchema),
    by_payer: Schema.Record(AdminPayerSchema, MutableNumber),
    by_provider: array(Struct({ provider: Text, cost: Numeric, responses: Numeric })),
    top_accounts: array(AdminSpendAccountSchema),
    own_key_responses: Numeric,
    platform_responses: Numeric,
  }),
  checks: array(AdminCheckSchema),
  nodes: array(AdminNodeSchema),
});
export type AdminHealth = typeof AdminHealthSchema.Type;

export const McpClientKindSchema = Literals(["chatgpt", "codex", "claude", "other"]);
export type McpClientKind = typeof McpClientKindSchema.Type;

export const MCP_CLIENT_KINDS: readonly McpClientKind[] = McpClientKindSchema.literals;
export const MCP_CLIENT_LABELS: Record<McpClientKind, string> = {
  chatgpt: "ChatGPT plugin",
  codex: "Codex plugin",
  claude: "Claude plugin",
  other: "Other MCP client",
};

export const AdminMcpSchema = Struct({
  ...snapshotWindowFields,
  daily: array(Struct({
    date: Text,
    kind: McpClientKindSchema,
    signups: Numeric,
    token_active_accounts: Numeric,
  })),
  weekly: array(Struct({ week: Text, kind: McpClientKindSchema, token_active_accounts: Numeric })),
  funnel: array(Struct({
    kind: McpClientKindSchema,
    label: Text,
    authorized: Numeric,
    made_agent: Numeric,
    ran_turn: Numeric,
    came_back: Numeric,
  })),
  limitations: TextArray,
});
export type AdminMcp = typeof AdminMcpSchema.Type;

export const AdminRevenueDaySchema = Struct({
  date: Text,
  purchases: Numeric,
  amount: Numeric,
  refunds: Numeric,
});
export type AdminRevenueDay = typeof AdminRevenueDaySchema.Type;

export const AdminRevenueMonthSchema = Struct({
  month: Text,
  amount: Numeric,
  refunds: Numeric,
  buyers: Numeric,
});
export type AdminRevenueMonth = typeof AdminRevenueMonthSchema.Type;

export const AdminFreeCreditBucketSchema = Literals(["untouched", "tried", "using", "nearly_out", "used_up"]);
export type AdminFreeCreditBucket = typeof AdminFreeCreditBucketSchema.Type;

export const AdminFreeCreditAccountSchema = Struct({
  ...accountNameFields,
  via: Literals(["github", "card", "operator", "other"]),
  given: Numeric,
  used: Numeric,
  left: Numeric,
  bucket: AdminFreeCreditBucketSchema,
  purchased: Numeric,
  responses: Numeric,
  active_days: Numeric,
  last_active: NullableText,
});
export type AdminFreeCreditAccount = typeof AdminFreeCreditAccountSchema.Type;

export const AdminRevenueSchema = Struct({
  ...snapshotWindowFields,
  tiles: Struct({
    revenue: AdminCompareSchema,
    refunds: AdminCompareSchema,
    buyers: AdminCompareSchema,
    first_purchases: AdminCompareSchema,
    paying_accounts: Numeric,
    auto_topup: Numeric,
    outstanding_purchased: Numeric,
    outstanding_free: Numeric,
  }),
  daily: array(AdminRevenueDaySchema),
  monthly: array(AdminRevenueMonthSchema),
  spend: Struct({
    paying_charged: Numeric,
    paying_provider_cost: Numeric,
    free_charged: Numeric,
    free_provider_cost: Numeric,
  }),
  free_credit: Struct({
    accounts: Numeric,
    given: Numeric,
    used: Numeric,
    buckets: Schema.Record(AdminFreeCreditBucketSchema, MutableNumber),
    used_any: Numeric,
    bought: Numeric,
    without: Numeric,
    decisions: Struct({
      eligible: Numeric,
      ineligible: Numeric,
      disabled: Numeric,
      legacy: Numeric,
      card_unlocked: Numeric,
    }),
    provider_cost: Numeric,
    rows: array(AdminFreeCreditAccountSchema),
  }),
});
export type AdminRevenue = typeof AdminRevenueSchema.Type;

export const AdminUsageDaySchema = Struct({
  date: Text,
  self_serve: Numeric,
  operator: Numeric,
  other: Numeric,
});
export type AdminUsageDay = typeof AdminUsageDaySchema.Type;

export const AdminModelRowSchema = Struct({
  model: Text,
  responses: Numeric,
  accounts: Numeric,
  cost: Numeric,
  self_serve_responses: Numeric,
  self_serve_accounts: Numeric,
});
export type AdminModelRow = typeof AdminModelRowSchema.Type;

export const AdminConfiguredModelSchema = Struct({
  model: Text,
  agents: Numeric,
  accounts: Numeric,
  self_serve_agents: Numeric,
  self_serve_accounts: Numeric,
});
export type AdminConfiguredModel = typeof AdminConfiguredModelSchema.Type;

export const AdminFeatureSchema = Struct({
  key: Text,
  label: Text,
  agents: Numeric,
  self_serve_agents: Numeric,
});
export type AdminFeature = typeof AdminFeatureSchema.Type;

export const AdminIntegrationSchema = Struct({
  key: Text,
  label: Text,
  accounts: Numeric,
  self_serve_accounts: Numeric,
});
export type AdminIntegration = typeof AdminIntegrationSchema.Type;

export const AdminUsageAccountSchema = Struct({
  ...accountNameFields,
  staff: Boolean,
  deleted: Boolean,
  agents: Numeric,
  responses: Numeric,
  cost: Numeric,
  platform_cost: Numeric,
  active_days: Numeric,
  last_active: NullableText,
  models: TextArray,
  balance: NullableNumber,
  purchased: Numeric,
});
export type AdminUsageAccount = typeof AdminUsageAccountSchema.Type;

export const AdminTopAgentSchema = Struct({
  agent: Text,
  name: Text,
  model: Text,
  kind: Literals(["agent", "run", "child"]),
  deleted: Boolean,
  account: StaffAccountSchema,
  responses: Numeric,
  end_users: Numeric,
  active_days: Numeric,
  last_at: Text,
});
export type AdminTopAgent = typeof AdminTopAgentSchema.Type;

export const AdminUsageSchema = Struct({
  ...snapshotWindowFields,
  tiles: Struct({
    active_accounts: AdminCompareSchema,
    all_active_accounts: Optional(AdminCompareSchema),
    responses: AdminCompareSchema,
    self_serve_responses: AdminCompareSchema,
    agents_ran: AdminCompareSchema,
    self_serve_agents_ran: AdminCompareSchema,
    end_users: AdminCompareSchema,
    self_serve_end_users: AdminCompareSchema,
    live_agents: Numeric,
    self_serve_live_agents: Numeric,
  }),
  daily: array(AdminUsageDaySchema),
  attempts_since: NullableText,
  models: array(AdminModelRowSchema),
  configured_models: array(AdminConfiguredModelSchema),
  features: array(AdminFeatureSchema),
  integrations: array(AdminIntegrationSchema),
  mcp_clients: array(Struct({ client: Text, accounts: Numeric })),
  accounts: array(AdminUsageAccountSchema),
  agents: array(AdminTopAgentSchema),
});
export type AdminUsage = typeof AdminUsageSchema.Type;

export const AdminAccountAgentSchema = Struct({
  agent: Text,
  name: Text,
  type: Text,
  model: Text,
  definition: NullableText,
  builtins: TextArray,
  mcp_servers: TextArray,
  openapi: Numeric,
  app_tools: Numeric,
  code_mode: Boolean,
  schedules: Numeric,
  channel: NullableText,
  responses: Numeric,
  end_users: Numeric,
  last_at: NullableText,
  system_prompt: Text,
  system_prompt_length: Numeric,
});
export type AdminAccountAgent = typeof AdminAccountAgentSchema.Type;

export const AdminAbuseStatusSchema = Struct({
  verified: NullOr(Boolean),
  provider: NullOr(Literals(["password", "github", "google"])),
  eligible: Boolean,
  exemption: NullableText,
  anomalyEligible: Optional(Boolean),
  suspended: Boolean,
  /** "manual" is an operator suspension and is always enforced. */
  suspensionKind: Optional(NullOr(Literals(["manual", "automatic"]))),
  suspensionEnforced: Optional(Boolean),
  reason: NullableText,
  suspendedAt: NullableNumber,
  autoSuspendMode: Optional(Literals(["log", "enforce"])),
  usage: Struct({ day: Text, runs: Numeric, vmMinutes: Numeric, r2Bytes: Numeric }),
  quotas: Struct({ runsPerDay: Numeric, vmMinutesPerDay: Numeric, r2Bytes: Numeric }),
  overrides: NullOr(Struct({
    runsPerDay: Optional(Numeric),
    vmMinutesPerDay: Optional(Numeric),
    r2Bytes: Optional(Numeric),
  })),
  recoveryRequiredVms: Optional(array(Struct({ vmId: Text, lineage: Text, reason: Text }))),
  alerts: array(Struct({ id: Text, at: Numeric, kind: Text, reason: Text, operator: Optional(Text) })),
});
export type AdminAbuseStatus = typeof AdminAbuseStatusSchema.Type;

export const AdminVmRecoverySchema = Struct({
  vmId: Text,
  lineage: Text,
  resumed: Boolean,
  error: Optional(Struct({ code: Text, message: Text })),
});
export type AdminVmRecovery = typeof AdminVmRecoverySchema.Type;

export const AdminSignupInviteSchema = Struct({
  id: Text,
  expiresAt: Numeric,
  remainingUses: Numeric,
  note: NullableText,
  revoked: Boolean,
});
export type AdminSignupInvite = typeof AdminSignupInviteSchema.Type;

export const AdminFundingHeadroomSchema = Struct({
  tenantId: Text,
  billingMode: BillingModeSchema,
  effectiveBilling: BillingModeSchema,
  operator: Boolean,
  balanceUsd: Numeric,
  balanceDays: NullableNumber,
  monthlyCapUsd: Numeric,
  capEnforced: Boolean,
  monthSpendUsd: Numeric,
  todaySpendUsd: Numeric,
  trailingDailyUsd: Numeric,
  capHeadroomUsd: NullableNumber,
  capHeadroomDays: NullableNumber,
  capUsedFraction: NullableNumber,
  status: Literals(["ok", "warn", "blocked"]),
  reasons: TextArray,
});
/** `TenantDO.getFundingHeadroom` (worker/src/funding-guard.ts). USD, not micros. */
export type AdminFundingHeadroom = typeof AdminFundingHeadroomSchema.Type;

export const AdminAuditEntrySchema = Struct({
  at: Text,
  actor: Text,
  action: Text,
  field: Text,
  old_value: NullableText,
  new_value: NullableText,
  reason: NullableText,
});
/** One operator change to a tenant's billing, cap, limits or credit. Values as stored, as text. */
export type AdminAuditEntry = typeof AdminAuditEntrySchema.Type;

export const AdminCapChangeEffectSchema = Struct({
  requiresConfirmation: Boolean,
  blocksNow: Boolean,
  blocksInDays: NullableNumber,
  after: Struct({ monthlyCapUsd: Numeric, capEnforced: Boolean, billing: BillingModeSchema }),
  monthSpendUsd: Numeric,
  trailingDailyUsd: Numeric,
  message: Text,
});
/** `PATCH /v2/admin/ops/account`'s effect of a cap or billing change, on a 409 confirmation_required or a dry run. */
export type AdminCapChangeEffect = typeof AdminCapChangeEffectSchema.Type;

export const AdminBrowserLimitEffectSchema = Struct({
  requiresConfirmation: Boolean,
  open: Numeric,
  before: Numeric,
  after: Numeric,
  message: Text,
});
/** `PATCH /v2/admin/ops/account`'s effect of a browser session cap change (`browserEffect`). */
export type AdminBrowserLimitEffect = typeof AdminBrowserLimitEffectSchema.Type;

export const AdminAccountDetailSchema = Struct({
  ...windowedReportFields,
  account: Struct({
    ...accountNameFields,
    staff: Boolean,
    deleted: Boolean,
    /** internal: one of camelAI's own products; usage is recorded, funding never refuses work. */
    billing: NullOr(Literals(["prepaid", "internal", "none"])),
    /** The tenant's stored billing mode (internal can also come from configured_first_party). */
    billing_mode: Optional(BillingModeSchema),
    /** In BUILDER_CUTOVER_CREDIT_TENANT_ID or APP_RUNTIME_CREDIT_TENANT_IDS. */
    configured_first_party: Optional(Boolean),
    /** Internal tenants: the monthly cap refuses work (true) or only alerts (false). */
    hard_monthly_cap: Optional(Boolean),
    funding: Optional(AdminFundingHeadroomSchema),
    balance: Numeric,
    purchased: Numeric,
    granted: Numeric,
    infra_credit: Optional(Numeric),
    tier: Optional(Text),
    monthly_cap_usd: Optional(Numeric),
    concurrency_limit: Optional(Numeric),
    rate_limit_rpm: Optional(Numeric),
    /** Open Chromium (Browser Run) sessions the account may hold across its agents. */
    browser_session_limit: Optional(Numeric),
    /** Chromium sessions open now across its agents (unexpired leases). */
    browser_sessions_open: Optional(Numeric),
    busy_agents: Optional(Numeric),
    abuse: Optional(AdminAbuseStatusSchema),
  }),
  usage: Struct({
    responses: Numeric,
    cost: Numeric,
    platform_cost: Numeric,
    active_days: Numeric,
    models: array(Struct({ model: Text, responses: Numeric, cost: Numeric })),
  }),
  daily: array(Struct({ date: Text, responses: Numeric })),
  agents: array(AdminAccountAgentSchema),
  live_agents: Numeric,
  channels: array(Struct({ type: Text, name: Text })),
  counts: Struct({
    api_keys: Numeric,
    definitions: Numeric,
    repos: Numeric,
    /** @deprecated The same count as `repos`; removed in the release after next. */
    volumes: Numeric,
    schedules: Numeric,
  }),
  provider_keys: TextArray,
  mcp_clients: TextArray,
  /** Newest first. Absent from older Workers. */
  audit: Optional(array(AdminAuditEntrySchema)),
});
export type AdminAccountDetail = typeof AdminAccountDetailSchema.Type;

export const AdminActivationCoverageSchema = Struct({
  status: Literals(["full", "partial", "none", "unavailable"]),
  since: NullableText,
});
export type AdminActivationCoverage = typeof AdminActivationCoverageSchema.Type;

export const AdminSignalsDaySchema = Struct({
  date: Text,
  signups: Numeric,
  activations: NullableNumber,
  payments: Numeric,
  amount_minor: Numeric,
});
export type AdminSignalsDay = typeof AdminSignalsDaySchema.Type;

export const AdminSignalsSchema = Struct({
  ...reportFields,
  snapshot,
  range: Struct({ start_date: Text, end_date: Text, time_zone: Text }),
  summary: Struct({
    signups: Numeric,
    activations: NullableNumber,
    payments: Numeric,
    paying_accounts: Numeric,
    amount_minor: Numeric,
    currency: Literal("USD"),
  }),
  daily: array(AdminSignalsDaySchema),
  activation_coverage: AdminActivationCoverageSchema,
});
export type AdminSignals = typeof AdminSignalsSchema.Type;

export const AdminTrendDaySchema = Struct({
  date: Text,
  signups: Numeric,
  returning_active: Numeric,
});
export type AdminTrendDay = typeof AdminTrendDaySchema.Type;

export const AdminTrendSchema = Struct({
  ...reportFields,
  snapshot,
  range: Struct({ start_date: Text, end_date: Text, time_zone: Literal("UTC") }),
  daily: array(AdminTrendDaySchema),
  incomplete_date: NullableText,
});
export type AdminTrend = typeof AdminTrendSchema.Type;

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
      /\b(?:sk-(?:ant-|proj-|or-)?[A-Za-z0-9_-]{16,}|(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{12,}|cr_(?:live|agt)_[A-Za-z0-9_.-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|whsec_[A-Za-z0-9+/=]{16,}|art_[0-9a-f]{16,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|[MN][A-Za-z0-9_-]{23,25}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,})/g,
      (secret) => `${secret.slice(0, 4)}…[hidden]`,
    )
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi, "$1[hidden]");
}

export const AdminAttentionReasonSchema = Literals([
  "first_runs_failed",
  "consecutive_failures",
  "abandoned_after_error",
  "no_successful_run",
  "high_failure_rate",
  "activity_dropping",
  "failed_runs",
  "tool_failures",
  "no_second_session",
  "no_runs",
]);
/** Why an account needs a look, most serious first (`GET /v2/admin/ops/customer-health`). */
export type AdminAttentionReason = typeof AdminAttentionReasonSchema.Type;

export const AdminCustomerHealthSchema = Struct({
  account: StaffAccountSchema,
  window_days: Numeric,
  first_run_at: NullableText,
  last_run_at: NullableText,
  runs: Struct({
    total: Numeric,
    completed: Numeric,
    failed: Numeric,
    cancelled: Numeric,
    /** Not finished yet: queued, running or waiting for input. */
    open: Numeric,
    /** completed / (completed + failed + cancelled); null with no finished run. The success rate. */
    completion_rate: NullableNumber,
    /** failed / finished; null with no finished run. */
    failure_rate: NullableNumber,
    /** cancelled / finished; null with no finished run. */
    cancelled_rate: NullableNumber,
  }),
  failed_by_code: array(Struct({ code: Text, runs: Numeric })),
  tools: array(Struct({ name: Text, calls: Numeric, failed: Numeric })),
  tool_calls: Numeric,
  tool_failures: Numeric,
  /** Finished runs whose last tool call failed, and how many of those runs failed. */
  ended_after_tool_failure: Struct({ runs: Numeric, failed: Numeric }),
  /** Longest run of consecutive failed runs among the newest runs. */
  consecutive_failures: Numeric,
  /** The account's first finished runs (oldest first): status and error code only. */
  first_runs: array(Struct({ status: Text, error_code: NullableText, at: Text })),
  active_days: Numeric,
  /** Runs in the last 7 UTC days (today included) and the 7 before; null when the window is under 14 days. */
  activity: NullOr(Struct({ last_7_days: Numeric, previous_7_days: Numeric })),
  spend: Numeric,
  /** Runs, failed runs and spend (USD micros) per model in the window, most runs first. */
  models: array(Struct({ model: Text, runs: Numeric, failed: Numeric, spend: Numeric })),
  /** The account's first run with its own API key or an agent token (not a console or scan-login sign-in key, not admin), as `GET /v2/settings` `firstApiKeyRunAt`; null if none recorded. `credential` is null for a mark from before it was kept. */
  first_api_run: NullOr(Struct({ at: Text, credential: NullOr(Literals(["api_key", "agent_token"])) })),
  /** Workspace VM boots in the window (Analytics Engine `vm_boot`); null when analytics is not readable. */
  sandbox_boot: NullOr(Struct({
    boots: Numeric,
    reused: Numeric,
    p50_ms: NullableNumber,
    p95_ms: NullableNumber,
  })),
  /**
   * Agents created (listed, at most 200), those with any run, those read for this report, and those of the read ones
   * with a completed run ever.
   */
  agents: Struct({ listed: Numeric, with_runs: Numeric, read: Numeric, ever_succeeded: Numeric, truncated: Boolean }),
  attention: Struct({ score: Numeric, reasons: array(AdminAttentionReasonSchema) }),
});
/**
 * One account's "did it work" view: counts from its agents' stored run rows over the window, never content. Money is
 * integer USD micros. Tool failures are calls recorded `ok: false` (a shell command's nonzero exit is one).
 */
export type AdminCustomerHealth = typeof AdminCustomerHealthSchema.Type;

export const AdminCustomerHealthReportSchema = Struct({
  ...reportFields,
  /** new_customers: from the ops rollup (hourly) unless OPS_REPORT_SOURCE=live; account mode is always live. */
  snapshot,
  mode: Literals(["account", "new_customers"]),
  /** account: the runs window; new_customers: the signup window (runs since signup). */
  window_days: Numeric,
  /** Boot times come from Analytics Engine; `reason` says why they are missing. */
  sandbox_boot: Struct({ available: Boolean, reason: Optional(Text) }),
  accounts: array(AdminCustomerHealthSchema),
  /** new_customers: accounts in the signup window left out, by why. */
  excluded: Optional(Struct({ staff: Numeric, operator: Numeric, unreadable: Numeric, over_limit: Numeric })),
});
export type AdminCustomerHealthReport = typeof AdminCustomerHealthReportSchema.Type;
