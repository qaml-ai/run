import { DurableObject } from "cloudflare:workers";
import { AbuseTenant } from "../helpers/abuse-tenant.ts";
import { abuseControls } from "../../worker/src/tenant/abuse.ts";
import type { Tenant } from "../../worker/src/tenant/context.ts";
import { TenantAbuseControls, type AbuseIdentity, type AbuseQuotas } from "../../worker/src/abuse-controls.ts";
import { ApiError, extractApiError, type Env } from "../../worker/src/types.ts";
import { AbuseStopWorkflow as RuntimeStop, AbuseUnsuspendWorkflow as RuntimeUnsuspend } from "../../worker/src/abuse-workflows.ts";
import type { AbuseVmRecovery } from "../../worker/src/abuse-controls.ts";
import { FAST_ABUSE_RETRIES, settleAbuseWorkflows } from "../helpers/abuse-workflows.ts";
import { registerDurableWorkflow } from "../../worker/src/lib/durable-task.ts";
import { middayQuotaDayShift, quotaDayShift } from "../helpers/quota-day.ts";
import { EvictableDurableTaskDO, evictBeforeStep, evictionCount, stepAttempts } from "../helpers/evictable-durable-task-do.ts";

export class AbuseStopWorkflow extends RuntimeStop { protected override readonly retries = FAST_ABUSE_RETRIES; }
export class AbuseUnsuspendWorkflow extends RuntimeUnsuspend { protected override readonly retries = FAST_ABUSE_RETRIES; }
// The same classes on the durable_object engine, when the test selects it (no Workflows bound then).
registerDurableWorkflow("abuse_stop", AbuseStopWorkflow as never);
registerDurableWorkflow("abuse_unsuspend", AbuseUnsuspendWorkflow as never);
export class DurableTaskDO extends EvictableDurableTaskDO<Env> {}

export class AbuseTestTenant extends AbuseTenant {
  // Tests backdate VM time by minutes ("advance-vms") and expect all of it in today: pin the quota day away from midnight.
  // ("quota-day-started" moves one object's boundary on purpose.)
  protected override readonly abuseControlsOptions={quotaDayShiftMs:middayQuotaDayShift()};
  constructor(ctx:DurableObjectState,env:Env) {
    super(ctx,{...env,EVENTS_QUEUE:{send:async(message:unknown)=>{
      const alerts=ctx.storage.kv.get<unknown[]>("fixture-alerts")??[];
      ctx.storage.kv.put("fixture-alerts",[...alerts,message]);
    }} as unknown as Env["EVENTS_QUEUE"]});
  }
  async fixture(op:string,body:Record<string,unknown>):Promise<unknown> {
    if(op==="unsuspend-start") return this.unsuspendAbuse("Reviewed", "operator@example.com");
    if(op==="abuse-workflow") return this.getAbuseWorkflow(String(body.instanceId));
    if(op==="config") { Object.assign(this.env,body.config); return this.getAbuseStatus(); }
    if(op==="quota-day-started") {
      // Move the quota-day boundary to `ago` ms before now (a run just after midnight), then rebuild the controls.
      this.abuseControlsOptions.quotaDayShiftMs=quotaDayShift(Number(body.ago));
      (this as unknown as {abuseState?:TenantAbuseControls}).abuseState=undefined;
      return this.getAbuseStatus();
    }
    if(op==="init" || op==="init-legacy") {
      await this.initTenant({tenantId:String(body.id),name:"Test",keyId:"key",keyHash:"hash",keyPrefix:"test"});
      if(op==="init-legacy") {
        await this.env.TENANT_DO.getByName("__console_accounts__").registerOpsTenant({tenantId:String(body.id),kind:"self_serve",signIn:"email",email:"legacy@example.com"});
      } else {
        await this.configureAbuseIdentity({kind:"self_serve",email:"user@example.com",verified:true,provider:"github",...body.identity as Partial<AbuseIdentity>});
      }
      return this.getAbuseStatus();
    }
    if(op==="status") return this.getAbuseStatus();
    if(op==="owe-cost") { await this.owePendingCost({refId:String(body.refId),model:"openrouter/openrouter/auto",generationId:"gen-lagging"}); return {}; }
    if(op==="alarm-jobs") return {
      now:Date.now(),
      alarm:await this.ctx.storage.getAlarm(),
      jobs:Object.fromEntries(this.alarmJobs.list().map(job=>[job.id,job.time])),
      attempts:this.ctx.storage.sql.exec<{attempts:number}>("SELECT attempts FROM pending_costs WHERE ref_id=?",String(body.refId??"")).toArray()[0]?.attempts??null,
    };
    if(op==="alerts") return this.ctx.storage.kv.get<unknown[]>("fixture-alerts")??[];
    if(op==="suspend") { this.ctx.storage.sql.exec("UPDATE abuse_state SET reason='Fixture suspension',suspended_at=?",Date.now()); return this.getAbuseStatus(); }
    if(op==="grant") { await this.addCredits({amountUsd:10,refId:"admin:grant",kind:"grant"}); return this.getAbuseStatus(); }
    if(op==="infra-grant") { await this.grantInfraCredit({amountUsd:10,refId:"admin:infra"}); return this.getAbuseStatus(); }
    if(op==="expire-pending") { this.ctx.storage.sql.exec("UPDATE abuse_storage_writes SET expires_at=?",Date.now()-1); return this.getAbuseStatus(); }
    if(op==="age-pending") { this.ctx.storage.sql.exec("UPDATE abuse_storage_writes SET expires_at=?",Date.now()-1); return {}; }
    if(op==="maintenance-state" || op==="alarm-step") {
      if(op==="alarm-step") { await this.makeAlarmJobsDue(); await this.alarm(); }
      return {
        pending:this.ctx.storage.sql.exec<{n:number}>("SELECT COUNT(*) n FROM abuse_storage_writes").one().n,
        bytes:this.ctx.storage.sql.exec<{bytes:number}>("SELECT bytes FROM abuse_storage_totals WHERE id=1").one().bytes,
        alarm:await this.ctx.storage.getAlarm(),
      };
    }
    if(op==="seed-raw-media") { await this.env.MEDIA_BUCKET!.put(String(body.key),new Uint8Array(Number(body.bytes))); return {}; }
    if(op==="reset-usage") return this.resetAbuseUsage("Reviewed reset","operator@example.com");
    if(op==="state-counts") return {
      vms:this.ctx.storage.sql.exec<{n:number}>("SELECT COUNT(*) n FROM abuse_vms").one().n,
      pending:this.ctx.storage.sql.exec<{n:number}>("SELECT COUNT(*) n FROM abuse_storage_writes").one().n,
      egress:this.ctx.storage.sql.exec<{n:number}>("SELECT COUNT(*) n FROM abuse_egress_minutes").one().n,
    };
    if(op==="hot-queries") {
      const queries:string[]=[];
      const sql=this.ctx.storage.sql;
      const trackedSql=new Proxy(sql,{get(target,property){
        if(property==="exec") return (query:string,...args:SqlStorageValue[])=>{queries.push(query);return target.exec(query,...args);};
        const value=Reflect.get(target,property,target);return typeof value==="function"?value.bind(target):value;
      }});
      const trackedStorage=new Proxy(this.ctx.storage,{get(target,property){
        if(property==="sql") return trackedSql;
        const value=Reflect.get(target,property,target);return typeof value==="function"?value.bind(target):value;
      }});
      const profile=await this.getProfile();
      const controls=new TenantAbuseControls(trackedStorage,this.env,()=>profile!,this.abuseControlsOptions);
      queries.length=0;
      for(let i=0;i<3;i++) controls.status();
      return {queries};
    }
    if(op==="seed-media") {
      await this.env.MEDIA_BUCKET!.put(`${body.id}/old-object`,new Uint8Array(650));
      await this.env.MEDIA_BUCKET!.put("speech/inventory-owned",new Uint8Array(200),{customMetadata:{tenantId:String(body.id)}});
      await this.env.MEDIA_BUCKET!.put(`skills/${body.id}/old.json`,new Uint8Array(100));
      await this.env.MEDIA_BUCKET!.put("speech/inventory-other",new Uint8Array(700),{customMetadata:{tenantId:"other-account"}});
      return {};
    }
    if(op==="seed-media-page") {
      await Promise.all(Array.from({length:Number(body.count)},(_,index)=>this.env.MEDIA_BUCKET!.put(`${body.id}/paged/${String(Number(body.offset)+index).padStart(5,"0")}`,new Uint8Array(1))));
      return {};
    }
    if(op==="reset-inventory") { this.ctx.storage.kv.delete("abuse-storage-inventory"); return {}; }
    if(op==="inventory") return this.inventoryAbuseStorage();
    if(op==="inventory-disabled") {
      const before=this.env.NEW_TENANT_QUOTAS_ENABLED;
      this.env.NEW_TENANT_QUOTAS_ENABLED="false";
      try { return await this.inventoryAbuseStorage(); }
      finally { this.env.NEW_TENANT_QUOTAS_ENABLED=before; }
    }
    if(op==="run") { await this.admitAbuseRun(String(body.id)); return this.getAbuseStatus(); }
    if(op==="storage") { await this.admitAbuseStorage(body.objects as Array<{key:string;bytes:number}>); return this.getAbuseStatus(); }
    if(op==="begin-write") return {token:await this.beginAbuseStorageWrite(String(body.key),Number(body.bytes))};
    if(op==="begin-batch") return {tokens:await this.beginAbuseStorageWrites(body.objects as Array<{key:string;bytes:number}>)};
    if(op==="finish-batch") { await this.finishAbuseStorageWrites(body.tokens as string[]); return this.getAbuseStatus(); }
    if(op==="cancel-batch") { await this.cancelAbuseStorageWrites(body.tokens as string[]); return this.getAbuseStatus(); }
    if(op==="finish-write") { await this.finishAbuseStorageWrite(String(body.token)); return this.getAbuseStatus(); }
    if(op==="fail-write") { await this.failAbuseStorageWrite(String(body.token)); return this.getAbuseStatus(); }
    if(op==="storage-size") { abuseControls(this as unknown as Tenant).recordStorageSize(String(body.key),Number(body.bytes)); return this.getAbuseStatus(); }
    if(op==="vm") { await this.admitAbuseVm(String(body.id),"lineage"); return this.getAbuseStatus(); }
    if(op==="finish-vm") { await this.finishAbuseVm(String(body.id)); return this.getAbuseStatus(); }
    if(op==="advance-vms") { this.ctx.storage.sql.exec("UPDATE abuse_vms SET accounted_at=accounted_at-?",Number(body.ms)); return this.getAbuseStatus(); }
    if(op==="purchase") { this.ctx.storage.sql.exec("INSERT INTO credit_ledger(id,ref_id,amount_usd,kind,created_at) VALUES('payment','stripe:test',10,'purchase',?)",Date.now()); return this.getAbuseStatus(); }
    if(op==="age") { this.ctx.storage.sql.exec("UPDATE tenant_profile SET created_at=created_at-?",Number(body.ms)); return this.getAbuseStatus(); }
    if(op==="identity") { await this.configureAbuseIdentity(body.identity as AbuseIdentity); return this.getAbuseStatus(); }
    if(op==="unsuspend") {
      // The recovery runs in a Workflow: wait for it, then answer as the inline recovery did (status and per-VM outcome).
      const started=await this.unsuspendAbuse("Reviewed", "operator@example.com");
      if(!started.workflow) return started;
      await settleAbuseWorkflows(this);
      const record=await this.getAbuseWorkflow(started.workflow.instanceId);
      const vmRecovery:AbuseVmRecovery[]=(record?.outcomes??[]).map(vm=>({vmId:vm.vmId,lineage:vm.lineage,resumed:vm.ok,...(vm.error?{error:vm.error}:{})}));
      return {...await this.getAbuseStatus(),vmRecovery,workflow:started.workflow};
    }
    if(op==="manual-suspend") { const result=await this.suspendAbuse(String(body.reason??""), "operator@example.com"); await settleAbuseWorkflows(this); return result; }
    if(op==="abuse-workflows") return {open:await this.listOpenAbuseWorkflows()};
    if(op==="add-repo") { this.ctx.storage.sql.exec("INSERT INTO repos(id,name,lineage,created_at) VALUES(?,?,?,?)",String(body.id),String(body.id),String(body.lineage),Date.now()); return {}; }
    if(op==="raise") return this.raiseAbuseQuota(body as Partial<AbuseQuotas>,"operator@example.com");
    if(op==="alarm") { await this.makeAlarmJobsDue(); await this.alarm(); await settleAbuseWorkflows(this,"stop"); return this.getAbuseStatus(); }
    if(op==="alarm-disabled") {
      const before=this.env.NEW_TENANT_QUOTAS_ENABLED;
      const autoBefore=this.env.AUTO_SUSPEND_ENABLED;
      this.env.NEW_TENANT_QUOTAS_ENABLED="false";
      this.env.AUTO_SUSPEND_ENABLED="false";
      try { await this.makeAlarmJobsDue(); await this.alarm(); return await this.getAbuseStatus(); }
      finally { this.env.NEW_TENANT_QUOTAS_ENABLED=before; this.env.AUTO_SUSPEND_ENABLED=autoBefore; }
    }
    if(op==="sample") {
      const profile=await this.getProfile();
      const controls=new TenantAbuseControls(this.ctx.storage,{...this.env,...body.config as Partial<Env>},()=>profile!,this.abuseControlsOptions);
      return controls.sampleVm(String(body.id),Number(body.bytes),Number(body.at));
    }
    throw new Error("Unknown fixture operation");
  }
}

export class AbuseTestLineage extends DurableObject {
  async getVmAbuseObservation(id:string) {
    return this.getVmAbuseStats(id);
  }
  async getVmAbuseStats(id:string) {
    await this.ctx.storage.put(`stats:${id}`,(await this.statsCalls(id))+1);
    return {stopped:await this.ctx.storage.get<boolean>(id)??false,egressBytes:await this.ctx.storage.get<number>(`egress:${id}`)??0,recoveryRequired:await this.ctx.storage.get<boolean>(`required:${id}`)??false};
  }
  async configure(id:string,failResume:boolean,required:boolean) { await this.ctx.storage.put({[`fail-resume:${id}`]:failResume,[`required:${id}`]:required}); }
  async statsCalls(id:string) { return await this.ctx.storage.get<number>(`stats:${id}`)??0; }
  async failResumeTimes(id:string,times:number) { await this.ctx.storage.put(`fail-times:${id}`,times); }
  async resumeVmAfterAbuse(id:string) {
    await this.ctx.storage.put(`resumes:${id}`,(await this.resumeCalls(id))+1);
    const times=await this.ctx.storage.get<number>(`fail-times:${id}`)??0;
    if(times>0) { await this.ctx.storage.put(`fail-times:${id}`,times-1); throw new ApiError(503,"resume_unavailable","Transient resume failure"); }
    if(await this.ctx.storage.get<boolean>(`fail-resume:${id}`)) throw new ApiError(503,"resume_unavailable","The VM resume endpoint is unavailable");
    await this.ctx.storage.put(id,false);
  }
  async resumeCalls(id:string) { return await this.ctx.storage.get<number>(`resumes:${id}`)??0; }
  async stopVmForAbuse(id:string) { await this.ctx.storage.put(`stops:${id}`,(await this.stopCalls(id))+1); await this.ctx.storage.put(id,true); }
  async setRunning(ids:string[]) { await this.ctx.storage.put("running",ids); }
  async listVms() { return (await this.ctx.storage.get<string[]>("running")??[]).map(vmId=>({vmId,state:"running"})); }
  async stopCalls(id:string) { return await this.ctx.storage.get<number>(`stops:${id}`)??0; }
  async stopped(id:string) { return await this.ctx.storage.get<boolean>(id)??false; }
}

interface FixtureEnv { TENANT_DO:DurableObjectNamespace<AbuseTestTenant>; CAMELFS_LINEAGE_DO:DurableObjectNamespace<AbuseTestLineage> }
export default {
  async fetch(request:Request,env:FixtureEnv):Promise<Response> {
    const [tenant,op]=new URL(request.url).pathname.slice(1).split("/");
    const body=await request.json() as Record<string,unknown>;
    if(op==="vm-config") { await env.CAMELFS_LINEAGE_DO.getByName("lineage").configure(String(body.id),Boolean(body.failResume),Boolean(body.required)); return Response.json({}); }
    if(op==="vm-fail-resume-times") { await env.CAMELFS_LINEAGE_DO.getByName("lineage").failResumeTimes(String(body.id),Number(body.times)); return Response.json({}); }
    if(op==="vm-running") { await env.CAMELFS_LINEAGE_DO.getByName("lineage").setRunning(body.ids as string[]); return Response.json({}); }
    if(op==="vm-stopped") return Response.json({stopped:await env.CAMELFS_LINEAGE_DO.getByName("lineage").stopped(String(body.id))});
    if(op==="vm-stats-calls") return Response.json({calls:await env.CAMELFS_LINEAGE_DO.getByName("lineage").statsCalls(String(body.id))});
    if(op==="vm-stop-calls") return Response.json({calls:await env.CAMELFS_LINEAGE_DO.getByName("lineage").stopCalls(String(body.id))});
    if(op==="evict") { evictBeforeStep(String(body.task),String(body.id),String(body.step)); return Response.json({}); }
    if(op==="task-attempts") return Response.json({attempts:stepAttempts(String(body.task),String(body.id)),evictions:evictionCount(String(body.task),String(body.id))});
    if(op==="vm-resume-calls") return Response.json({calls:await env.CAMELFS_LINEAGE_DO.getByName("lineage").resumeCalls(String(body.id))});
    try {
      return Response.json(await env.TENANT_DO.getByName(tenant!).fixture(op!,body));
    } catch(error) {
      const api=extractApiError(error);
      return Response.json({error:api??{message:error instanceof Error?error.message:String(error)}},{status:api?.status??500});
    }
  },
};
