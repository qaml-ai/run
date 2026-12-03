import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { TenantState } from "./runtime.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { deliverWebhookMessage } from "../webhooks.ts";
import { TenantAbuseControls, assertNotManuallySuspendedEffect, isSuspensionEnforced, type AbuseIdentity, type AbuseQuotas, type AbuseStatus, type AbuseSuspendResult, type AbuseUnsuspendResult, type AbuseWorkflowRef } from "../abuse-controls.ts";
import { ABUSE_WORKFLOW_VERSION, type AbuseStopParams, type AbuseUnsuspendParams, type AbuseVmOutcome, type AbuseWorkflowRecord, type AbuseWorkflowVm } from "../abuse-workflow-record.ts";
import { durableTask, durableTaskEngine, durableTaskId, isDurableTaskEngine } from "../lib/durable-task.ts";
import { recordCriticalSignal } from "../critical-signal.ts";
import { ApiError, extractApiError } from "../types.ts";
import { requireProfile, readProfileOrNull } from "./profile.ts";
import { CONSOLE_ACCOUNTS_DO_NAME, isScanLoginTenantId, scanLoginAccountStatus, ensureConsoleAccountTables } from "./console-auth.ts";
import { TENANT_ABUSE_JOB, scheduleJob } from "./alarms.ts";
import { ensureSql, neverInitialized } from "./schema.ts";
import { DoSqlite } from "../effect/do-sqlite.ts";
import { BadRequestError, NotFoundError, ServiceUnavailableError } from "../effect/errors.ts";

export function abuseControls(runtime: TenantState): TenantAbuseControls {
  ensureSql(runtime);
  return runtime.abuseState ??= new TenantAbuseControls(runtime.ctx.storage, runtime.env, () => requireProfile(runtime));
}

export async function ensureAbuseIdentity(runtime: TenantState):Promise<TenantAbuseControls> {
  const controls=abuseControls(runtime);
  if(!controls.hasIdentity()) {
    const tenantId = requireProfile(runtime).id;
    if (isScanLoginTenantId(tenantId) && scanLoginAccountStatus(runtime) === "active") {
      // Dedicated scan accounts stay out of the signup directory and use normal new-tenant admission.
      controls.configure({ kind: "self_serve", email: null, verified: false, provider: null });
    } else {
      const identity = await getTenantStub(runtime.env, CONSOLE_ACCOUNTS_DO_NAME).getAbuseRegistration(tenantId);
      if (identity === undefined) throw new Error("Abuse registration temporarily unavailable");
      controls.configure(identity ?? { kind: "operator_made", email: null, verified: false, provider: null });
    }
  }
  controls.expireStorageReservations();
  await scheduleAbuseStorageMaintenance(runtime, controls);
  return controls;
}

async function scheduleAbuseStorageMaintenance(runtime: TenantState, controls:TenantAbuseControls):Promise<void> {
  const next=abuseStorageMaintenanceAt(runtime, controls);
  if(next!==null) await scheduleJob(runtime, TENANT_ABUSE_JOB,next);
}

function abuseStorageMaintenanceAt(runtime: TenantState, controls:TenantAbuseControls):number|null {
  const expiry=controls.nextStorageReservationExpiry();
  const reconcile=controls.storageReconciliationKeys(1).length>0;
  if(expiry===null && !reconcile) return null;
  return Math.max(runtime.now()+1000,Math.min(expiry??Infinity,reconcile?runtime.now()+60_000:Infinity));
}

/**
 * Whether this account may run mock/* models on a production runtime: only an operator-made account (created by an
 * operator through the admin API, as the ops account report classifies it), e.g. the production smoke probe.
 */
export async function mockModelsAllowed(runtime: TenantState):Promise<boolean> {
  if(!readProfileOrNull(runtime)) return false;
  return (await ensureAbuseIdentity(runtime)).identityKind()==="operator_made";
}

const registrationRow = Schema.Struct({ kind: Schema.String, email: Schema.NullOr(Schema.String), sign_in: Schema.NullOr(Schema.String) });

const readRegistration = Effect.fn("TenantAbuse.readRegistration")(function*(tenantId: string) {
  const sqlite = yield* DoSqlite;
  const [row] = yield* sqlite.queryDecoded(registrationRow, "SELECT kind,email,sign_in FROM ops_tenants WHERE tenant_id=?", tenantId);
  if (!row) return null;
  const identity: AbuseIdentity = {
    kind: row.kind === "self_serve" ? "self_serve" : "operator_made",
    email: row.email,
    verified: false,
    provider: row.sign_in === "github" || row.sign_in === "google" ? row.sign_in : row.sign_in === "email" ? "password" : null,
  };
  return identity;
});

export async function getAbuseRegistration(runtime: TenantState, tenantId:string):Promise<AbuseIdentity|null|undefined> {
  ensureConsoleAccountTables(runtime);
  return runtime.runSync(readRegistration(tenantId));
}

/** Advances a bounded inventory page. Safe to retry after an interrupted operator request. */
export async function inventoryAbuseStorage(runtime: TenantState):Promise<{done:boolean;phase:string;objects:number;bytes:number;skipped:number;status:AbuseStatus}> {
  if(runtime.abuseInventoryStep) return runtime.abuseInventoryStep;
  const step=inventoryAbuseStorageStep(runtime);
  runtime.abuseInventoryStep=step;
  try { return await step; }
  finally { if(runtime.abuseInventoryStep===step) runtime.abuseInventoryStep=undefined; }
}

async function inventoryAbuseStorageStep(runtime: TenantState):Promise<{done:boolean;phase:string;objects:number;bytes:number;skipped:number;status:AbuseStatus}> {
  const controls=await ensureAbuseIdentity(runtime);
  const tenantId=requireProfile(runtime).id;
  type Cursor={phase:"media"|"repos"|"complete";media?:string;repoAfter?:string;lineage?:{phase:"discover"|"objects";after?:string};skipped?:number};
  const state=runtime.ctx.storage.kv.get<Cursor>("abuse-storage-inventory")??{phase:"media" as const};
  let objects:Array<{key:string;bytes:number}>=[];
  if(state.phase==="media") {
    if(runtime.env.MEDIA_BUCKET) {
      const page=await runtime.env.MEDIA_BUCKET.list({cursor:state.media,limit:1000,include:["customMetadata"]});
      objects=page.objects.filter(o=>o.customMetadata?.tenantId===tenantId || o.key.startsWith(`${tenantId}/`) || o.key.startsWith(`skills/${tenantId}/`)).map(o=>({key:o.key,bytes:o.size}));
      if(page.truncated) state.media=page.cursor;
      else { state.phase="repos"; delete state.media; }
    } else state.phase="repos";
  } else if(state.phase==="repos") {
    const repo=runtime.sql.exec<{id:string;lineage:string}>("SELECT id,lineage FROM repos WHERE id>? ORDER BY id LIMIT 1",state.repoAfter??"").toArray()[0];
    if(!repo) state.phase="complete";
    else {
      if(!runtime.env.CAMELFS_LINEAGE_DO) throw new ServiceUnavailableError({ code: "storage_inventory_unavailable", message: "Native camelFS binding is required for storage inventory" });
      try {
        const result=await runtime.env.CAMELFS_LINEAGE_DO.getByName(repo.lineage).inventoryAbuseStorage(state.lineage);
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
  runtime.transactionSync(()=>{
    controls.preserveStorage(objects,true);
    runtime.ctx.storage.kv.put("abuse-storage-inventory",state);
  });
  return {done:state.phase==="complete",phase:state.phase,objects:objects.length,bytes:objects.reduce((sum,o)=>sum+o.bytes,0),skipped:state.skipped??0,status:controls.status()};
}

export async function configureAbuseIdentity(runtime: TenantState, input: AbuseIdentity): Promise<void> {
  // Legacy accounts have registry metadata but no abuse state yet. Read that
  // classification before applying fresh provider proof or changing the registry.
  const controls = input.existingOnly ? await ensureAbuseIdentity(runtime) : abuseControls(runtime);
  controls.configure(input);
}

export async function getAbuseStatus(runtime: TenantState): Promise<AbuseStatus> { return (await ensureAbuseIdentity(runtime)).status(); }

export async function markAbuseOperator(runtime: TenantState, kind:"operator"|"operator_made",operator?:string):Promise<AbuseStatus> {
  if(kind!=="operator" && kind!=="operator_made") throw new BadRequestError({ code: "invalid_request", message: "An operator kind is required" });
  return (await ensureAbuseIdentity(runtime)).markOperator(kind,operator);
}

export async function assertAbuseAdmission(runtime: TenantState): Promise<void> { (await ensureAbuseIdentity(runtime)).assertAdmission(); }

/** Credential gate for OAuth callers; API keys and agent tokens check inside verification. */
export async function assertAccountAccess(runtime: TenantState): Promise<void> {
  if (neverInitialized(runtime)) return;
  runtime.runSync(assertNotManuallySuspendedEffect());
}

export async function admitAbuseRun(runtime: TenantState, id: string): Promise<void> { (await ensureAbuseIdentity(runtime)).admitRun(id); }

export async function admitAbuseStorage(runtime: TenantState, objects: Array<{key:string;bytes:number}>): Promise<void> {
  (await ensureAbuseIdentity(runtime)).admitStorage(objects);
}

export async function preserveAbuseStorage(runtime: TenantState, objects:Array<{key:string;bytes:number}>):Promise<void> {
  abuseControls(runtime).preserveStorage(objects);
}

export async function beginAbuseStorageWrite(runtime: TenantState, key:string,bytes:number):Promise<string> {
  const controls=await ensureAbuseIdentity(runtime);
  const token=controls.beginStorageWrite(key,bytes);
  if(token) await scheduleAbuseStorageMaintenance(runtime, controls);
  return token;
}

export async function beginAbuseStorageWrites(runtime: TenantState, objects:Array<{key:string;bytes:number}>):Promise<string[]> {
  const controls=await ensureAbuseIdentity(runtime);
  if(!controls.status().eligible) return [];
  const tokens=runtime.transactionSync(()=>objects.map(object=>controls.beginStorageWrite(object.key,object.bytes)));
  if(tokens.length) await scheduleAbuseStorageMaintenance(runtime, controls);
  return tokens;
}

export async function finishAbuseStorageWrites(runtime: TenantState, tokens:string[]):Promise<void> {
  if(!tokens.length) return;
  const controls=abuseControls(runtime);
  runtime.transactionSync(()=>{ for(const token of tokens) if(token) controls.finishStorageWrite(token); });
}

export async function cancelAbuseStorageWrites(runtime: TenantState, tokens:string[]):Promise<void> {
  if(!tokens.length) return;
  const controls=abuseControls(runtime);
  runtime.transactionSync(()=>{ for(const token of tokens) if(token) controls.cancelStorageWrite(token); });
}

export async function beginAbuseStorageDelete(runtime: TenantState, key:string):Promise<string> {
  const controls=await ensureAbuseIdentity(runtime);
  const token=controls.beginStorageDelete(key);
  if(token) await scheduleAbuseStorageMaintenance(runtime, controls);
  return token;
}

export async function getAbuseStorageReconciliation(runtime: TenantState, key:string):Promise<{revision:number;pending:boolean}> {
  return abuseControls(runtime).storageReconciliation(key);
}

export async function reconcileAbuseStorage(runtime: TenantState, key:string,revision:number,bytes:number):Promise<boolean> {
  return abuseControls(runtime).reconcileStorage(key,revision,bytes);
}

export async function finishAbuseStorageWrite(runtime: TenantState, token:string):Promise<void> {
  if(!token) return;
  abuseControls(runtime).finishStorageWrite(token);
}

export async function cancelAbuseStorageWrite(runtime: TenantState, token:string):Promise<void> {
  if(!token) return;
  abuseControls(runtime).cancelStorageWrite(token);
}

export async function failAbuseStorageWrite(runtime: TenantState, token:string):Promise<void> {
  if(!token) return;
  abuseControls(runtime).failStorageWrite(token);
}

export async function recordAbuseStorageSize(runtime: TenantState, key:string,bytes:number):Promise<void> {
  abuseControls(runtime).recordStorageSize(key,bytes);
}

export async function resetAbuseUsage(runtime: TenantState, reason?:string,operator?:string):Promise<AbuseStatus> {
  return (await ensureAbuseIdentity(runtime)).resetUsage(reason,operator);
}

export async function admitAbuseVm(runtime: TenantState, id: string, lineage: string): Promise<void> {
  const deadline=(await ensureAbuseIdentity(runtime)).admitVm(id,lineage);
  if(deadline===null) return;
  await scheduleJob(runtime, TENANT_ABUSE_JOB,deadline);
}

export async function finishAbuseVm(runtime: TenantState, id: string, account = true): Promise<void> { abuseControls(runtime).finishVm(id,account); }

export async function sampleAbuseVm(runtime: TenantState, id:string,egressBytes?:number):Promise<AbuseStatus> {
  return (await ensureAbuseIdentity(runtime)).sampleVm(id,egressBytes);
}

/**
 * Operator suspension: blocks every credential, run and VM start at once, whatever
 * AUTO_SUSPEND_MODE says. Running VMs stop through the alarm's abuse stop, which takes the
 * final checkpoint, exactly as an enforced automatic suspension does.
 */
export async function suspendAbuse(runtime: TenantState, reason:string,operator?:string):Promise<AbuseSuspendResult> {
  const note=typeof reason==="string"?reason.trim():"";
  if(!note) throw new BadRequestError({ code: "invalid_request", message: "Give a reason for suspending the account" });
  const controls=await ensureAbuseIdentity(runtime);
  controls.suspendManually(note,operator);
  runtime.autoTopUp.turnOff("suspended",true);
  // Exempt accounts register no VMs at admission. Register every running VM so the alarm stops it.
  let vmLookupFailures=0;
  const namespace=runtime.env.CAMELFS_LINEAGE_DO;
  const lineages=runtime.sql.exec<{lineage:string}>("SELECT DISTINCT lineage FROM repos").toArray();
  if(namespace) for(const {lineage} of lineages) {
    try {
      for(const vm of await namespace.get(namespace.idFromName(lineage)).listVms({limit:200})) {
        if(vm.state==="running") controls.trackVm(vm.vmId,lineage);
      }
    } catch(error) {
      if(extractApiError(error)?.status===404) continue;
      vmLookupFailures++;
      console.error(JSON.stringify({event:"tenant_operator_suspend_vm_lookup_failed",tenantId:requireProfile(runtime).id}));
    }
  }
  const vms=controls.vms();
  const vmsStopping=vms.map(vm=>vm.id);
  // The VMs stop in the Workflow abuse-stop-<tenant>-<event>, each with its final checkpoint; the alarm keeps sampling.
  const workflow=vms.length?await startAbuseStop(runtime, latestAbuseEventId(runtime, "operator_suspended")??crypto.randomUUID(),vms.map(vm=>({vmId:vm.id,lineage:vm.lineage}))):null;
  if(vmsStopping.length) await scheduleJob(runtime, TENANT_ABUSE_JOB,runtime.now()+60_000);
  return {...controls.status(),vmsStopping,vmLookupFailures,workflow};
}

/**
 * Operator recovery. The suspension lifts at once when no VM is held; otherwise the Workflow
 * abuse-unsuspend-<tenant>-<n> resumes each held VM in its own step and lifts it at the end (the
 * alarm stops nothing while it runs). A second call while one runs joins it.
 */
export async function unsuspendAbuse(runtime: TenantState, reason?:string,operator?:string):Promise<AbuseUnsuspendResult> {
  const controls=await ensureAbuseIdentity(runtime);
  const running=runningAbuseRecovery(runtime);
  if(running) return {...controls.status(),vmRecovery:[],workflow:abuseWorkflowRef(runtime, running.instance_id,"unsuspend","joined")};
  const vms=controls.vms().map(vm=>({vmId:vm.id,lineage:vm.lineage}));
  if(!vms.length) return {...controls.unsuspend(reason,operator),vmRecovery:[],workflow:null};
  // No inline fallback: without the Workflow the operator is told, and nothing changes.
  const task=durableTask<AbuseUnsuspendParams>(runtime.env,"abuse_unsuspend");
  const tenantId=requireProfile(runtime).id;
  const n = runtime.runSync(nextRecoveryNumber());
  const instanceId=await durableTaskId("abuse-unsuspend",tenantId,n);
  runtime.sql.exec("INSERT INTO abuse_workflows(instance_id,kind,event_id,n,vms_json,reason,operator,started_at) VALUES(?,?,?,?,?,?,?,?)",
    instanceId,"unsuspend",null,n,JSON.stringify(vms),reason??null,operator??null,runtime.now());
  const started=await task.start(instanceId,{v:1,tenantId,n,vms});
  return {...controls.status(),vmRecovery:[],workflow:abuseWorkflowRef(runtime, instanceId,"unsuspend",started.created?"started":"joined")};
}

// ---- Abuse Workflows (abuse-workflows.ts): the steps call these ----

/** The abuse Workflow steps this code runs; the Workflow asks first (deferred updates). */
export async function abuseWorkflowSupport(runtime: TenantState):Promise<{version:number}> { return {version:ABUSE_WORKFLOW_VERSION}; }

const ensureAbuseWorkflowTable = Effect.fn("TenantAbuse.ensureWorkflowTable")(function*() {
  const sqlite = yield* DoSqlite;
  yield* sqlite.exec(`CREATE TABLE IF NOT EXISTS abuse_workflows(instance_id TEXT PRIMARY KEY, kind TEXT NOT NULL, event_id TEXT, n INTEGER,
    vms_json TEXT NOT NULL, reason TEXT, operator TEXT, started_at INTEGER NOT NULL, finished_at INTEGER, outcomes_json TEXT)`);
  return sqlite;
});

const instanceRow = Schema.Struct({ instance_id: Schema.String });
const recoveryNumberRow = Schema.Struct({ n: Schema.Number });
const nextRecoveryNumber = Effect.fn("TenantAbuse.nextRecoveryNumber")(function*() {
  const sqlite = yield* ensureAbuseWorkflowTable();
  const [row] = yield* sqlite.queryDecoded(recoveryNumberRow, "SELECT COALESCE(MAX(n),0) AS n FROM abuse_workflows WHERE kind='unsuspend'");
  return row!.n + 1;
});

function abuseWorkflowRef(runtime: TenantState, instanceId:string,kind:"stop"|"unsuspend",status:AbuseWorkflowRef["status"]):AbuseWorkflowRef {
  return {instanceId,kind,status,statusPath:`/v2/admin/ops/account/abuse-workflow?tenantId=${encodeURIComponent(requireProfile(runtime).id)}&instanceId=${encodeURIComponent(instanceId)}`};
}

const readRunningRecovery = Effect.fn("TenantAbuse.readRunningRecovery")(function*() {
  const sqlite = yield* ensureAbuseWorkflowTable();
  const [row] = yield* sqlite.queryDecoded(instanceRow,
    "SELECT instance_id FROM abuse_workflows WHERE kind='unsuspend' AND finished_at IS NULL ORDER BY started_at DESC LIMIT 1",
  );
  return row ?? null;
});

function runningAbuseRecovery(runtime: TenantState) {
  return runtime.runSync(readRunningRecovery());
}

function latestAbuseEventId(runtime: TenantState, ...kinds:string[]):string|null {
  return runtime.sql.exec<{id:string}>(`SELECT id FROM abuse_events WHERE kind IN (${kinds.map(()=>"?").join(",")}) ORDER BY at DESC LIMIT 1`,...kinds).toArray()[0]?.id??null;
}

/**
 * Starts the stop of `vms` for one event, as abuse-stop-<tenant>-<event>. VMs another stop already carries are left
 * to it; VMs of an event whose instance exists without them get an instance of their own (…-<vmId>).
 */
async function startAbuseStop(runtime: TenantState, eventId:string,vms:AbuseWorkflowVm[]):Promise<AbuseWorkflowRef|null> {
  runtime.runSync(ensureAbuseWorkflowTable());
  const sql = runtime.sql;
  const tenantId=requireProfile(runtime).id;
  const covered=new Set<string>();
  for(const row of sql.exec<{vms_json:string}>("SELECT vms_json FROM abuse_workflows WHERE kind='stop' AND finished_at IS NULL").toArray()) {
    for(const vm of JSON.parse(row.vms_json) as AbuseWorkflowVm[]) covered.add(vm.vmId);
  }
  const todo=vms.filter(vm=>!covered.has(vm.vmId));
  if(!todo.length) return null;
  let instanceId=await durableTaskId("abuse-stop",tenantId,eventId);
  if(sql.exec("SELECT 1 FROM abuse_workflows WHERE instance_id=?",instanceId).toArray().length) instanceId=await durableTaskId("abuse-stop",tenantId,eventId,todo.map(vm=>vm.vmId).join("-"));
  const engine=durableTaskEngine(runtime.env,"abuse_stop");
  if(!isDurableTaskEngine(engine)) {
    // Reported, never stopped inline: the operator sees not_configured and /v2/health/deep names the problem.
    console.error(JSON.stringify({event:"abuse_stop_workflows_not_configured",tenantId,vms:todo.length,engine}));
    return abuseWorkflowRef(runtime, instanceId,"stop","not_configured");
  }
  sql.exec("INSERT OR IGNORE INTO abuse_workflows(instance_id,kind,event_id,vms_json,started_at) VALUES(?,?,?,?,?)",instanceId,"stop",eventId,JSON.stringify(todo),runtime.now());
  const started=await durableTask<AbuseStopParams>(runtime.env,"abuse_stop").start(instanceId,{v:1,tenantId,eventId,vms:todo});
  return abuseWorkflowRef(runtime, instanceId,"stop",started.created?"started":"joined");
}

/** Stop step: the VM is stopped with its checkpoint, and no longer held for the tenant. */
export async function abuseWorkflowVmStopped(runtime: TenantState, vmId:string):Promise<void> {
  (await ensureAbuseIdentity(runtime)).finishVm(vmId);
}

/** Resume step: the VM runs again; its recovery requirement goes. */
export async function abuseWorkflowVmResumed(runtime: TenantState, vmId:string):Promise<void> {
  const controls=await ensureAbuseIdentity(runtime);
  controls.clearVmRecovery(vmId);
}

/** A VM whose step failed for good: an operator resumes or force-retires it (and the alert says so). */
export async function abuseWorkflowVmNeedsRecovery(runtime: TenantState, vmId:string,reason:string):Promise<void> {
  (await ensureAbuseIdentity(runtime)).requireVmRecovery(vmId,reason);
}

/**
 * The last step: records the outcome, lifts the suspension of a recovery, and sends the ops alert (retried by the
 * alarm if it cannot be sent now). Idempotent: a retried step finds it finished.
 */
export async function abuseWorkflowFinished(runtime: TenantState, instanceId:string,outcomes:AbuseVmOutcome[]):Promise<void> {
  runtime.runSync(ensureAbuseWorkflowTable());
  const sql = runtime.sql;
  const row=sql.exec<{kind:string;reason:string|null;operator:string|null;finished_at:number|null}>("SELECT kind,reason,operator,finished_at FROM abuse_workflows WHERE instance_id=?",instanceId).toArray()[0];
  if(!row || row.finished_at!==null) return;
  const controls=await ensureAbuseIdentity(runtime);
  const failed=outcomes.filter(vm=>!vm.ok);
  runtime.transactionSync(()=>{
    sql.exec("UPDATE abuse_workflows SET finished_at=?,outcomes_json=? WHERE instance_id=?",runtime.now(),JSON.stringify(outcomes),instanceId);
    if(row.kind==="unsuspend") controls.unsuspend(row.reason??undefined,row.operator??undefined);
    const summary=`${row.kind==="stop"?"Stopped":"Resumed"} ${outcomes.length-failed.length} of ${outcomes.length} VMs (${instanceId})`+
      (failed.length?`; needs recovery: ${failed.map(vm=>`${vm.vmId} (${vm.error?.message??"failed"})`).join(", ")}`:"");
    sql.exec("INSERT INTO abuse_events(id,at,kind,reason,operator) VALUES(?,?,?,?,?)",crypto.randomUUID(),runtime.now(),
      row.kind==="stop"?"vms_stopped":"vms_resumed",summary.slice(0,1000),row.operator);
  });
  // Earliest wins: the alarm delivers what could not be sent now, and rechecks failed VMs a minute out.
  await deliverAbuseAlerts(runtime);
  await scheduleJob(runtime, TENANT_ABUSE_JOB,runtime.now()+(failed.length?60_000:1_000));
}

const readOpenAbuseWorkflows = Effect.fn("TenantAbuse.readOpenWorkflows")(function*(kind?: "stop" | "unsuspend") {
  const sqlite = yield* ensureAbuseWorkflowTable();
  const rows = yield* sqlite.queryDecoded(instanceRow,
    "SELECT instance_id FROM abuse_workflows WHERE finished_at IS NULL AND (?1 IS NULL OR kind=?1) ORDER BY started_at DESC", kind ?? null,
  );
  return rows.map(row => row.instance_id);
});

/** The abuse Workflows still running, newest first. */
export async function listOpenAbuseWorkflows(runtime: TenantState, kind?:"stop"|"unsuspend"):Promise<string[]> {
  return runtime.runSync(readOpenAbuseWorkflows(kind));
}

const workflowRow = Schema.Struct({
  ...instanceRow.fields,
  kind: Schema.String,
  event_id: Schema.NullOr(Schema.String),
  vms_json: Schema.String,
  started_at: Schema.Number,
  finished_at: Schema.NullOr(Schema.Number),
  outcomes_json: Schema.NullOr(Schema.String),
});

const readAbuseWorkflow = Effect.fn("TenantAbuse.readWorkflow")(function*(instanceId: string) {
  const sqlite = yield* ensureAbuseWorkflowTable();
  const [row] = yield* sqlite.queryDecoded(workflowRow,
    "SELECT instance_id,kind,event_id,vms_json,started_at,finished_at,outcomes_json FROM abuse_workflows WHERE instance_id=?", instanceId,
  );
  return row;
});

/** One abuse Workflow's record (ops status tool and console), or null. */
export async function getAbuseWorkflow(runtime: TenantState, instanceId:string):Promise<AbuseWorkflowRecord|null> {
  const row = runtime.runSync(readAbuseWorkflow(instanceId));
  if(!row) return null;
  // Retain fields written by earlier workflow versions when reporting their stored payloads.
  return {
    instanceId:row.instance_id, kind:row.kind==="unsuspend"?"unsuspend":"stop", eventId:row.event_id,
    vms:JSON.parse(row.vms_json) as AbuseWorkflowVm[], startedAt:row.started_at, finishedAt:row.finished_at,
    outcomes:row.outcomes_json?JSON.parse(row.outcomes_json) as AbuseVmOutcome[]:null,
    engine:durableTaskEngine(runtime.env,row.kind==="unsuspend"?"abuse_unsuspend":"abuse_stop"),
  };
}

/** The ops alerts of abuse events not yet delivered (OPS_ABUSE_ALERT_TENANT_ID). Returns whether any remain. */
async function deliverAbuseAlerts(runtime: TenantState):Promise<boolean> {
  runtime.sql.exec("CREATE TABLE IF NOT EXISTS abuse_alert_deliveries(id TEXT PRIMARY KEY)");
  if(!runtime.env.OPS_ABUSE_ALERT_TENANT_ID) return false;
  const kinds="('suspended','would_suspend','vm_recovery_required','vms_stopped','vms_resumed')";
  const pending=runtime.sql.exec<{id:string;at:number;kind:string;reason:string}>(`SELECT id,at,kind,reason FROM abuse_events WHERE kind IN ${kinds} AND id NOT IN (SELECT id FROM abuse_alert_deliveries)`).toArray();
  const types:Record<string,string>={would_suspend:"tenant.suspension_detected",vm_recovery_required:"tenant.vm_recovery_required",vms_stopped:"tenant.vms_stopped",vms_resumed:"tenant.vms_resumed",suspended:"tenant.suspended"};
  for(const event of pending) {
    try {
      const message={kind:"webhook" as const,tenantId:runtime.env.OPS_ABUSE_ALERT_TENANT_ID,eventType:types[event.kind]??"tenant.suspended",eventId:event.id,createdAt:event.at,payload:{tenantId:requireProfile(runtime).id,reason:event.reason}};
      if(runtime.env.EVENTS_QUEUE) await runtime.env.EVENTS_QUEUE.send(message);
      else await deliverWebhookMessage(runtime.env,message,true);
      runtime.sql.exec("INSERT OR IGNORE INTO abuse_alert_deliveries(id) VALUES(?)",event.id);
    } catch {
      console.error(JSON.stringify({event:"abuse_alert_delivery_failed",tenantId:requireProfile(runtime).id}));
      recordCriticalSignal(runtime.env.ANALYTICS,"abuse_alert_delivery_failed",{tenantId:requireProfile(runtime).id,detail:`${event.kind} ${event.id}`});
    }
  }
  return runtime.sql.exec(`SELECT 1 FROM abuse_events WHERE kind IN ${kinds} AND id NOT IN (SELECT id FROM abuse_alert_deliveries) LIMIT 1`).toArray().length>0;
}

export async function forceRetireAbuseVm(runtime: TenantState, vmId:string,reason:string,operator?:string):Promise<AbuseStatus> {
  const controls=await ensureAbuseIdentity(runtime);
  const vm=controls.vms().find(candidate=>candidate.id===vmId);
  if(!vm) throw new NotFoundError({ code: "not_found", message: "No tracked VM with this ID belongs to the tenant" });
  const namespace=runtime.env.CAMELFS_LINEAGE_DO;
  if(!namespace) throw new ServiceUnavailableError({ code: "camelfs_not_configured", message: "VM control is unavailable" });
  await namespace.get(namespace.idFromName(vm.lineage)).forceRetireVm(vmId);
  controls.finishVm(vmId);
  runtime.sql.exec("INSERT INTO abuse_events(id,at,kind,reason,operator) VALUES(?,?,?,?,?)",crypto.randomUUID(),runtime.now(),"vm_force_retired",`${vmId}: ${reason}`,operator??null);
  return controls.status();
}

export async function raiseAbuseQuota(runtime: TenantState, input:Partial<AbuseQuotas>,operator?:string):Promise<AbuseStatus> {
  return (await ensureAbuseIdentity(runtime)).raiseQuota(input,operator);
}

/** The abuse maintenance job: checks tracked VMs, reconciles storage, delivers alerts. Returns when it is due next. */
export async function abuseAlarm(runtime: TenantState): Promise<number|null> {
  // A recovery Workflow is resuming VMs: stop nothing under it.
  try { if(readProfileOrNull(runtime) && runningAbuseRecovery(runtime)) return runtime.now()+5_000; } catch {}
  let controls:TenantAbuseControls;
  try {
    ensureSql(runtime);
    if (scanLoginAccountStatus(runtime) === "removed") return null;
    controls=await ensureAbuseIdentity(runtime);
  }
  catch {
    console.warn({event:"abuse_alarm_unavailable"});
    return runtime.now()+60_000;
  }
  const toStop:Array<AbuseWorkflowVm&{suspended:boolean}>=[];
  for(const vm of controls.vms()) {
    try {
      const namespace=runtime.env.CAMELFS_LINEAGE_DO;
      if(!namespace) continue;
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
      if(runningAbuseRecovery(runtime)) return runtime.now()+5_000;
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
        try { controls.admitVm(vm.id,vm.lineage); }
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
      console.error(JSON.stringify({event:"tenant_abuse_vm_check_failed",tenantId:requireProfile(runtime).id,vmId:vm.id}));
    }
  }
  for(const key of controls.storageReconciliationKeys()) {
    try {
      const bucket=key.startsWith("objects/")?runtime.env.CAMELFS_BUCKET:runtime.env.MEDIA_BUCKET;
      if(!bucket) continue;
      const snapshot=controls.storageReconciliation(key);
      if(snapshot.pending) continue;
      const object=await bucket.head(key);
      controls.reconcileStorage(key,snapshot.revision,object?.size??0);
    } catch { console.warn({event:"abuse_expired_write_reconciliation_failed",tenantId:requireProfile(runtime).id}); }
  }
  if(toStop.length && runningAbuseRecovery(runtime)) return runtime.now()+5_000;
  // One stop per event: the suspension's, else today's quota stop.
  const suspendedVms=toStop.filter(vm=>vm.suspended).map(({vmId,lineage})=>({vmId,lineage}));
  const quotaVms=toStop.filter(vm=>!vm.suspended).map(({vmId,lineage})=>({vmId,lineage}));
  try {
    if(suspendedVms.length) await startAbuseStop(runtime, latestAbuseEventId(runtime, "suspended","operator_suspended")??`suspension-${new Date(runtime.now()).toISOString().slice(0,10)}`,suspendedVms);
    if(quotaVms.length) await startAbuseStop(runtime, `vm-quota-${new Date(runtime.now()).toISOString().slice(0,10)}`,quotaVms);
  } catch(error) {
    console.error(JSON.stringify({event:"abuse_stop_start_failed",tenantId:requireProfile(runtime).id,error:error instanceof Error?error.message.slice(0,300):String(error)}));
  }
  const pendingAlerts=await deliverAbuseAlerts(runtime);
  const activeVms=controls.vms();
  let next=abuseStorageMaintenanceAt(runtime, controls);
  if(activeVms.length || pendingAlerts || controls.storageReconciliationKeys(1).length) {
    const deadlines=activeVms.map(vm=>vm.reserved_until).filter(at=>at>runtime.now());
    const check=Math.min(runtime.now()+60_000,...deadlines);
    next=next===null?check:Math.min(next,check);
  }
  return next;
}
