import { Fragment, useEffect, useState, type FormEvent, type ReactNode, type WheelEvent } from "react";
import { ChevronRight, XIcon } from "lucide-react";
import type { AdminAccountAgent, AdminAccountDetail, AdminAuditEntry, AdminBrowserLimitEffect, AdminCapChangeEffect, AdminVmRecovery } from "../../../../shared/ops-types";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { ago, count, fullDay, micros, modelName, opsMutate, opsUrl, plural, usd, useOps, when, type OpsRange } from "@/lib/ops";
import { cn } from "@/lib/utils";
import { ColumnChart, dayColumn, FOCUS } from "./charts";
import { KindBadge, Problem, Stat } from "./parts";

const SIGN_IN = { github: "GitHub", google: "Google", email: "email" } as const;

/**
 * One account, opened from a table: who it is, its credit, its model use in the range, what it connected, and each of
 * its live agents with how it is set up, down to the start of its system prompt.
 */
export function AccountDialog({
  tenant,
  days,
  refresh,
  onClose,
  onMutated,
}: {
  tenant: string | null;
  days: OpsRange;
  refresh: number;
  onClose: () => void;
  onMutated?: () => void;
}) {
  // Kept while the dialog closes, so its content does not vanish mid-animation.
  const [shown, setShown] = useState(tenant);
  if (tenant && tenant !== shown) setShown(tenant);
  const detail = useOps<AdminAccountDetail>(shown ? `/api/account?tenant=${encodeURIComponent(shown)}&days=${days}` : undefined, refresh);
  const data = detail.data?.account.tenant === shown ? detail.data : undefined;
  return (
    <Dialog open={!!tenant} onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent showCloseButton={false} className="max-h-[calc(100dvh-2rem)] gap-0 overflow-y-auto p-0 sm:max-w-3xl">
        <DialogHeader className="bg-popover sticky top-0 z-10 border-b px-5 pt-4 pb-3.5 pr-12">
          {/* In the header, so it stays in reach while the account scrolls under it. */}
          <DialogClose render={<Button variant="ghost" size="icon-sm" className="absolute top-2 right-2" />}>
            <XIcon /><span className="sr-only">Close</span>
          </DialogClose>
          <DialogTitle className="flex flex-wrap items-center gap-2 text-base font-semibold">
            <span className="min-w-0 break-all">{data?.account.name ?? shown}</span>
            {data && <KindBadge kind={data.account.kind} staff={data.account.staff} />}
            {data?.account.deleted && <span className="text-destructive text-xs font-normal">Being erased</span>}
          </DialogTitle>
          <DialogDescription>
            {data ? <Identity data={data} days={days} /> : `Last ${days} days`}
          </DialogDescription>
        </DialogHeader>
        <div className={cn("px-5 py-4 transition-opacity", detail.stale && "opacity-50")}>
          {data ? <Detail data={data} onMutated={onMutated} /> : detail.error ? <Problem error={detail.error} /> : (
            <div className="grid gap-4" aria-busy="true"><Skeleton className="h-16 w-full" /><Skeleton className="h-28 w-full" /><Skeleton className="h-40 w-full" /></div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Identity({ data, days }: { data: AdminAccountDetail; days: number }) {
  const { account } = data;
  const joined = account.signed_up_at ? `Signed up ${fullDay(account.signed_up_at)}${account.sign_in ? ` with ${SIGN_IN[account.sign_in]}` : ""}` : account.kind === "operator" ? "An admin tenant of the runtime (no account row)" : "Made by an operator";
  return <>{joined} · <span className="font-mono">{account.tenant}</span> · figures for the last {days} days</>;
}

function Block({ title, children, className }: { title: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn("min-w-0", className)}>
      <h3 className="text-muted-foreground mb-2 text-xs">{title}</h3>
      {children}
    </section>
  );
}

function Detail({ data, onMutated }: { data: AdminAccountDetail; onMutated?: () => void }) {
  const { account, usage } = data;
  const billing = account.billing === "internal" ? "Internal billing" : account.billing === "none" ? "Not charged" : undefined;
  return (
    <div className="grid gap-6">
      <dl className="bg-card grid grid-cols-2 gap-x-6 gap-y-4 border px-4 py-3.5 sm:grid-cols-4">
        <Stat label="Model responses" value={count(usage.responses)} detail={`${plural(usage.active_days, "active day")}`} />
        <Stat label="Model cost" value={usd(usage.cost)} detail={`${usd(usage.platform_cost)} on our keys`}
          hint="What its model calls, searches and the like cost at provider prices; the part on the platform's own keys is what we paid." />
        <Stat label="Credit left" value={billing ?? micros(account.balance)} detail={billing ? undefined : `${micros(account.purchased)} bought`} />
        <Stat label="Free credit given" value={micros(account.granted)} hint="Starting grants and credit an operator added." />
      </dl>

      <Block title="Model responses per day">
        <ColumnChart height={120} label={`${account.name}'s model responses per day`} series={[{ key: "responses", label: "responses", color: FOCUS }]}
          data={data.daily.map(row => ({ ...dayColumn(row.date, data.range.incomplete_date), values: [row.responses] }))} />
      </Block>

      <div className="grid gap-6 sm:grid-cols-2">
        <Block title="Models it used">
          {usage.models.length ? (
            <ul className="grid text-xs">
              {usage.models.map(model => (
                <li key={model.model} className="flex items-baseline justify-between gap-3 border-b py-1.5 last:border-b-0">
                  <span className="min-w-0 truncate" title={model.model}>{modelName(model.model).name} <span className="text-muted-foreground">{modelName(model.model).via}</span></span>
                  <span className="font-mono whitespace-nowrap tabular-nums">{count(model.responses)} <span className="text-muted-foreground">· {usd(model.cost)}</span></span>
                </li>
              ))}
            </ul>
          ) : <p className="text-muted-foreground text-xs">No model answered it in this range.</p>}
        </Block>
        <Block title="What it set up">
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-xs">
            <dt className="text-muted-foreground">Channels</dt>
            <dd>{data.channels.length ? data.channels.map(channel => `${channel.name || "Unnamed"} (${channel.type})`).join(", ") : "None"}</dd>
            <dt className="text-muted-foreground">Own model keys</dt>
            <dd>{data.provider_keys.length ? data.provider_keys.join(", ") : "None"}</dd>
            <dt className="text-muted-foreground">MCP clients</dt>
            <dd>{data.mcp_clients.length ? data.mcp_clients.join(", ") : "None"}</dd>
            <dt className="text-muted-foreground">Also</dt>
            <dd>{[plural(data.counts.api_keys, "API key"), plural(data.counts.definitions, "definition"), plural(data.counts.repos ?? data.counts.volumes, "repo"), plural(data.counts.schedules, "schedule")]
              .map((text, index) => <Fragment key={text}>{index ? " · " : ""}<span className="whitespace-nowrap">{text}</span></Fragment>)}</dd>
            {account.tier && <>
              <dt className="text-muted-foreground">Tier &amp; tenant cap</dt>
              <dd className="font-mono">{account.tier}{account.monthly_cap_usd ? ` · ${usd(account.monthly_cap_usd)}/mo for the whole tenant${account.funding && !account.funding.capEnforced ? " (alert only)" : ""}` : " · no monthly cap"}</dd>
            </>}
          </dl>
        </Block>
      </div>

      <OperatorControls account={account} onMutated={onMutated} />
      {data.audit && <AuditTrail entries={data.audit} />}
      {account.abuse && <AbuseControls account={account} onMutated={onMutated} />}

      <Block title={<>Agents <span className="font-mono">{count(data.live_agents)}</span> live{data.live_agents > data.agents.length ? `, the ${data.agents.length} most used shown` : ""}</>}>
        {data.agents.length ? (
          <ul className="border">
            {data.agents.map(agent => <AgentRow key={agent.agent} agent={agent} />)}
          </ul>
        ) : <p className="text-muted-foreground text-xs">No live agents.</p>}
      </Block>
    </div>
  );
}

interface AbuseWorkflowRef { instanceId: string; kind: "stop" | "unsuspend"; status: "started" | "joined" | "not_configured" }
interface AbuseWorkflowState {
  status: "running" | "completed" | "completed_with_failures" | "failed" | "not_configured";
  record: { vms: Array<{ vmId: string; lineage: string }>; outcomes: Array<{ vmId: string; lineage: string; ok: boolean; error?: { code: string; message: string } }> | null };
  instance: { error: { message: string } | null } | null;
}

/** Polls an abuse Workflow (account/abuse-workflow) until it finishes, reporting progress; its per-VM outcome. */
async function followAbuseWorkflow(tenantId: string, instanceId: string, progress: (text: string) => void): Promise<AdminVmRecovery[]> {
  const until = Date.now() + 5 * 60_000;
  for (;;) {
    const response = await fetch(opsUrl(`/api/account/abuse-workflow?tenantId=${encodeURIComponent(tenantId)}&instanceId=${encodeURIComponent(instanceId)}`), { credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error(`Could not read the recovery's progress (HTTP ${response.status}).`);
    const state = await response.json() as AbuseWorkflowState;
    if (state.record.outcomes) return state.record.outcomes.map(vm => ({ vmId: vm.vmId, lineage: vm.lineage, resumed: vm.ok, ...(vm.error ? { error: vm.error } : {}) }));
    if (state.status === "failed") throw new Error(`The recovery stopped: ${state.instance?.error?.message ?? "unknown error"}. Unsuspend again to retry it.`);
    if (Date.now() > until) throw new Error("The recovery is still running. Reopen the account to see its outcome.");
    progress(`Resuming ${plural(state.record.vms.length, "held VM")}…`);
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
}

function AbuseControls({ account, onMutated }: { account: AdminAccountDetail["account"]; onMutated?: () => void }) {
  const abuse = account.abuse!;
  const [reason, setReason] = useState("");
  const [recoveryReason, setRecoveryReason] = useState("");
  const [vmId, setVmId] = useState("");
  const [confirmRetire, setConfirmRetire] = useState(false);
  const [quotas, setQuotas] = useState({ vmMinutesPerDay: "", runsPerDay: "", r2Bytes: "" });
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [vmRecovery,setVmRecovery]=useState<AdminVmRecovery[]>([]);
  const apply = async (path: string, body: Record<string, unknown>) => {
    setBusy(true);
    setStatus("");
    try {
      const result=await opsMutate<{vmRecovery?:AdminVmRecovery[];workflow?:AbuseWorkflowRef|null}>(path, { tenantId: account.tenant, ...body });
      if(path==="/api/account/unsuspend") {
        let recovery=result.vmRecovery??[];
        if(result.workflow?.status==="not_configured") { setStatus("VM recovery needs a durable-task engine, which this deployment does not have (DURABLE_TASK_ENGINE)."); return; }
        if(result.workflow) {
          // Held VMs resume in a Workflow, one step each; access returns when it finishes. Show its progress.
          recovery=await followAbuseWorkflow(account.tenant,result.workflow.instanceId,(progress)=>setStatus(progress));
        }
        setVmRecovery(recovery);
        const failures=recovery.filter(vm=>!vm.resumed).length;
        setStatus(failures?`Access restored. ${failures} VM${failures===1?" still needs":"s still need"} recovery.`:"Access restored.");
      } else setStatus("Saved.");
      setReason("");
      setRecoveryReason("");
      setVmId("");
      setConfirmRetire(false);
      setQuotas({ vmMinutesPerDay: "", runsPerDay: "", r2Bytes: "" });
      onMutated?.();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not save abuse controls.");
    } finally { setBusy(false); }
  };
  const raise = (event: FormEvent) => {
    event.preventDefault();
    const values: Record<string, number> = {};
    for (const key of ["vmMinutesPerDay", "runsPerDay", "r2Bytes"] as const) {
      if (!quotas[key].trim()) continue;
      const value = Number(quotas[key]);
      if (!Number.isSafeInteger(value) || value < abuse.quotas[key]) {
        setStatus("Each quota must be a whole number at least as large as the current quota.");
        return;
      }
      values[key] = value;
    }
    if (!Object.keys(values).length) { setStatus("Enter at least one quota to raise."); return; }
    void apply("/api/account/abuse-quota", values);
  };
  return <Block title="Signup and abuse controls">
    <div className="grid gap-3 border p-3.5 text-xs">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5">
        <dt className="text-muted-foreground">Email verification</dt><dd>{abuse.verified === null ? "Not recorded" : abuse.verified ? "Verified" : "Unverified"}{abuse.provider ? ` (${abuse.provider})` : ""}</dd>
        <dt className="text-muted-foreground">Access</dt><dd>{abuse.suspended ? `Suspended${abuse.suspensionKind === "manual" ? " by an operator" : abuse.suspensionKind === "automatic" ? " automatically" : ""}: ${abuse.reason ?? "reason not recorded"}` : "Active"}</dd>
        {abuse.suspended && abuse.suspendedAt ? <><dt className="text-muted-foreground">Suspended at</dt><dd>{new Date(abuse.suspendedAt).toISOString()}</dd></> : null}
        <dt className="text-muted-foreground">Automatic suspension</dt><dd>{abuse.autoSuspendMode === "enforce" ? "Enforce" : "Observe only"}</dd>
        <dt className="text-muted-foreground">New-account quotas</dt><dd>{abuse.eligible ? "Enforced" : abuse.exemption ?? "Not applicable"}</dd>
        <dt className="text-muted-foreground">Usage on {abuse.usage.day} (UTC)</dt>
        <dd>{count(abuse.usage.runs)} / {count(abuse.quotas.runsPerDay)} runs · {count(Math.round(abuse.usage.vmMinutes * 100) / 100)} / {count(abuse.quotas.vmMinutesPerDay)} VM minutes</dd>
        <dt className="text-muted-foreground">Stored R2 bytes</dt><dd>{count(abuse.usage.r2Bytes)} / {count(abuse.quotas.r2Bytes)}</dd>
      </dl>
      {(abuse.suspended || (abuse.recoveryRequiredVms?.length??0)>0 || vmRecovery.some(vm=>!vm.resumed)) && <form className="flex gap-2" onSubmit={event => { event.preventDefault(); void apply("/api/account/unsuspend", { reason }); }}>
        <Input aria-label="Reason for restoring access" placeholder="Reason for restoring access" value={reason} onChange={event => setReason(event.target.value)} required disabled={busy} />
        <Button type="submit" size="sm" variant="outline" disabled={busy || !reason.trim()}>{abuse.suspended?"Unsuspend":"Resume retained VMs"}</Button>
      </form>}
      {(abuse.recoveryRequiredVms?.length??0)>0 && <ul>{abuse.recoveryRequiredVms!.map(vm=><li key={vm.vmId}>{vm.vmId}: {vm.reason}</li>)}</ul>}
      {vmRecovery.length>0 && <ul aria-label="VM recovery results">{vmRecovery.map(vm=><li key={vm.vmId}>{vm.vmId}: {vm.resumed?"Resumed":vm.error?.message??"Recovery failed"}</li>)}</ul>}
      <form className="grid gap-2 border-t pt-3" onSubmit={event => { event.preventDefault(); void apply("/api/account/reset-usage", { reason: recoveryReason }); }}>
        <p>Reset today’s run and VM usage after review. Stored data and byte usage are retained.</p>
        <Input aria-label="Reason for resetting usage" placeholder="Reason for resetting usage" value={recoveryReason} onChange={event => setRecoveryReason(event.target.value)} required disabled={busy} />
        <Button type="submit" size="sm" variant="outline" disabled={busy || !recoveryReason.trim()}>Reset usage</Button>
      </form>
      <form className="grid gap-2 border-t pt-3" onSubmit={event => { event.preventDefault(); void apply("/api/account/force-retire", { vmId, reason: recoveryReason, confirm: true }); }}>
        <Input aria-label="VM to force retire" placeholder="VM ID to force retire" value={vmId} onChange={event => setVmId(event.target.value)} required disabled={busy} />
        <Input aria-label="Reason for retiring VM" placeholder="Reason for retiring VM" value={recoveryReason} onChange={event => setRecoveryReason(event.target.value)} required disabled={busy} />
        <label className="flex items-center gap-2"><input type="checkbox" checked={confirmRetire} onChange={event => setConfirmRetire(event.target.checked)} disabled={busy} />I understand uncheckpointed VM data may be discarded.</label>
        <Button type="submit" size="sm" variant="outline" disabled={busy || !vmId.trim() || !recoveryReason.trim() || !confirmRetire}>Force retire VM</Button>
      </form>
      <form className="grid gap-2 border-t pt-3 sm:grid-cols-3" onSubmit={raise}>
        {([ ["vmMinutesPerDay", "VM minutes per day"], ["runsPerDay", "Runs per day"], ["r2Bytes", "R2 bytes"] ] as const).map(([key, label]) => <label className="grid gap-1" key={key}>
          {label}<Input type="number" min={abuse.quotas[key]} step="1" aria-label={`Raise ${label}`} placeholder={String(abuse.quotas[key])} value={quotas[key]} onChange={event => setQuotas(current => ({ ...current, [key]: event.target.value }))} disabled={busy} />
        </label>)}
        <Button type="submit" size="sm" variant="outline" disabled={busy}>Raise quota</Button>
      </form>
      {status && <p role="status">{status}</p>}
      {abuse.alerts.length > 0 && <details><summary>Abuse-control history</summary><ul className="mt-2 grid gap-1">{abuse.alerts.map(alert => <li key={alert.id}>{when(new Date(alert.at).toISOString())}: {alert.reason}{alert.operator ? ` (${alert.operator})` : ""}</li>)}</ul></details>}
    </div>
  </Block>;
}

/**
 * Credit and limits. The cap is the tenant-wide monthly spend cap: it covers every user of the tenant (for an app
 * tenant, all of the app's end users together), never one person. The 2026-12-01 outage was a $5 cap saved here that
 * went unnoticed until enforcement shipped, so the form shows month-to-date spend and what a cap would refuse, sends
 * only the fields that changed, and asks the server what a funding change would block before saving it. The browser
 * session cap is confirmed the same way: 0, or a cap under the sessions open now, refuses browser work.
 */
function OperatorControls({ account, onMutated }: { account: AdminAccountDetail["account"]; onMutated?: () => void }) {
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const savedCap = account.monthly_cap_usd !== undefined ? String(account.monthly_cap_usd) : "";
  const savedBilling = account.billing_mode ?? "prepaid";
  const savedHard = account.hard_monthly_cap === true;
  const savedBrowser = account.browser_session_limit !== undefined ? String(account.browser_session_limit) : "";
  const [tier, setTier] = useState(account.tier ?? "pro");
  const [monthlyCap, setMonthlyCap] = useState(savedCap);
  const [billingMode, setBillingMode] = useState(savedBilling);
  const [hardCap, setHardCap] = useState(savedHard);
  const [browserLimit, setBrowserLimit] = useState(savedBrowser);
  const [reason, setReason] = useState("");
  const [pending, setPending] = useState<{ payload: Record<string, unknown>; message: string } | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState<"credits" | "limits" | null>(null);
  const [status, setStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  useEffect(() => {
    setTier(account.tier ?? "pro");
    setMonthlyCap(savedCap);
    setBillingMode(savedBilling);
    setHardCap(savedHard);
    setBrowserLimit(savedBrowser);
    setPending(null);
    setAcknowledged(false);
    setStatus(null);
  }, [account.tenant, account.tier, savedCap, savedBilling, savedHard, savedBrowser]);

  const funding = account.funding;
  const internal = billingMode === "internal" || account.configured_first_party === true;

  const submitCredits = async (event: FormEvent) => {
    event.preventDefault();
    const parsed = Number(amount);
    if (!Number.isFinite(parsed) || parsed === 0) {
      setStatus({ kind: "error", text: "Enter a non-zero USD amount (positive to grant, negative to deduct)." });
      return;
    }
    setBusy("credits");
    setStatus(null);
    try {
      const result = await opsMutate<{ balanceUsd: number }>("/api/account/credits", {
        tenantId: account.tenant,
        amountUsd: parsed,
        note: note.trim() || undefined,
      });
      setAmount("");
      setNote("");
      setStatus({ kind: "ok", text: `Updated balance to ${usd(result.balanceUsd)}.` });
      onMutated?.();
    } catch (caught) {
      setStatus({ kind: "error", text: caught instanceof Error ? caught.message : "Could not adjust credits." });
    } finally {
      setBusy(null);
    }
  };

  /** Only what differs from the saved account: editing the tier never rewrites the cap. */
  const changedFields = (): Record<string, unknown> | string => {
    const payload: Record<string, unknown> = {};
    if (tier.trim() && tier.trim() !== (account.tier ?? "pro")) payload.tier = tier.trim();
    if (monthlyCap.trim() !== savedCap) {
      const parsedCap = Number(monthlyCap);
      if (monthlyCap.trim() === "" || !Number.isFinite(parsedCap) || parsedCap < 0) return "Monthly cap must be 0 (no cap) or a positive USD amount.";
      payload.monthlyCapUsd = parsedCap;
    }
    if (billingMode !== savedBilling) payload.billingMode = billingMode;
    if (hardCap !== savedHard) payload.hardMonthlyCap = hardCap;
    if (browserLimit.trim() !== savedBrowser) {
      const parsed = Number(browserLimit);
      if (browserLimit.trim() === "" || !Number.isInteger(parsed) || parsed < 0 || parsed > 1000) return "Browser sessions must be a whole number from 0 to 1000.";
      payload.browserSessionLimit = parsed;
    }
    return payload;
  };

  const save = async (payload: Record<string, unknown>, confirm: boolean) => {
    setBusy("limits");
    setStatus(null);
    try {
      await opsMutate("/api/account", { tenantId: account.tenant, ...payload, ...(reason.trim() ? { reason: reason.trim() } : {}), ...(confirm ? { confirm: true } : {}) }, "PATCH");
      setPending(null);
      setAcknowledged(false);
      setReason("");
      setStatus({ kind: "ok", text: "Saved." });
      onMutated?.();
    } catch (caught) {
      setStatus({ kind: "error", text: caught instanceof Error ? caught.message : "Could not update account." });
    } finally {
      setBusy(null);
    }
  };

  const submitLimits = async (event: FormEvent) => {
    event.preventDefault();
    const payload = changedFields();
    if (typeof payload === "string") { setStatus({ kind: "error", text: payload }); return; }
    if (!Object.keys(payload).length) { setStatus({ kind: "error", text: "Nothing changed." }); return; }
    const guarded = "monthlyCapUsd" in payload || "billingMode" in payload || "hardMonthlyCap" in payload || "browserSessionLimit" in payload;
    if (!guarded) { await save(payload, false); return; }
    setBusy("limits");
    setStatus(null);
    try {
      // Ask what the change would refuse before writing it.
      const preview = await opsMutate<{ effect: AdminCapChangeEffect | null; browserEffect?: AdminBrowserLimitEffect | null }>("/api/account", { tenantId: account.tenant, ...payload, dryRun: true }, "PATCH");
      const blocking = [preview.effect, preview.browserEffect].filter(effect => effect?.requiresConfirmation);
      if (blocking.length) {
        setPending({ payload, message: blocking.map(effect => effect!.message).join(" ") });
        setBusy(null);
        return;
      }
    } catch (caught) {
      setStatus({ kind: "error", text: caught instanceof Error ? caught.message : "Could not check the change." });
      setBusy(null);
      return;
    }
    setBusy(null);
    await save(payload, false);
  };

  const noWheel = (event: WheelEvent<HTMLInputElement>) => event.currentTarget.blur();

  return (
    <Block title="Operator controls">
      <div className="bg-card grid gap-3 border p-3.5 text-xs">
        <form onSubmit={submitCredits} className="grid gap-2">
          <p className="font-medium">Adjust prepaid credit</p>
          <div className="grid gap-2 sm:grid-cols-[7rem_minmax(0,1fr)_auto] sm:items-center">
            <Input
              type="number"
              step="0.01"
              value={amount}
              onChange={e => setAmount(e.target.value)}
              onWheel={noWheel}
              placeholder="+25.00"
              aria-label="Credit adjustment (USD)"
              className="h-8 font-mono text-xs"
              disabled={busy !== null}
            />
            <Input
              type="text"
              value={note}
              onChange={e => setNote(e.target.value)}
              placeholder="Reason (recorded in the audit trail)"
              aria-label="Credit adjustment note"
              className="h-8 text-xs"
              disabled={busy !== null}
            />
            <Button type="submit" variant="outline" size="sm" disabled={busy !== null}>
              {busy === "credits" ? "Applying…" : "Adjust credits"}
            </Button>
          </div>
        </form>

        <form onSubmit={submitLimits} className="grid gap-2 border-t pt-3">
          <p className="font-medium">Billing, tier, tenant-wide monthly cap and browser sessions</p>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
            <dt className="text-muted-foreground">Billing</dt>
            <dd>{account.billing === "internal" ? "Internal: usage is recorded, funding never refuses work" : "Prepaid: work is refused when the balance is spent"}{account.configured_first_party ? " (configured first-party tenant)" : ""}</dd>
            {funding && <>
              {funding.funding && <><dt className="text-muted-foreground">Funds</dt><dd>{funding.funding}</dd></>}
              <dt className="text-muted-foreground">Spend this month</dt>
              <dd className="font-mono">{usd(funding.monthSpendUsd)} · {usd(funding.trailingDailyUsd)}/day over 7 days · {usd(funding.todaySpendUsd)} today</dd>
              <dt className="text-muted-foreground">Cap now</dt>
              <dd>{funding.monthlyCapUsd > 0
                ? `${usd(funding.monthlyCapUsd)} (${funding.capEnforced ? "refuses work when reached" : "alert only"}), ${usd(funding.capHeadroomUsd ?? 0)} left${funding.capHeadroomDays !== null ? `, about ${funding.capHeadroomDays} days` : ""}`
                : "No cap"}</dd>
              {funding.reasons.length > 0 && <><dt className="text-muted-foreground">Attention</dt><dd className={funding.status === "blocked" ? "text-destructive" : undefined}>{funding.reasons.join("; ")}</dd></>}
            </>}
          </dl>
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="grid gap-1">
              Tier
              <Input type="text" value={tier} onChange={e => setTier(e.target.value)} placeholder="pro" aria-label="Tenant tier" className="h-8 font-mono text-xs" disabled={busy !== null} />
            </label>
            <label className="grid gap-1">
              Tenant-wide monthly cap, USD (0 = no cap)
              <Input
                type="number"
                step="1"
                min="0"
                value={monthlyCap}
                onChange={e => { setMonthlyCap(e.target.value); setPending(null); }}
                onWheel={noWheel}
                aria-label="Tenant-wide monthly spend cap (USD)"
                aria-describedby="cap-help"
                className="h-8 font-mono text-xs"
                disabled={busy !== null}
              />
            </label>
            <label className="grid gap-1">
              Billing mode
              <select value={billingMode} onChange={e => { setBillingMode(e.target.value as "prepaid" | "internal"); setPending(null); }}
                className="border-input h-8 rounded-md border bg-transparent px-2 text-xs" aria-label="Billing mode" disabled={busy !== null}>
                <option value="prepaid">Prepaid (customers)</option>
                <option value="internal">Internal (our own products)</option>
              </select>
            </label>
            <label className="grid gap-1">
              Browser sessions open at once, whole tenant (0 refuses all)
              <Input
                type="number"
                step="1"
                min="0"
                max="1000"
                value={browserLimit}
                onChange={e => { setBrowserLimit(e.target.value); setPending(null); }}
                onWheel={noWheel}
                aria-label="Browser session cap"
                aria-describedby="browser-help"
                className="h-8 font-mono text-xs"
                disabled={busy !== null}
              />
              {account.browser_sessions_open !== undefined && <span id="browser-help" className="text-muted-foreground">{plural(account.browser_sessions_open, "session")} open now</span>}
            </label>
            {internal && <label className="flex items-center gap-2 self-end">
              <input type="checkbox" checked={hardCap} onChange={e => { setHardCap(e.target.checked); setPending(null); }} disabled={busy !== null} />
              Cap refuses work when reached (otherwise it only alerts)
            </label>}
          </div>
          <p id="cap-help" className="text-muted-foreground">
            The cap covers all of this tenant's usage together, every user of the app, not a limit per end user. Per-user limits belong to the app.
          </p>
          <Input type="text" value={reason} onChange={e => setReason(e.target.value)} placeholder="Reason (recorded in the audit trail; required to confirm)"
            aria-label="Reason for the change" className="h-8 text-xs" disabled={busy !== null} />
          {pending && (
            <div role="alert" className="border-destructive grid gap-2 border p-2.5">
              <p className="text-destructive">{pending.message}</p>
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={acknowledged} onChange={e => setAcknowledged(e.target.checked)} disabled={busy !== null} />
                I understand what this refuses and want to apply it.
              </label>
              <div className="flex gap-2">
                <Button type="button" variant="destructive" size="sm" disabled={busy !== null || !acknowledged || !reason.trim()}
                  onClick={() => void save(pending.payload, true)}>Apply anyway</Button>
                <Button type="button" variant="outline" size="sm" disabled={busy !== null} onClick={() => { setPending(null); setAcknowledged(false); }}>Cancel</Button>
              </div>
            </div>
          )}
          {!pending && <Button type="submit" variant="outline" size="sm" className="justify-self-start" disabled={busy !== null}>
            {busy === "limits" ? "Checking…" : "Save changes"}
          </Button>}
        </form>
        {status && (
          <p role="status" className={cn("text-xs", status.kind === "error" ? "text-destructive" : "text-muted-foreground")}>
            {status.text}
          </p>
        )}
      </div>
    </Block>
  );
}

/** Who changed this tenant's billing, cap, limits or credit (or read its transcripts), when, what, and why. */
function AuditTrail({ entries }: { entries: AdminAuditEntry[] }) {
  return (
    <Block title="Operator changes and transcript reads">
      {entries.length ? (
        <ul className="grid border text-xs">
          {entries.map((entry, index) => (
            <li key={`${entry.at}-${entry.field}-${index}`} className="grid gap-0.5 border-b px-3 py-2 last:border-b-0">
              {entry.action.startsWith("transcript_")
                ? <span><span className="font-mono">{entry.field}</span>: <span className="font-medium">{entry.new_value}</span></span>
                : <span><span className="font-mono">{entry.field}</span>: {entry.old_value ?? "unset"} → <span className="font-medium">{entry.new_value ?? "unset"}</span></span>}
              <span className="text-muted-foreground">{when(entry.at)} · {entry.actor} · {entry.action.replaceAll("_", " ")}{entry.reason ? ` · ${entry.reason}` : ""}</span>
            </li>
          ))}
        </ul>
      ) : <p className="text-muted-foreground text-xs">No recorded changes. Changes before 2026-12-01 were not recorded.</p>}
    </Block>
  );
}

const BUILTINS: Record<string, string> = {
  web_search: "Web search", x_search: "X search", web_fetch: "Reads web pages", schedule: "Schedules", delegate: "Sub-agents", agents: "Sub-agents", ask_user: "Asks a person",
  generate_image: "Makes images",
};

/** An agent as a row that opens: its model and activity first, then its tools, how it runs, and its system prompt. */
function AgentRow({ agent }: { agent: AdminAccountAgent }) {
  const [open, setOpen] = useState(false);
  const tools = [
    ...agent.builtins.map(name => BUILTINS[name] ?? name.replaceAll("_", " ")),
    ...agent.mcp_servers.map(host => `MCP: ${host}`),
    ...(agent.app_tools ? [`${plural(agent.app_tools, "app tool")}`] : []),
    ...(agent.openapi ? [`${plural(agent.openapi, "OpenAPI spec")}`] : []),
  ];
  const runs = [agent.schedules ? plural(agent.schedules, "schedule") : "", agent.channel ? `answers ${agent.channel}` : ""].filter(Boolean);
  return (
    <li className="border-b last:border-b-0">
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger className="hover:bg-muted/60 grid w-full grid-cols-[1rem_minmax(0,1fr)_auto] items-center gap-x-2 px-3 py-2 text-left text-xs sm:grid-cols-[1rem_minmax(0,1fr)_minmax(0,11rem)_auto]">
          <ChevronRight className={cn("text-muted-foreground size-3.5 transition-transform", open && "rotate-90")} aria-hidden="true" />
          <span className="min-w-0 truncate font-medium" title={agent.agent}>{agent.name}</span>
          <span className="text-muted-foreground hidden min-w-0 truncate sm:block" title={agent.model}>{modelName(agent.model).name}</span>
          <span className="text-muted-foreground font-mono whitespace-nowrap tabular-nums"><span className="text-foreground">{count(agent.responses)}</span> · {ago(agent.last_at)}</span>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="bg-background grid gap-3 border-t px-3 py-3 pl-9 text-xs">
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5">
              <dt className="text-muted-foreground">Model</dt><dd className="font-mono break-all">{agent.model}</dd>
              <dt className="text-muted-foreground">Tools</dt>
              <dd>{tools.length ? tools.join(" · ") : "None"}{agent.code_mode ? " · code mode" : " · code mode off"}</dd>
              <dt className="text-muted-foreground">Runs on</dt><dd>{runs.length ? runs.join(" · ") : "When it is called"}</dd>
              <dt className="text-muted-foreground">Activity</dt>
              <dd>{plural(agent.responses, "response")} · {plural(agent.end_users, "end user")} · last run {agent.last_at ? when(agent.last_at) : "not in this range"}</dd>
              {agent.definition && <><dt className="text-muted-foreground">Made from</dt><dd className="font-mono break-all">{agent.definition}</dd></>}
              <dt className="text-muted-foreground">Agent id</dt><dd className="font-mono break-all">{agent.agent}</dd>
            </dl>
            <div>
              <p className="text-muted-foreground mb-1.5">
                System prompt{agent.system_prompt_length > agent.system_prompt.length && <>: the first {count(agent.system_prompt.length)} of {count(agent.system_prompt_length)} characters</>}
              </p>
              {agent.system_prompt
                ? <pre className="bg-card max-h-64 overflow-auto border p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words">{agent.system_prompt}</pre>
                : <p className="text-muted-foreground">None set.</p>}
            </div>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </li>
  );
}
