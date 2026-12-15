import { getTenantStub } from "../tenant-rpc.ts";
import type { ObsDeliveryCoverage } from "../tenant/obs-outbox.ts";
import type { Env } from "../types.ts";
import { executeBasinSql, type BasinSqlEnv } from "./basin-sql.ts";
import { SQL_TABLE_SPECS, tenantLeaf, type LogicalSqlTableName } from "./sql-tables.ts";

export const OPENROUTER_PRICING_URL = "https://openrouter.ai/models";

export type ObsUnavailableTableNote = {
  table: LogicalSqlTableName;
  status: "not_available_yet";
  reason: string;
};

// Observe the tenant's whole stream, independent of filters, pagination and aggregates.
// For joins, report the common interval. An empty input has no known interval.
export async function readIcebergCoverage(env: BasinSqlEnv, tenantId: string, tables: LogicalSqlTableName[]) {
  let callCosts: { pendingCount: number; estimatedCount: number; unpricedCount: number } | undefined;
  const bounds = await Promise.all(tables.map(async table => {
    const calls = table === "calls";
    const cols = calls ? ["ts", "cost_status"] : ["ts"];
    const statuses = calls ? ["pending", "unpriced", "estimated"].map(status =>
      `, COUNT(CASE WHEN cost_status = '${status}' THEN 1 END) AS ${status}_count`).join("") : "";
    const leaf = tenantLeaf(SQL_TABLE_SPECS[table], cols, tenantId);
    const { rows: [row] } = await executeBasinSql(env,
      `SELECT MIN(ts) AS first_at, MAX(ts) AS last_at${statuses} FROM ${leaf} AS observations`);
    if (calls && row) callCosts = {
      pendingCount: Number(row.pending_count), estimatedCount: Number(row.estimated_count), unpricedCount: Number(row.unpriced_count),
    };
    return [Date.parse(String(row?.first_at)), Date.parse(String(row?.last_at))];
  }));
  const start = Math.max(...bounds.map(([first]) => first));
  const end = Math.min(...bounds.map(([, last]) => last));
  return { dataStartAt: new Date(start).toJSON(), latest: end, ...(callCosts && { callCosts }) };
}

type IcebergCoverage = Awaited<ReturnType<typeof readIcebergCoverage>>;
export type ObsCoverage = ReturnType<typeof buildObsCoverage>;

export async function readTenantObsDelivery(
  env: Partial<Pick<Env, "TENANT_DO">>,
  tenantId: string,
): Promise<ObsDeliveryCoverage | undefined> {
  if (!env.TENANT_DO) return undefined;
  try {
    return await getTenantStub(env as Env, tenantId).getObsCoverage();
  } catch {
    // During deferred upgrades the TenantDO may not implement this yet.
    return undefined;
  }
}

export function buildObsCoverage(opts: {
  source: "runs_index" | "iceberg";
  truncated: boolean;
  delivery?: ObsDeliveryCoverage;
  iceberg?: IcebergCoverage;
  oauthTotalsOnly?: boolean;
  unavailableTables?: ObsUnavailableTableNote[];
  note?: string;
}) {
  const { delivery, iceberg, source } = opts;
  const latest = source === "iceberg" ? iceberg?.latest : delivery?.latestRunAt;
  return {
    source,
    dataStartAt: (source === "iceberg" ? iceberg?.dataStartAt : delivery?.dataStartAt) ?? null,
    freshnessLagMs: latest != null && Number.isFinite(latest) ? Math.max(0, Date.now() - latest) : null,
    queueDepth: delivery?.queueDepth ?? null,
    deliveryFailures: delivery?.failedCount ?? null,
    deliveryDrops: delivery?.droppedCount ?? null,
    truncated: opts.truncated,
    sampled: false as const,
    pipelineConfigured: delivery?.pipelineConfigured ?? null,
    costs: {
      pendingCount: delivery?.pendingCostsCount ?? null,
      unresolvedCount: delivery?.unresolvedCostsCount ?? null,
      estimatedCount: null,
      unpricedCount: null,
      ...iceberg?.callCosts,
      estimatedNote: "Only OpenRouter billed data is final. OpenRouter costs can be pending and BYOK costs are estimates.",
      openrouterPricingUrl: OPENROUTER_PRICING_URL,
    },
    ...(opts.unavailableTables?.length ? { unavailableTables: opts.unavailableTables } : {}),
    ...(opts.oauthTotalsOnly ? { oauthSpendPolicy: "totals_only" as const } : {}),
    ...(opts.note ? { note: opts.note } : {}),
  };
}
