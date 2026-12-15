import { recordAdmissionEventSync } from "./admission-events.ts";
import type { AdmissionOrigin } from "../admission-events.ts";
// TenantDO abuse controls: identity, run/storage/VM admission, suspension and the abuse workflows.
// Moved verbatim from the TenantDO class: each function takes the instance as `t` (see ./context.ts).
import type { OAuthAccess } from "../teams.ts";
import type { Tenant } from "./context.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { deliverWebhookMessage } from "../webhooks.ts";
import { QuotaRefusal, TenantAbuseControls, assertNotManuallySuspended, isSuspensionEnforced, type AbuseIdentity, type AbuseQuotas, type AbuseStatus, type AbuseSuspendResult, type AbuseUnsuspendResult, type AbuseWorkflowRef } from "../abuse-controls.ts";
import type { AbuseStopParams, AbuseUnsuspendParams, AbuseVmOutcome, AbuseWorkflowRecord, AbuseWorkflowVm } from "../abuse-workflow-record.ts";
import { durableTask, durableTaskEngine, durableTaskId, isDurableTaskEngine } from "../lib/durable-task.ts";
import { recordCriticalSignal } from "../critical-signal.ts";
import { ApiError, extractApiError } from "../types.ts";
import { mapWithConcurrency } from "../lib/reliable.ts";
import { CONSOLE_ACCOUNTS_DO_NAME, TENANT_ABUSE_JOB, isScanLoginTenantId } from "./shared.ts";
import { ensureConsoleAccountTables, readProfileOrNull, requireProfile, scanLoginAccountStatus } from "./accounts.ts";
import { ensureSql, neverInitialized, scheduleJob } from "./runtime.ts";

export function abuseControls(t: Tenant): TenantAbuseControls {
  ensureSql(t);
  return t.abuseState ??= new TenantAbuseControls(t.ctx.storage, t.env, () => requireProfile(t), t.abuseControlsOptions);
}

export async function ensureAbuseIdentity(t: Tenant): Promise<TenantAbuseControls> {
  const controls=abuseControls(t);
  if(!controls.hasIdentity()) {
    const tenantId = requireProfile(t).id;
    if (isScanLoginTenantId(tenantId) && scanLoginAccountStatus(t) === "active") {
      // Dedicated scan accounts stay out of the signup directory and use normal new-tenant admission.
      controls.configure({ kind: "self_serve", email: null, verified: false, provider: null });
    } else {
      const identity = await getTenantStub(t.env, CONSOLE_ACCOUNTS_DO_NAME).getAbuseRegistration(tenantId);
      if (identity === undefined) throw new Error("Abuse registration temporarily unavailable");
      controls.configure(identity ?? { kind: "operator_made", email: null, verified: false, provider: null });
    }
  }
  controls.expireStorageReservations();
  await scheduleAbuseStorageMaintenance(t, controls);
  return controls;
}

export async function scheduleAbuseStorageMaintenance(t: Tenant, controls:TenantAbuseControls): Promise<void> {
  const next=abuseStorageMaintenanceAt(t, controls);
  if(next!==null) await scheduleJob(t, TENANT_ABUSE_JOB,next);
}

export function abuseStorageMaintenanceAt(t: Tenant, controls:TenantAbuseControls): number|null {
  const expiry=controls.nextStorageReservationExpiry();
  const reconcile=controls.storageReconciliationKeys(1).length>0;
  if(expiry===null && !reconcile) return null;
  return Math.max(Date.now()+1000,Math.min(expiry??Infinity,reconcile?Date.now()+60_000:Infinity));
}

/**
 * Whether this account may run mock/* models on a production runtime: only an operator-made account (created by an
 * operator through the admin API, as the ops account report classifies it), e.g. the production smoke probe.
 */
export async function mockModelsAllowed(t: Tenant): Promise<boolean> {
  if(!readProfileOrNull(t)) return false;
  return (await ensureAbuseIdentity(t)).identityKind()==="operator_made";
}

export async function getAbuseRegistration(t: Tenant, tenantId:string): Promise<AbuseIdentity|null|undefined> {
  ensureConsoleAccountTables(t);
  const row=t.ctx.storage.sql.exec<{kind:string;email:string|null;sign_in:string|null}>("SELECT kind,email,sign_in FROM ops_tenants WHERE tenant_id=?",tenantId).toArray()[0];
  if(!row) return null;
  return {kind:row.kind==="self_serve"?"self_serve":"operator_made",email:row.email,verified:false,provider:row.sign_in==="github"?"github":row.sign_in==="google"?"google":row.sign_in==="email"?"password":null};
}

/** Advances a bounded inventory page. Safe to retry after an interrupted operator request. */
export async function inventoryAbuseStorage(t: Tenant): Promise<{done:boolean;phase:string;objects:number;bytes:number;skipped:number;status:AbuseStatus}> {
  if(t.abuseInventoryStep) return t.abuseInventoryStep;
  const step=inventoryAbuseStorageStep(t);
  t.abuseInventoryStep=step;
  try { return await step; }
  finally { if(t.abuseInventoryStep===step) t.abuseInventoryStep=undefined; }
}

export async function inventoryAbuseStorageStep(t: Tenant): Promise<{done:boolean;phase:string;objects:number;bytes:number;skipped:number;status:AbuseStatus}> {
  const controls=await ensureAbuseIdentity(t);
  const tenantId=requireProfile(t).id;
  type Cursor={phase:"media"|"repos"|"complete";media?:string;repoAfter?:string;lineage?:{phase:"discover"|"objects";after?:string};skipped?:number};
  const state=t.ctx.storage.kv.get<Cursor>("abuse-storage-inventory")??{phase:"media" as const};
  let objects:Array<{key:string;bytes:number}>=[];
  if(state.phase==="media") {
    if(t.env.MEDIA_BUCKET) {
      const page=await t.env.MEDIA_BUCKET.list({cursor:state.media,limit:1000,include:["customMetadata"]});
      objects=page.objects.filter(o=>o.customMetadata?.tenantId===tenantId || o.key.startsWith(`${tenantId}/`) || o.key.startsWith(`skills/${tenantId}/`)).map(o=>({key:o.key,bytes:o.size}));
      if(page.truncated) state.media=page.cursor;
      else { state.phase="repos"; delete state.media; }
    } else state.phase="repos";
  } else if(state.phase==="repos") {
    const repo=t.ctx.storage.sql.exec<{id:string;lineage:string}>("SELECT id,lineage FROM repos WHERE id>? ORDER BY id LIMIT 1",state.repoAfter??"").toArray()[0];
    if(!repo) state.phase="complete";
    else {
      if(!t.env.CAMELFS_LINEAGE_DO) throw new ApiError(503,"storage_inventory_unavailable","Native camelFS binding is required for storage inventory");
      try {
        const result=await t.env.CAMELFS_LINEAGE_DO.getByName(repo.lineage).inventoryAbuseStorage(state.lineage);
        objects=result.objects;
        state.skipped=(state.skipped??0)+(result.skipped??0);
        if(result.done) { state.repoAfter=repo.id; delete state.lineage; }
        else state.lineage=result.cursor;
      } catch(error) {
        if(extractApiError(error)?.status!==404) throw error;
        state.skipped=(state.skipped??0)+1; state.repoAfter=repo.id; delete state.lineage;
      }
    }
  }
  // Data first, cursor second: a lost response repeats a safe, idempotent page.
  t.ctx.storage.transactionSync(()=>{
    controls.preserveStorage(objects,true);
    t.ctx.storage.kv.put("abuse-storage-inventory",state);
  });
  return {done:state.phase==="complete",phase:state.phase,objects:objects.length,bytes:objects.reduce((sum,o)=>sum+o.bytes,0),skipped:state.skipped??0,status:controls.status()};
}

export async function configureAbuseIdentity(t: Tenant, input: AbuseIdentity): Promise<void> {
  // Legacy accounts have registry metadata but no abuse state yet. Read that
  // classification before applying fresh provider proof or changing the registry.
  const controls = input.existingOnly ? await ensureAbuseIdentity(t) : abuseControls(t);
  controls.configure(input);
}

export async function getAbuseStatus(t: Tenant): Promise<AbuseStatus> { return (await ensureAbuseIdentity(t)).status(); }

export async function markAbuseOperator(t: Tenant, kind:"operator"|"operator_made", operator?:string): Promise<AbuseStatus> {
  if(kind!=="operator" && kind!=="operator_made") throw new ApiError(400,"invalid_request","An operator kind is required");
  return (await ensureAbuseIdentity(t)).markOperator(kind,operator);
}

export async function assertAbuseAdmission(t: Tenant): Promise<void> { (await ensureAbuseIdentity(t)).assertAdmission(); }

/** Credential gate for OAuth callers; API keys and agent tokens check inside verification. */
export async function assertAccountAccess(t: Tenant): Promise<void> {
  if (neverInitialized(t)) return;
  assertNotManuallySuspended(t.ctx.storage.sql);
}

export function checkOAuthAccess(t: Tenant, { accountId, issuedAt }: OAuthAccess): boolean {
  if (neverInitialized(t) || !readProfileOrNull(t)) return false;
  const sql = t.ctx.storage.sql;
  assertNotManuallySuspended(sql);
  if (accountId && !sql.exec("SELECT 1 FROM team_members WHERE account_id=? AND role IN ('admin','member')",
    accountId).toArray().length) return false;
  const key = accountId ? `team_grant_cutoff:${accountId}` : "team_legacy_grant_cutoff";
  const cutoff = sql.exec<{ v: string }>("SELECT v FROM tenant_kv WHERE k=?", key).toArray()[0];
  return !cutoff || issuedAt > Number(cutoff.v);
}

/**
 * Whether a connected app's OAuth grant may use the account's stored credentials (a GitHub token named by
 * `githubRepos[].credential`): a team admin's grant may; a member's may not, as a member's API key cannot attach
 * credentials. A grant without an account is from before teams: the founder's (demoting the founder cuts those off).
 */
export function oauthGrantMayUseCredentials(t: Tenant, accountId: string | null): boolean {
  if (neverInitialized(t)) return false;
  ensureSql(t);
  if (!accountId) return true;
  return t.ctx.storage.sql.exec("SELECT 1 FROM team_members WHERE account_id=? AND role='admin'", accountId).toArray().length > 0;
}

// Only wrap the outermost transaction so a rollback cannot erase the event.
export function rethrowQuota(t: Tenant, error: unknown, origin?: AdmissionOrigin, runId?: string, agentId?: string, actor?: string): never {
  if (error instanceof QuotaRefusal) recordAdmissionEventSync(t, { kind: "quota_refused", errorCode: error.code,
    limitValue: error.limitValue, observedValue: error.observedValue, origin, runId, agentId, actor });
  throw error;
}

function withQuotaRecording<T>(t: Tenant, fn: () => T): T {
  try { return fn(); } catch (error) { return rethrowQuota(t, error); }
}

export async function admitAbuseRun(t: Tenant, id: string, origin?: AdmissionOrigin, agentId?: string, actor?: string): Promise<void> {
  try { (await ensureAbuseIdentity(t)).admitRun(id); }
  catch (error) { rethrowQuota(t, error, origin, id, agentId, actor); }
}

export async function admitAbuseStorage(t: Tenant, objects: Array<{key:string;bytes:number}>): Promise<void> {
  const controls = await ensureAbuseIdentity(t);
  withQuotaRecording(t, () => controls.admitStorage(objects));
}

export async function preserveAbuseStorage(t: Tenant, objects:Array<{key:string;bytes:number}>): Promise<void> {
  abuseControls(t).preserveStorage(objects);
}

export async function beginAbuseStorageWrite(t: Tenant, key:string, bytes:number): Promise<string> {
  const controls=await ensureAbuseIdentity(t);
  const token=withQuotaRecording(t, () => controls.beginStorageWrite(key,bytes));
  if(token) await scheduleAbuseStorageMaintenance(t, controls);
  return token;
}

export async function beginAbuseStorageWrites(t: Tenant, objects:Array<{key:string;bytes:number}>): Promise<string[]> {
  const controls=await ensureAbuseIdentity(t);
  if(!controls.status().eligible) return [];
  const tokens=withQuotaRecording(t, () => t.ctx.storage.transactionSync(()=>objects.map(object=>controls.beginStorageWrite(object.key,object.bytes))));
  if(tokens.length) await scheduleAbuseStorageMaintenance(t, controls);
  return tokens;
}

export async function finishAbuseStorageWrites(t: Tenant, tokens:string[]): Promise<void> {
  if(!tokens.length) return;
  const controls=abuseControls(t);
  t.ctx.storage.transactionSync(()=>{ for(const token of tokens) if(token) controls.finishStorageWrite(token); });
}

export async function cancelAbuseStorageWrites(t: Tenant, tokens:string[]): Promise<void> {
  if(!tokens.length) return;
  const controls=abuseControls(t);
  t.ctx.storage.transactionSync(()=>{ for(const token of tokens) if(token) controls.cancelStorageWrite(token); });
}

export async function beginAbuseStorageDelete(t: Tenant, key:string): Promise<string> {
  const controls=await ensureAbuseIdentity(t);
  const token=controls.beginStorageDelete(key);
  if(token) await scheduleAbuseStorageMaintenance(t, controls);
  return token;
}

export async function getAbuseStorageReconciliation(t: Tenant, key:string): Promise<{revision:number;pending:boolean}> {
  return abuseControls(t).storageReconciliation(key);
}

export async function reconcileAbuseStorage(t: Tenant, key:string, revision:number, bytes:number): Promise<boolean> {
  return abuseControls(t).reconcileStorage(key,revision,bytes);
}

export async function finishAbuseStorageWrite(t: Tenant, token:string): Promise<void> {
  if(!token) return;
  abuseControls(t).finishStorageWrite(token);
}

export async function cancelAbuseStorageWrite(t: Tenant, token:string): Promise<void> {
  if(!token) return;
  abuseControls(t).cancelStorageWrite(token);
}

export async function failAbuseStorageWrite(t: Tenant, token:string): Promise<void> {
  if(!token) return;
  abuseControls(t).failStorageWrite(token);
}

export async function resetAbuseUsage(t: Tenant, reason?:string, operator?:string): Promise<AbuseStatus> {
  return (await ensureAbuseIdentity(t)).resetUsage(reason,operator);
}

/**
 * Admits a VM (quotas, suspension). `vmTimeCounted`: the account's VM time counts toward its new-account quota or its
 * anomaly checks, so its idle VMs stop at the short idle timeout (camelfs/lineage-do.ts activeIdleTimeoutFor).
 */
export async function admitAbuseVm(t: Tenant, id: string, lineage: string): Promise<{ vmTimeCounted: boolean }> {
  const controls=await ensureAbuseIdentity(t);
  const deadline=withQuotaRecording(t, () => controls.admitVm(id,lineage));
  const status=controls.status();
  const vmTimeCounted=status.eligible || status.anomalyEligible;
  if(deadline!==null) await scheduleJob(t, TENANT_ABUSE_JOB,deadline);
  return { vmTimeCounted };
}

export async function finishAbuseVm(t: Tenant, id: string, account = true): Promise<void> { abuseControls(t).finishVm(id,account); }

/**
 * Operator suspension: blocks every credential, run and VM start at once, whatever
 * AUTO_SUSPEND_MODE says. Running VMs stop through the alarm's abuse stop, which takes the
 * final checkpoint, exactly as an enforced automatic suspension does.
 */
export async function suspendAbuse(t: Tenant, reason:string, operator?:string): Promise<AbuseSuspendResult> {
  const note=typeof reason==="string"?reason.trim():"";
  if(!note) throw new ApiError(400,"invalid_request","Give a reason for suspending the account");
  const controls=await ensureAbuseIdentity(t);
  controls.suspendManually(note,operator);
  t.autoTopUp.turnOff("suspended",true);
  // Exempt accounts register no VMs at admission. Register every running VM so the alarm stops it.
  let vmLookupFailures=0;
  const namespace=t.env.CAMELFS_LINEAGE_DO;
  const lineages=t.ctx.storage.sql.exec<{lineage:string}>("SELECT DISTINCT lineage FROM repos").toArray();
  if(namespace && lineages.length) {
    const tenantId=requireProfile(t).id;
    const results=await mapWithConcurrency(lineages,6,async ({lineage})=>{
      try {
        return { lineage, vms: await namespace.get(namespace.idFromName(lineage)).listVms({limit:200}), failed: false };
      } catch(error) {
        if(extractApiError(error)?.status===404) return { lineage, vms: [], failed: false };
        console.error(JSON.stringify({event:"tenant_operator_suspend_vm_lookup_failed",tenantId}));
        return { lineage, vms: [], failed: true };
      }
    });
    for(const r of results) {
      if(r.failed) vmLookupFailures++;
      for(const vm of r.vms) if(vm.state==="running") controls.trackVm(vm.vmId,r.lineage);
    }
  }
  const vms=controls.vms();
  const vmsStopping=vms.map(vm=>vm.id);
  // The VMs stop in the Workflow abuse-stop-<tenant>-<event>, each with its final checkpoint; the alarm keeps sampling.
  const workflow=vms.length?await startAbuseStop(t, latestAbuseEventId(t, "operator_suspended")??crypto.randomUUID(),vms.map(vm=>({vmId:vm.id,lineage:vm.lineage}))):null;
  if(vmsStopping.length) await scheduleJob(t, TENANT_ABUSE_JOB,Date.now()+60_000);
  return {...controls.status(),vmsStopping,vmLookupFailures,workflow};
}

/**
 * Operator recovery. The suspension lifts at once when no VM is held; otherwise the Workflow
 * abuse-unsuspend-<tenant>-<n> resumes each held VM in its own step and lifts it at the end (the
 * alarm stops nothing while it runs). A second call while one runs joins it.
 */
export async function unsuspendAbuse(t: Tenant, reason?:string, operator?:string): Promise<AbuseUnsuspendResult> {
  const controls=await ensureAbuseIdentity(t);
  const running=runningAbuseRecovery(t);
  if(running) return {...controls.status(),vmRecovery:[],workflow:abuseWorkflowRef(t, running.instance_id,"unsuspend","joined")};
  const vms=controls.vms().map(vm=>({vmId:vm.id,lineage:vm.lineage}));
  if(!vms.length) return {...controls.unsuspend(reason,operator),vmRecovery:[],workflow:null};
  // No inline fallback: without the Workflow the operator is told, and nothing changes.
  const task=durableTask<AbuseUnsuspendParams>(t.env,"abuse_unsuspend");
  const tenantId=requireProfile(t).id;
  const n=(ensureAbuseWorkflowTable(t).exec<{n:number}>("SELECT COALESCE(MAX(n),0) AS n FROM abuse_workflows WHERE kind='unsuspend'").one().n)+1;
  const instanceId=await durableTaskId("abuse-unsuspend",tenantId,n);
  t.ctx.storage.sql.exec("INSERT INTO abuse_workflows(instance_id,kind,event_id,n,vms_json,reason,operator,started_at) VALUES(?,?,?,?,?,?,?,?)",
    instanceId,"unsuspend",null,n,JSON.stringify(vms),reason??null,operator??null,Date.now());
  const started=await task.start(instanceId,{v:1,tenantId,n,vms});
  return {...controls.status(),vmRecovery:[],workflow:abuseWorkflowRef(t, instanceId,"unsuspend",started.created?"started":"joined")};
}

// ---- Abuse Workflows (abuse-workflows.ts): the steps call these ----

export function ensureAbuseWorkflowTable(t: Tenant): SqlStorage {
  const sql=t.ctx.storage.sql;
  sql.exec(`CREATE TABLE IF NOT EXISTS abuse_workflows(instance_id TEXT PRIMARY KEY, kind TEXT NOT NULL, event_id TEXT, n INTEGER,
      vms_json TEXT NOT NULL, reason TEXT, operator TEXT, started_at INTEGER NOT NULL, finished_at INTEGER, outcomes_json TEXT)`);
  return sql;
}

export function abuseWorkflowRef(t: Tenant, instanceId:string, kind:"stop"|"unsuspend", status:AbuseWorkflowRef["status"]): AbuseWorkflowRef {
  return {instanceId,kind,status,statusPath:`/v2/admin/ops/account/abuse-workflow?tenantId=${encodeURIComponent(requireProfile(t).id)}&instanceId=${encodeURIComponent(instanceId)}`};
}

export function runningAbuseRecovery(t: Tenant): {instance_id:string}|null {
  return ensureAbuseWorkflowTable(t).exec<{instance_id:string}>("SELECT instance_id FROM abuse_workflows WHERE kind='unsuspend' AND finished_at IS NULL ORDER BY started_at DESC LIMIT 1").toArray()[0]??null;
}

export function latestAbuseEventId(t: Tenant, ...kinds:string[]): string|null {
  return t.ctx.storage.sql.exec<{id:string}>(`SELECT id FROM abuse_events WHERE kind IN (${kinds.map(()=>"?").join(",")}) ORDER BY at DESC LIMIT 1`,...kinds).toArray()[0]?.id??null;
}

/**
 * Starts the stop of `vms` for one event, as abuse-stop-<tenant>-<event>. VMs another stop already carries are left
 * to it; VMs of an event whose instance exists without them get an instance of their own (…-<vmId>).
 */
export async function startAbuseStop(t: Tenant, eventId:string, vms:AbuseWorkflowVm[]): Promise<AbuseWorkflowRef|null> {
  const sql=ensureAbuseWorkflowTable(t);
  const tenantId=requireProfile(t).id;
  const covered=new Set<string>();
  for(const row of sql.exec<{vms_json:string}>("SELECT vms_json FROM abuse_workflows WHERE kind='stop' AND finished_at IS NULL").toArray()) {
    for(const vm of JSON.parse(row.vms_json) as AbuseWorkflowVm[]) covered.add(vm.vmId);
  }
  const todo=vms.filter(vm=>!covered.has(vm.vmId));
  if(!todo.length) return null;
  let instanceId=await durableTaskId("abuse-stop",tenantId,eventId);
  if(sql.exec("SELECT 1 FROM abuse_workflows WHERE instance_id=?",instanceId).toArray().length) instanceId=await durableTaskId("abuse-stop",tenantId,eventId,todo.map(vm=>vm.vmId).join("-"));
  const engine=durableTaskEngine(t.env,"abuse_stop");
  if(!isDurableTaskEngine(engine)) {
    // Reported, never stopped inline: the operator sees not_configured and /v2/health/deep names the problem.
    console.error(JSON.stringify({event:"abuse_stop_workflows_not_configured",tenantId,vms:todo.length,engine}));
    return abuseWorkflowRef(t, instanceId,"stop","not_configured");
  }
  sql.exec("INSERT OR IGNORE INTO abuse_workflows(instance_id,kind,event_id,vms_json,started_at) VALUES(?,?,?,?,?)",instanceId,"stop",eventId,JSON.stringify(todo),Date.now());
  const started=await durableTask<AbuseStopParams>(t.env,"abuse_stop").start(instanceId,{v:1,tenantId,eventId,vms:todo});
  return abuseWorkflowRef(t, instanceId,"stop",started.created?"started":"joined");
}

/** Stop step: the VM is stopped with its checkpoint, and no longer held for the tenant. */
export async function abuseWorkflowVmStopped(t: Tenant, vmId:string): Promise<void> {
  (await ensureAbuseIdentity(t)).finishVm(vmId);
}

/** Resume step: the VM runs again; its recovery requirement goes. */
export async function abuseWorkflowVmResumed(t: Tenant, vmId:string): Promise<void> {
  const controls=await ensureAbuseIdentity(t);
  controls.clearVmRecovery(vmId);
}

/** A VM whose step failed for good: an operator resumes or force-retires it (and the alert says so). */
export async function abuseWorkflowVmNeedsRecovery(t: Tenant, vmId:string, reason:string): Promise<void> {
  (await ensureAbuseIdentity(t)).requireVmRecovery(vmId,reason);
}

/**
 * The last step: records the outcome, lifts the suspension of a recovery, and sends the ops alert (retried by the
 * alarm if it cannot be sent now). Idempotent: a retried step finds it finished.
 */
export async function abuseWorkflowFinished(t: Tenant, instanceId:string, outcomes:AbuseVmOutcome[]): Promise<void> {
  const sql=ensureAbuseWorkflowTable(t);
  const row=sql.exec<{kind:string;reason:string|null;operator:string|null;finished_at:number|null}>("SELECT kind,reason,operator,finished_at FROM abuse_workflows WHERE instance_id=?",instanceId).toArray()[0];
  if(!row || row.finished_at!==null) return;
  const controls=await ensureAbuseIdentity(t);
  const failed=outcomes.filter(vm=>!vm.ok);
  t.ctx.storage.transactionSync(()=>{
    sql.exec("UPDATE abuse_workflows SET finished_at=?,outcomes_json=? WHERE instance_id=?",Date.now(),JSON.stringify(outcomes),instanceId);
    if(row.kind==="unsuspend") controls.unsuspend(row.reason??undefined,row.operator??undefined);
    const summary=`${row.kind==="stop"?"Stopped":"Resumed"} ${outcomes.length-failed.length} of ${outcomes.length} VMs (${instanceId})`+
      (failed.length?`; needs recovery: ${failed.map(vm=>`${vm.vmId} (${vm.error?.message??"failed"})`).join(", ")}`:"");
    sql.exec("INSERT INTO abuse_events(id,at,kind,reason,operator) VALUES(?,?,?,?,?)",crypto.randomUUID(),Date.now(),
      row.kind==="stop"?"vms_stopped":"vms_resumed",summary.slice(0,1000),row.operator);
  });
  // Earliest wins: the alarm delivers what could not be sent now, and rechecks failed VMs a minute out.
  await deliverAbuseAlerts(t);
  await scheduleJob(t, TENANT_ABUSE_JOB,Date.now()+(failed.length?60_000:1_000));
}

/** One abuse Workflow's record (ops status tool and console), or null. */
export async function getAbuseWorkflow(t: Tenant, instanceId:string): Promise<AbuseWorkflowRecord|null> {
  const row=ensureAbuseWorkflowTable(t).exec<{instance_id:string;kind:string;event_id:string|null;vms_json:string;started_at:number;finished_at:number|null;outcomes_json:string|null}>(
    "SELECT instance_id,kind,event_id,vms_json,started_at,finished_at,outcomes_json FROM abuse_workflows WHERE instance_id=?",instanceId).toArray()[0];
  if(!row) return null;
  return {
    instanceId:row.instance_id, kind:row.kind==="unsuspend"?"unsuspend":"stop", eventId:row.event_id,
    vms:JSON.parse(row.vms_json) as AbuseWorkflowVm[], startedAt:row.started_at, finishedAt:row.finished_at,
    outcomes:row.outcomes_json?JSON.parse(row.outcomes_json) as AbuseVmOutcome[]:null,
    engine:durableTaskEngine(t.env,row.kind==="unsuspend"?"abuse_unsuspend":"abuse_stop"),
  };
}

/** The ops alerts of abuse events not yet delivered (OPS_ABUSE_ALERT_TENANT_ID). Returns whether any remain. */
export async function deliverAbuseAlerts(t: Tenant): Promise<boolean> {
  t.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS abuse_alert_deliveries(id TEXT PRIMARY KEY)");
  if(!t.env.OPS_ABUSE_ALERT_TENANT_ID) return false;
  const kinds="('suspended','would_suspend','vm_recovery_required','vms_stopped','vms_resumed')";
  const pending=t.ctx.storage.sql.exec<{id:string;at:number;kind:string;reason:string}>(`SELECT id,at,kind,reason FROM abuse_events WHERE kind IN ${kinds} AND id NOT IN (SELECT id FROM abuse_alert_deliveries)`).toArray();
  if(!pending.length) return false;
  const tenantId=requireProfile(t).id;
  const types:Record<string,string>={would_suspend:"tenant.suspension_detected",vm_recovery_required:"tenant.vm_recovery_required",vms_stopped:"tenant.vms_stopped",vms_resumed:"tenant.vms_resumed",suspended:"tenant.suspended"};
  let anyFailed=false;
  for(const event of pending) {
    try {
      const message={kind:"webhook" as const,tenantId:t.env.OPS_ABUSE_ALERT_TENANT_ID,eventType:types[event.kind]??"tenant.suspended",eventId:event.id,createdAt:event.at,payload:{tenantId,reason:event.reason}};
      if(t.env.EVENTS_QUEUE) await t.env.EVENTS_QUEUE.send(message);
      else await deliverWebhookMessage(t.env,message,true);
      t.ctx.storage.sql.exec("INSERT OR IGNORE INTO abuse_alert_deliveries(id) VALUES(?)",event.id);
    } catch {
      anyFailed=true;
      console.error(JSON.stringify({event:"abuse_alert_delivery_failed",tenantId}));
      recordCriticalSignal(t.env.ANALYTICS,"abuse_alert_delivery_failed",{tenantId,detail:`${event.kind} ${event.id}`});
    }
  }
  return anyFailed;
}

export async function forceRetireAbuseVm(t: Tenant, vmId:string, reason:string, operator?:string): Promise<AbuseStatus> {
  const controls=await ensureAbuseIdentity(t);
  const vm=controls.vms().find(candidate=>candidate.id===vmId);
  if(!vm) throw new ApiError(404,"not_found","No tracked VM with this ID belongs to the tenant");
  const namespace=t.env.CAMELFS_LINEAGE_DO;
  if(!namespace) throw new ApiError(503,"camelfs_not_configured","VM control is unavailable");
  await namespace.get(namespace.idFromName(vm.lineage)).forceRetireVm(vmId);
  controls.finishVm(vmId);
  t.ctx.storage.sql.exec("INSERT INTO abuse_events(id,at,kind,reason,operator) VALUES(?,?,?,?,?)",crypto.randomUUID(),Date.now(),"vm_force_retired",`${vmId}: ${reason}`,operator??null);
  return controls.status();
}

export async function raiseAbuseQuota(t: Tenant, input:Partial<AbuseQuotas>, operator?:string): Promise<AbuseStatus> {
  return (await ensureAbuseIdentity(t)).raiseQuota(input,operator);
}

/** The abuse maintenance job: checks tracked VMs, reconciles storage, delivers alerts. Returns when it is due next. */
export async function abuseAlarm(t: Tenant): Promise<number|null> {
  // A recovery Workflow is resuming VMs: stop nothing under it.
  try { if(readProfileOrNull(t) && runningAbuseRecovery(t)) return Date.now()+5_000; } catch {}
  let controls:TenantAbuseControls;
  try {
    ensureSql(t);
    if (scanLoginAccountStatus(t) === "removed") return null;
    controls=await ensureAbuseIdentity(t);
  }
  catch {
    console.warn({event:"abuse_alarm_unavailable"});
    return Date.now()+60_000;
  }
  const toStop:Array<AbuseWorkflowVm&{suspended:boolean}>=[];
  const namespace=t.env.CAMELFS_LINEAGE_DO;
  if(namespace) for(const vm of controls.vms()) {
    try {
      const lineage=namespace.get(namespace.idFromName(vm.lineage));
      // Funding and operator/staff exemptions disable both controls. Quota
      // flags and account age alone must not disable anomaly observation.
      let status=controls.status();
      if(!status.eligible && !status.anomalyEligible && !isSuspensionEnforced(status)) {
        await lineage.resumeVmAfterAbuse(vm.id);
        controls.finishVm(vm.id,false);
        continue;
      }
      let sample: {stopped:boolean;egressBytes?:number;recoveryRequired?:boolean}|undefined;
      let probeError:unknown;
      try {
        sample=status.autoSuspendMode === "log" && !isSuspensionEnforced(status)
          ? await lineage.getVmAbuseObservation(vm.id)
          : await lineage.getVmAbuseStats(vm.id);
      } catch(error) { probeError=error; }
      // A recovery started while this probe was out: stop nothing under it.
      if(runningAbuseRecovery(t)) return Date.now()+5_000;
      // Remove a confirmed lost VM before computing elapsed usage or anomalies. The
      // unobserved interval may include downtime and must not trigger suspension.
      if(sample?.stopped) { controls.finishVm(vm.id,false); continue; }
      if(sample?.recoveryRequired) {
        controls.requireVmRecovery(vm.id,"The VM checkpoint could not be completed. Resume or force-retire this VM.");
        continue;
      }
      status=controls.status();
      if(!status.eligible && !status.anomalyEligible && !isSuspensionEnforced(status)) { await lineage.resumeVmAfterAbuse(vm.id); controls.finishVm(vm.id,false); continue; }
      if(sample) status=controls.sampleVm(vm.id,sample.egressBytes);
      const suspensionEnforced=isSuspensionEnforced(status);
      let stop=suspensionEnforced || (status.eligible && status.usage.vmMinutes>=status.quotas.vmMinutesPerDay);
      if(!stop) {
        try { withQuotaRecording(t, () => controls.admitVm(vm.id,vm.lineage)); }
        catch(error) {
          if(error instanceof ApiError && error.code==="new_tenant_vm_quota") stop=true;
          else throw error;
        }
      }
      // A broken stats endpoint must not prevent an already required stop, but
      // an unobserved VM never supplies evidence for automatic suspension.
      if(!sample && !stop) throw probeError;
      // The stop itself (final checkpoint, then release) is a Workflow step, per event (below).
      if(stop) toStop.push({vmId:vm.id,lineage:vm.lineage,suspended:suspensionEnforced});
    } catch(error) {
      const api=extractApiError(error);
      if(api?.code==="vm_recovery_required") controls.requireVmRecovery(vm.id,api.message);
      // Keep the durable VM row and retry; an unavailable container must not escape enforcement.
      console.error(JSON.stringify({event:"tenant_abuse_vm_check_failed",tenantId:requireProfile(t).id,vmId:vm.id}));
    }
  }
  const reconcileTargets=controls.storageReconciliationKeys().flatMap(key=>{
    const bucket=key.startsWith("objects/")?t.env.CAMELFS_BUCKET:t.env.MEDIA_BUCKET;
    if(!bucket) return [];
    const snapshot=controls.storageReconciliation(key);
    return snapshot.pending?[]:[{key,bucket,snapshot}];
  });
  await mapWithConcurrency(reconcileTargets,6,async ({key,bucket,snapshot})=>{
    try {
      const object=await bucket.head(key);
      controls.reconcileStorage(key,snapshot.revision,object?.size??0);
    } catch { console.warn({event:"abuse_expired_write_reconciliation_failed",tenantId:requireProfile(t).id}); }
  });
  if(toStop.length && runningAbuseRecovery(t)) return Date.now()+5_000;
  // One stop per event: the suspension's, else today's quota stop.
  const suspendedVms=toStop.filter(vm=>vm.suspended).map(({vmId,lineage})=>({vmId,lineage}));
  const quotaVms=toStop.filter(vm=>!vm.suspended).map(({vmId,lineage})=>({vmId,lineage}));
  try {
    if(suspendedVms.length) await startAbuseStop(t, latestAbuseEventId(t, "suspended","operator_suspended")??`suspension-${new Date().toISOString().slice(0,10)}`,suspendedVms);
    if(quotaVms.length) await startAbuseStop(t, `vm-quota-${new Date().toISOString().slice(0,10)}`,quotaVms);
  } catch(error) {
    console.error(JSON.stringify({event:"abuse_stop_start_failed",tenantId:requireProfile(t).id,error:error instanceof Error?error.message.slice(0,300):String(error)}));
  }
  const pendingAlerts=await deliverAbuseAlerts(t);
  const activeVms=controls.vms();
  let next=abuseStorageMaintenanceAt(t, controls);
  if(activeVms.length || pendingAlerts) {
    const deadlines=activeVms.map(vm=>vm.reserved_until).filter(at=>at>Date.now());
    const check=Math.min(Date.now()+60_000,...deadlines);
    next=next===null?check:Math.min(next,check);
  }
  return next;
}
