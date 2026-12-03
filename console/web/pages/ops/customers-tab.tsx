import { useState, type FormEvent } from "react";
import type { AdminAttentionReason, AdminCustomerHealth, AdminCustomerHealthReport } from "../../../../shared/ops-types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ago, count, micros, percent, plural, useOps, when, type OpsRange } from "@/lib/ops";
import { DataTable, Empty, KindBadge, Panel, Section, type Column } from "./parts";

const REASONS: Record<AdminAttentionReason, string> = {
  first_runs_failed: "First runs failed",
  consecutive_failures: "Failed in a row",
  abandoned_after_error: "Left after an error",
  no_successful_run: "Never succeeded",
  high_failure_rate: "Mostly failing",
  activity_dropping: "Dropping off",
  failed_runs: "Failed runs",
  tool_failures: "Tool failures",
  no_second_session: "No second day",
  no_runs: "Never ran",
};

const ms = (value: number | null) => value === null ? "—" : value < 1000 ? `${value} ms` : `${(value / 1000).toFixed(1)} s`;
const rate = (h: AdminCustomerHealth) => h.runs.completion_rate === null ? "—" : percent(h.runs.completion_rate * 1000, 1000);

/**
 * Customers: did each new customer's agents work? Accounts that signed up in the range (staff and operator accounts
 * left out), the ones most in need of a look first, and one account's runs, failures and tools when opened. Counts
 * only: reading what an agent said or ran is the audited transcript tool's job.
 */
export function CustomersTab({ days, refresh, onAccount }: { days: OpsRange; refresh: number; onAccount: (tenant: string) => void }) {
  const report = useOps<AdminCustomerHealthReport>(`/api/customer-health?days=${days}&limit=100`, refresh);
  const [selected, setSelected] = useState<string | null>(null);
  const [lookup, setLookup] = useState("");
  const data = report.data;
  const open = (event: FormEvent) => {
    event.preventDefault();
    if (lookup.trim()) setSelected(lookup.trim());
  };
  return (
    <>
      <Section title="New customers" description={<>Accounts that signed up in the last {days} days, without the team&rsquo;s and operator accounts, the ones most in need of a look first. Runs are counted since signup.</>}
        hint="The score adds up failed first runs, failures in a row, an error followed by a day of nothing, failed runs and tool calls, no second day of use, and never running at all.">
        <Panel title="Did it work?" flush state={report.state}
          description={data ? <>{plural(data.accounts.length, "account")}{data.excluded ? `; ${count(data.excluded.staff)} team and ${count(data.excluded.operator)} operator accounts left out` : ""}{data.excluded?.over_limit ? `; ${count(data.excluded.over_limit)} older signups not read` : ""}.{data.sandbox_boot.available ? "" : ` Boot times: ${data.sandbox_boot.reason}.`}</> : undefined}>
          {data && <CustomerTable rows={data.accounts} onOpen={row => setSelected(row.account.tenant)} />}
        </Panel>
      </Section>
      <Section title="One account" description="Any account's runs over the selected range: open one above, or look one up by its id.">
        <form className="mb-3 flex max-w-md gap-2" onSubmit={open}>
          <Input value={lookup} onChange={event => setLookup(event.target.value)} placeholder="Account id (tnt_…)" aria-label="Account id" className="h-8 font-mono text-xs" />
          <Button type="submit" size="sm" variant="outline" disabled={!lookup.trim()}>Show</Button>
        </form>
        {selected ? <AccountHealth tenant={selected} days={days} refresh={refresh} onAccount={onAccount} /> : <Empty>No account open.</Empty>}
      </Section>
    </>
  );
}

function CustomerTable({ rows, onOpen }: { rows: AdminCustomerHealth[]; onOpen: (row: AdminCustomerHealth) => void }) {
  const columns: Column<AdminCustomerHealth>[] = [
    { key: "name", label: "Account", sort: row => row.account.name.toLowerCase(), cell: row => (
      <span className="flex items-center gap-2"><span className="max-w-48 truncate font-medium" title={row.account.tenant}>{row.account.name}</span>
        {row.account.kind !== "self_serve" && <KindBadge kind={row.account.kind} />}</span>
    ) },
    { key: "signed", label: "Signed up", sort: row => row.account.signed_up_at ?? "", cell: row => ago(row.account.signed_up_at) },
    { key: "runs", label: "Runs", align: "right", sort: row => row.runs.total, cell: row => count(row.runs.total) },
    { key: "rate", label: "Completed", align: "right", sort: row => row.runs.completion_rate ?? -1, cell: rate },
    { key: "failed", label: "Failed", align: "right", sort: row => row.runs.failed, cell: row => row.runs.failed
      ? <span title={row.failed_by_code.map(c => `${c.code}: ${c.runs}`).join(", ")}>{count(row.runs.failed)} <span className="text-muted-foreground">{row.failed_by_code[0]?.code}</span></span>
      : "0" },
    { key: "tools", label: "Tool failures", align: "right", sort: row => row.tool_failures, cell: row => `${count(row.tool_failures)} / ${count(row.tool_calls)}`,
      hint: "Failed tool calls of all tool calls. A shell command that exits nonzero is a failed call." },
    { key: "after", label: "Ended on a failed tool", align: "right", sort: row => row.ended_after_tool_failure.runs, cell: row => count(row.ended_after_tool_failure.runs) },
    { key: "boot", label: "Boot p50", align: "right", sort: row => row.sandbox_boot?.p50_ms ?? -1, cell: row => ms(row.sandbox_boot?.p50_ms ?? null) },
    { key: "spend", label: "Spend", align: "right", sort: row => row.spend, cell: row => micros(row.spend) },
    { key: "last", label: "Last run", sort: row => row.last_run_at ?? "", cell: row => ago(row.last_run_at) },
    { key: "attention", label: "Why look", sort: row => row.attention.score, cell: row => row.attention.reasons.length
      ? <span className="text-xs">{row.attention.reasons.map(reason => REASONS[reason]).join(" · ")}</span>
      : <span className="text-muted-foreground">—</span> },
  ];
  return <DataTable rows={rows} columns={columns} rowKey={row => row.account.tenant} initialSort="attention" limit={25}
    search={row => `${row.account.name} ${row.account.tenant}`} searchLabel="Find an account" onOpen={onOpen}
    empty={<Empty>No one signed up in this range.</Empty>} />;
}

function AccountHealth({ tenant, days, refresh, onAccount }: { tenant: string; days: OpsRange; refresh: number; onAccount: (tenant: string) => void }) {
  const report = useOps<AdminCustomerHealthReport>(`/api/customer-health?tenantId=${encodeURIComponent(tenant)}&days=${days}`, refresh);
  const h = report.data?.accounts[0];
  return (
    <Panel title={h ? h.account.name : tenant} state={report.state}
      description={h ? <><span className="font-mono">{h.account.tenant}</span> · signed up {h.account.signed_up_at ? when(h.account.signed_up_at) : "—"} · first run {h.first_run_at ? when(h.first_run_at) : "—"} · last run {ago(h.last_run_at)}</> : undefined}
      actions={<Button size="sm" variant="outline" onClick={() => onAccount(tenant)}>Open account</Button>}>
      {h && <div className="grid gap-4 text-xs">
        <dl className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
          <Fact label="Runs" value={count(h.runs.total)} detail={`${count(h.runs.completed)} completed · ${count(h.runs.failed)} failed · ${count(h.runs.cancelled)} cancelled${h.runs.open ? ` · ${count(h.runs.open)} open` : ""}`} />
          <Fact label="Completed" value={rate(h)} detail={`${plural(h.active_days, "active day")} · longest failure streak ${count(h.consecutive_failures)}`} />
          <Fact label="Ended on a failed tool" value={count(h.ended_after_tool_failure.runs)} detail={`${count(h.ended_after_tool_failure.failed)} of them failed`} />
          <Fact label="Agents that ever succeeded" value={`${count(h.agents.ever_succeeded)} / ${count(h.agents.listed)}`} detail={`${count(h.agents.with_runs)} ran${h.first_api_run ? ` · first API run ${ago(h.first_api_run.at)}` : " · no API-key run yet"}`} />
          <Fact label="Models" value={count(h.models.length)} detail={h.models.slice(0, 3).map(m => `${m.model} (${count(m.runs)})`).join(", ") || "No runs"} />
          <Fact label="Spend" value={micros(h.spend)} detail={h.sandbox_boot ? `${plural(h.sandbox_boot.boots, "VM boot")} · p50 ${ms(h.sandbox_boot.p50_ms)} · p95 ${ms(h.sandbox_boot.p95_ms)}` : `Boot times: ${report.data?.sandbox_boot.reason ?? "unavailable"}`} />
        </dl>
        <div className="grid gap-4 sm:grid-cols-3">
          <div>
            <h4 className="text-muted-foreground mb-1.5">Failed runs by error code</h4>
            {h.failed_by_code.length ? <ul>{h.failed_by_code.map(c => <li key={c.code} className="flex justify-between gap-3 border-b py-1 last:border-b-0"><span className="font-mono break-all">{c.code}</span><span className="tabular-nums">{count(c.runs)}</span></li>)}</ul>
              : <p className="text-muted-foreground">None.</p>}
          </div>
          <div>
            <h4 className="text-muted-foreground mb-1.5">Tool calls (failed / all)</h4>
            {h.tools.length ? <ul>{h.tools.slice(0, 15).map(t => <li key={t.name} className="flex justify-between gap-3 border-b py-1 last:border-b-0"><span className="font-mono break-all">{t.name}</span><span className="tabular-nums">{count(t.failed)} / {count(t.calls)}</span></li>)}</ul>
              : <p className="text-muted-foreground">No tool calls.</p>}
          </div>
          <div>
            <h4 className="text-muted-foreground mb-1.5">First runs</h4>
            {h.first_runs.length ? <ol>{h.first_runs.map((r, i) => <li key={`${r.at}-${i}`} className="flex justify-between gap-3 border-b py-1 last:border-b-0"><span>{when(r.at)}</span><span className={r.status === "failed" ? "text-destructive" : undefined}>{r.status}{r.error_code ? ` · ${r.error_code}` : ""}</span></li>)}</ol>
              : <p className="text-muted-foreground">No finished run.</p>}
          </div>
        </div>
        {h.agents.truncated && <p className="text-muted-foreground">Only the {count(h.agents.listed)} most recently used agents were read.</p>}
        {h.attention.reasons.length > 0 && <p>Why look: {h.attention.reasons.map(reason => REASONS[reason]).join(" · ")}.</p>}
        <p className="text-muted-foreground">To see what an agent said or ran, use the ops MCP <span className="font-mono">transcript</span> tool: each read is audited.</p>
      </div>}
    </Panel>
  );
}

function Fact({ label, value, detail }: { label: string; value: string; detail?: string }) {
  return <div className="min-w-0"><dt className="text-muted-foreground">{label}</dt><dd className="font-mono text-base tabular-nums">{value}</dd>{detail && <dd className="text-muted-foreground">{detail}</dd>}</div>;
}
