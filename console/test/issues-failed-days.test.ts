import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/lib/client/api";
import type { SqlResult } from "@/lib/client/types";
import { readDays } from "@/pages/home/issues/failed-runs";

vi.mock("@/lib/client/api", async importOriginal => {
  const { api, columns } = await importOriginal<typeof import("@/lib/client/api")>();
  return { columns, api: { ...api, summarizeRuns: vi.fn(), sql: vi.fn() } };
});
afterEach(() => vi.resetAllMocks());

const day = (d: number) => +new Date(2026, 11, d);

it("reads 60 days with a run every two seconds in one guarded query, independent of the index cap", async () => {
  const guard = await vi.importActual<{
    guardAndRewriteSql: (sql: string, options: { tenantId: string; schemaVersion: "v3" }) => unknown;
  }>("../../v2/worker/src/observability/sql-guard.ts");
  const rows = Array.from({ length: 60 }, (_, i) => ({ day: new Date(day(i)).toISOString().slice(0, 10), runs: 43_200 }));
  vi.mocked(api.sql).mockImplementation(async (sql, limit) => {
    guard.guardAndRewriteSql(sql, { tenantId: "test", schemaVersion: "v3" });
    expect(limit).toBe(60);
    expect(sql).toContain("status = 'failed'");
    expect(sql).toContain("agent = 'a''b'");
    for (let i = 0; i <= 60; i++) expect(sql).toContain(new Date(day(i)).toISOString());
    return { rows, coverage: {} } as unknown as SqlResult<never>;
  });
  const days = await readDays({ since: day(0), until: day(60), agent: "a'b" });
  expect(days?.size).toBe(60);
  expect(days?.get(rows[0].day)).toBe(43_200);
  expect(api.sql).toHaveBeenCalledTimes(1);
  expect(api.summarizeRuns).not.toHaveBeenCalled();
});

it.each([{ cut: true }, { truncated: true }, { coverage: { truncated: true } },
  { coverage: { unavailableTables: [{}] } }])("never turns a partial split into zeros for %o", async flags => {
  vi.mocked(api.sql).mockResolvedValue({ rows: [{ day: "2026-12-08", runs: 10 }], coverage: {}, ...flags } as unknown as SqlResult<never>);
  expect(await readDays({ since: day(8), until: day(15) })).toBeNull();
});

it("keeps an empty window empty", async () => {
  vi.mocked(api.sql).mockResolvedValue({ rows: [], coverage: {} } as unknown as SqlResult<never>);
  expect(await readDays({ since: day(8), until: day(15) })).toEqual(new Map());
});
