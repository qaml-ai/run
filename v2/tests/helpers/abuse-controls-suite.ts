import assert from "node:assert/strict";
import { mkdtempSync,rmSync,writeFileSync } from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {test} from "node:test";
import {unstable_startWorker} from "wrangler";
import type {AbuseStatus} from "../../worker/src/abuse-controls.ts";
import { durableTaskConfig, type DurableTaskEngine } from "./durable-task-engines.ts";

export function abuseControlsSuite(engine: DurableTaskEngine): void {
  test(`durable tenant abuse admission, exemptions, suspension and recovery (${engine})`,async t=>{
  const tasks=durableTaskConfig(engine,[{name:"abuse-controls-abuse-stop",binding:"ABUSE_STOP_WORKFLOW",class_name:"AbuseStopWorkflow"},{name:"abuse-controls-abuse-unsuspend",binding:"ABUSE_UNSUSPEND_WORKFLOW",class_name:"AbuseUnsuspendWorkflow"}]);
  const dir=mkdtempSync(join(tmpdir(),"abuse-controls-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const config=join(dir,"wrangler.json");
  writeFileSync(config,JSON.stringify({name:`abuse-controls-test-${engine}`,main:fileURLToPath(new URL("../fixtures/abuse-controls-worker.ts",import.meta.url)),compatibility_date:"2026-11-05",compatibility_flags:["nodejs_compat","enhanced_error_serialization"],vars:{ADMIN_SECRET:"test",VAULT_SECRET:"test",OPS_INTERNAL_DOMAINS:"camelai.com,qaml.ai",OPS_ABUSE_ALERT_TENANT_ID:"ops-fixture",AUTO_SUSPEND_MODE:"enforce",NEW_TENANT_RUNS_PER_DAY:"3",NEW_TENANT_R2_BYTES:"1000",NEW_TENANT_VM_MINUTES_PER_DAY:"1",ABUSE_EGRESS_BYTES_PER_MINUTE:"100",ABUSE_EGRESS_SUSTAINED_MINUTES:"3",...tasks.vars},r2_buckets:[{binding:"MEDIA_BUCKET",bucket_name:"abuse-inventory-test"}],durable_objects:{bindings:[{name:"TENANT_DO",class_name:"AbuseTestTenant"},{name:"CAMELFS_LINEAGE_DO",class_name:"AbuseTestLineage"},...tasks.durableObjects]},...(tasks.workflows.length?{workflows:tasks.workflows}:{}),migrations:[{tag:"v1",new_sqlite_classes:["AbuseTestTenant","AbuseTestLineage",...tasks.sqliteClasses]}]}));
  const worker=await unstable_startWorker({config,dev:{persist:false,logLevel:"none"}});
  t.after(()=>worker.dispose());
  const call=async<T=AbuseStatus>(tenant:string,op:string,body:Record<string,unknown>={},status=200):Promise<T>=>{
    const response=await worker.fetch(`https://test/${tenant}/${op}`,{method:"POST",body:JSON.stringify(body),signal:AbortSignal.timeout(20_000)});
    assert.equal(response.status,status,await response.clone().text());
    return response.json() as Promise<T>;
  };

  await t.test("pre-rollout selfserve identities are hydrated from the existing registry",async()=>{
    const status=await call("legacy","init-legacy",{id:"legacy"});
    assert.equal(status.eligible,true);
    assert.equal(status.provider,"password");
    assert.equal(status.verified,false);
  });

  await t.test("shared counter admits exactly the configured number, with idempotent retry",async()=>{
    await call("runs","init",{id:"runs"});
    const results=await Promise.all(Array.from({length:9},(_,i)=>worker.fetch("https://test/runs/run",{method:"POST",body:JSON.stringify({id:`run-${i}`})})));
    assert.equal(results.filter(r=>r.status===200).length,3);
    assert.equal(results.filter(r=>r.status===429).length,6);
    assert.equal((await call("runs","status")).usage.runs,3);
    // Pick an admitted id; retries do not spend another run.
    const index=results.findIndex(r=>r.status===200);
    assert.equal((await call("runs","run",{id:`run-${index}`})).usage.runs,3);
    await call("runs","raise",{runsPerDay:5});
    assert.equal((await call("runs","run",{id:"raised"})).usage.runs,4);
    await call("runs","raise",{runsPerDay:1},400);
  });

  await t.test("R2 byte admission counts unique keys and tracks confirmed deletion",async()=>{
    await call("bytes","init",{id:"bytes"});
    await call("bytes","storage",{objects:[{key:"a",bytes:600},{key:"a",bytes:600}]});
    assert.equal((await call("bytes","storage",{objects:[{key:"a",bytes:600}]})).usage.r2Bytes,600);
    await call("bytes","storage",{objects:[{key:"b",bytes:401}]},429);
    await call("bytes","storage-size",{key:"a",bytes:0});
    assert.equal((await call("bytes","storage",{objects:[{key:"b",bytes:1000}]})).usage.r2Bytes,1000);
  });

  await t.test("batched storage reservations are atomic and retain single-write accounting",async()=>{
    await call("batch","init",{id:"batch"});
    await call("batch","begin-batch",{objects:[{key:"a",bytes:600},{key:"b",bytes:401}]},429);
    assert.equal((await call("batch","status")).usage.r2Bytes,0,"a rejected batch rolls back every earlier reservation");
    assert.equal((await call<{pending:number}>("batch","state-counts")).pending,0);
    const held=await call<{tokens:string[]}>("batch","begin-batch",{objects:[{key:"a",bytes:400},{key:"b",bytes:600}]});
    assert.equal(held.tokens.length,2);
    assert.equal((await call("batch","finish-batch",held)).usage.r2Bytes,1000);
    const duplicate=await call<{tokens:string[]}>("batch","begin-batch",{objects:[{key:"a",bytes:200},{key:"a",bytes:300}]});
    assert.equal((await call("batch","cancel-batch",duplicate)).usage.r2Bytes,1000);
    await call("batch","purchase");
    assert.deepEqual(await call("batch","begin-batch",{objects:[{key:"unmetered",bytes:10000}]}),{tokens:[]});
  });

  await t.test("uncertain writes stay reserved until retry, without discarding concurrent reservations",async()=>{
    await call("writes","init",{id:"writes"});
    const failed=await call<{token:string}>("writes","begin-write",{key:"key",bytes:800});
    await call("writes","fail-write",failed);
    await call("writes","begin-write",{key:"second",bytes:201},429);
    const retry=await call<{token:string}>("writes","begin-write",{key:"key",bytes:300});
    const concurrent=await call<{token:string}>("writes","begin-write",{key:"key",bytes:600});
    assert.equal((await call("writes","finish-write",retry)).usage.r2Bytes,600);
    assert.equal((await call("writes","finish-write",concurrent)).usage.r2Bytes,600);
    await call("writes","storage-size",{key:"key",bytes:0});
    assert.equal((await call("writes","status")).usage.r2Bytes,0);
  });

  await t.test("abandoned pending writes expire after an hour and totals stay correct",async()=>{
    await call("expiry","init",{id:"expiry"});
    await call("expiry","begin-write",{key:"abandoned",bytes:900});
    assert.equal((await call("expiry","status")).usage.r2Bytes,900);
    assert.equal((await call("expiry","expire-pending")).usage.r2Bytes,900,"unknown R2 outcome stays charged until HEAD reconciliation");
    assert.equal((await call<{pending:number}>("expiry","state-counts")).pending,0,"expired intents no longer remain pending");
    await call("expiry","alarm");
    assert.equal((await call("expiry","status")).usage.r2Bytes,0,"missing object is safely released by bounded HEAD reconciliation");
    const retry=await call<{token:string}>("expiry","begin-write",{key:"new",bytes:1000});
    assert.equal((await call("expiry","finish-write",retry)).usage.r2Bytes,1000);
  });

  await t.test("expiry reconciles an acknowledged R2 object without losing its charge",async()=>{
    await call("expiry-stored","init",{id:"expiry-stored"});
    await call("expiry-stored","begin-write",{key:"expiry-stored/object",bytes:900});
    await call("expiry-stored","seed-raw-media",{key:"expiry-stored/object",bytes:900});
    await call("expiry-stored","expire-pending");
    await call("expiry-stored","alarm");
    assert.equal((await call("expiry-stored","status")).usage.r2Bytes,900);
    assert.equal((await call<{pending:number}>("expiry-stored","state-counts")).pending,0);
    await call("expiry-stored","begin-write",{key:"another",bytes:101},429);
  });

  await t.test("pending writes schedule their own expiry and bounded maintenance keeps rescheduling",async()=>{
    type Maintenance={pending:number;bytes:number;alarm:number|null};
    await call("expiry-pages","init",{id:"expiry-pages"});
    const started=Date.now();
    for(let i=0;i<40;i++) await call("expiry-pages","begin-write",{key:`abandoned-${i}`,bytes:10});
    const scheduled=await call<Maintenance>("expiry-pages","maintenance-state");
    assert.equal(scheduled.pending,40);
    assert.ok(scheduled.alarm!==null && scheduled.alarm>=started+3_600_000 && scheduled.alarm<=Date.now()+3_600_000,"new intents schedule their one-hour expiry without a later admission");
    await call("expiry-pages","age-pending");
    const first=await call<Maintenance>("expiry-pages","alarm-step");
    assert.equal(first.pending,8);
    assert.equal(first.bytes,80,"only the bounded expired page was reconciled");
    assert.ok(first.alarm!==null && first.alarm<=Date.now()+2000,"remaining expired intents schedule another maintenance page");
    const second=await call<Maintenance>("expiry-pages","alarm-step");
    assert.equal(second.pending,0);
    assert.equal(second.bytes,0);
  });

  await t.test("warm status reads durable eligibility and totals without rescanning funding or objects",async()=>{
    await call("hot","init",{id:"hot"});
    await call("hot","storage",{objects:[{key:"one",bytes:250},{key:"two",bytes:500}]});
    const result=await call<{queries:string[]}>("hot","hot-queries");
    assert.ok(result.queries.some(query=>query.includes("abuse_storage_totals")));
    assert.ok(result.queries.every(query=>!/credit_ledger|infra_credit_refs|SUM\(|GROUP BY|UNION ALL/.test(query)),result.queries.join("\n"));
    assert.equal((await call("hot","status")).usage.r2Bytes,750);
  });

  await t.test("operator grants and both operator kinds skip new metering",async()=>{
    for(const [tenant,op,identity] of [
      ["admin-funded","grant",undefined], ["infra-funded","infra-grant",undefined],
      ["operator-kind",null,{kind:"operator"}], ["operator-made-kind",null,{kind:"operator_made"}],
    ] as const) {
      await call(tenant,"init",{id:tenant,identity});
      if(op) assert.equal((await call(tenant,op)).exemption,"grant");
      await call(tenant,"run",{id:"not-metered"});
      await call(tenant,"storage",{objects:[{key:"large",bytes:5000}]});
      assert.equal((await call<{token:string}>(tenant,"begin-write",{key:"large2",bytes:5000})).token,"");
      await call(tenant,"vm",{id:"not-metered"});
      const status=await call(tenant,"status");
      assert.equal(status.usage.runs,0); assert.equal(status.usage.r2Bytes,0);
      assert.deepEqual(await call(tenant,"state-counts"),{vms:0,pending:0,egress:0});
    }
  });

  await t.test("funding or disabling both controls stops monitoring a previously suspended tenant",async()=>{
    for(const mode of ["purchase","disabled"] as const) {
      const tenant=`exempt-suspended-${mode}`;
      const vm=`vm-${tenant}`;
      await call(tenant,"init",{id:tenant});
      await call(tenant,"vm",{id:vm});
      await call(tenant,"advance-vms",{ms:300_000});
      assert.equal((await call(tenant,"sample",{id:vm,at:Date.now(),bytes:0})).suspended,true);
      if(mode==="purchase") await call(tenant,"purchase");
      await call(tenant,mode==="disabled"?"alarm-disabled":"alarm");
      assert.equal((await call<{calls:number}>(tenant,"vm-stats-calls",{id:vm})).calls,0,"exempt VMs are not sampled");
      assert.equal((await call<{stopped:boolean}>(tenant,"vm-stopped",{id:vm})).stopped,false,"old suspension cannot stop an exempt tenant's VM");
      assert.equal((await call<{calls:number}>(tenant,"vm-resume-calls",{id:vm})).calls,1,"restore a possible pause before forgetting the exempt VM");
      assert.equal((await call<{vms:number}>(tenant,"state-counts")).vms,0);
    }
  });

  await t.test("recovery Workflow: joined by instance id, a transient resume failure retried, refused on old code until it updates",async()=>{
    const tenant="wf-recovery",vm="wf-vm";
    await call(tenant,"init",{id:tenant});
    await call(tenant,"vm",{id:vm});
    await call(tenant,"suspend");
    await call(tenant,"old-code",{on:true});
    await call(tenant,"vm-fail-resume-times",{id:vm,times:1});
    type Started=AbuseStatus&{workflow:{instanceId:string;status:string}|null};
    const first=await call<Started>(tenant,"unsuspend-start");
    const second=await call<Started>(tenant,"unsuspend-start");
    assert.match(first.workflow!.instanceId,/^abuse-unsuspend-wf-recovery-1$/);
    assert.equal(first.workflow!.status,"started");
    assert.equal(second.workflow!.instanceId,first.workflow!.instanceId,"a second unsuspend joins the running recovery");
    assert.equal(second.workflow!.status,"joined");
    // On old code every step refuses (retryably): nothing is resumed and the account stays suspended.
    await new Promise(resolve=>setTimeout(resolve,2_500));
    assert.equal((await call<{calls:number}>(tenant,"vm-resume-calls",{id:vm})).calls,0);
    assert.equal((await call(tenant,"status")).suspended,true);
    assert.deepEqual((await call<{open:string[]}>(tenant,"abuse-workflows")).open,[first.workflow!.instanceId]);
    await call(tenant,"old-code",{on:false});
    type Record={finishedAt:number|null;outcomes:Array<{vmId:string;ok:boolean}>|null};
    let record:Record;
    const until=Date.now()+30_000;
    do { await new Promise(resolve=>setTimeout(resolve,250)); record=await call<Record>(tenant,"abuse-workflow",{instanceId:first.workflow!.instanceId}); }
    while(record.finishedAt===null && Date.now()<until);
    assert.deepEqual(record.outcomes,[{vmId:vm,lineage:"lineage",ok:true}]);
    assert.equal((await call<{calls:number}>(tenant,"vm-resume-calls",{id:vm})).calls,2,"the failed resume was retried once");
    const after=await call(tenant,"status");
    assert.equal(after.suspended,false);
    assert.ok(after.alerts.some(event=>event.kind==="vms_resumed"));
  });

  if(engine==="durable_object") await t.test("recovery on the durable_object engine: an eviction mid-flow re-runs no completed step and resumes each VM once",async()=>{
    const tenant="wf-evict";
    await call(tenant,"init",{id:tenant});
    await call(tenant,"raise",{vmMinutesPerDay:5});
    await call(tenant,"vm",{id:"evict-a"});
    await call(tenant,"vm",{id:"evict-b"});
    await call(tenant,"suspend");
    const instanceId="abuse-unsuspend-wf-evict-1";
    await call(tenant,"evict",{task:"abuse_unsuspend",id:instanceId,step:"resume vm evict-b"});
    const started=await call<AbuseStatus&{workflow:{instanceId:string;status:string}}>(tenant,"unsuspend-start");
    assert.equal(started.workflow.instanceId,instanceId);
    type Rec={finishedAt:number|null;outcomes:Array<{vmId:string;ok:boolean}>|null;engine:string};
    let record:Rec;
    const until=Date.now()+30_000;
    do { await new Promise(resolve=>setTimeout(resolve,250)); record=await call<Rec>(tenant,"abuse-workflow",{instanceId}); }
    while(record.finishedAt===null && Date.now()<until);
    assert.equal(record.engine,"durable_object");
    assert.deepEqual(record.outcomes?.map(vm=>[vm.vmId,vm.ok]),[["evict-a",true],["evict-b",true]]);
    const seen=await call<{attempts:Record<string,number[]>;evictions:number}>(tenant,"task-attempts",{task:"abuse_unsuspend",id:instanceId});
    assert.equal(seen.evictions,1,"the object was aborted mid-flow");
    assert.equal(seen.attempts["tenant capability"]?.length,1,"a completed step is not re-run after the eviction");
    assert.equal(seen.attempts["resume vm evict-a"]?.length,1);
    assert.equal(seen.attempts["resume vm evict-b"]?.length,2,"the interrupted attempt, then its retry");
    assert.equal(seen.attempts["record outcome and alert"]?.length,1);
    assert.equal((await call<{calls:number}>(tenant,"vm-resume-calls",{id:"evict-a"})).calls,1,"the first VM is resumed once");
    assert.equal((await call<{calls:number}>(tenant,"vm-resume-calls",{id:"evict-b"})).calls,1,"the aborted attempt never reached the VM");
    assert.equal((await call(tenant,"status")).suspended,false);
  });

  await t.test("unsuspend restores access and healthy VMs while retaining failed recovery for retry",async()=>{
    await call("partial-recovery","init",{id:"partial-recovery"});
    await call("partial-recovery","raise",{vmMinutesPerDay:2});
    await call("partial-recovery","vm",{id:"failed-vm"});
    await call("partial-recovery","vm",{id:"healthy-vm"});
    await call("partial-recovery","suspend");
    await call("partial-recovery","vm-config",{id:"failed-vm",failResume:true,required:true});
    type Recovery=AbuseStatus&{vmRecovery:Array<{vmId:string;resumed:boolean;error?:{code:string;message:string}}>};
    const restored=await call<Recovery>("partial-recovery","unsuspend");
    assert.equal(restored.suspended,false);
    assert.deepEqual(restored.vmRecovery.map(vm=>[vm.vmId,vm.resumed]),[["failed-vm",false],["healthy-vm",true]]);
    assert.equal(restored.vmRecovery[0]?.error?.code,"resume_unavailable");
    assert.equal(restored.recoveryRequiredVms?.[0]?.vmId,"failed-vm");
    await call("partial-recovery","run",{id:"new-work"});
    await call("partial-recovery","alarm");
    await call("partial-recovery","alarm");
    const alerts=await call<Array<{eventType:string;payload:{reason:string}}>>("partial-recovery","alerts");
    const recoveryAlerts=alerts.filter(alert=>alert.eventType==="tenant.vm_recovery_required");
    assert.equal(recoveryAlerts.length,1,"capped recovery uses the existing ops alert path once");
    assert.match(recoveryAlerts[0]!.payload.reason,/failed-vm/);
    await call("partial-recovery","vm-config",{id:"failed-vm",failResume:false,required:false});
    const retried=await call<Recovery>("partial-recovery","unsuspend");
    assert.equal(retried.vmRecovery.every(vm=>vm.resumed),true);
    assert.deepEqual(retried.recoveryRequiredVms,[]);
  });

  await t.test("an abuse recheck a minute out never postpones a pending-cost lookup due sooner",async()=>{
    // Before TenantDO's jobs had their own due times, unsuspendAbuse set the one alarm to now+60s whatever was due.
    type Jobs={now:number;alarm:number|null;jobs:Record<string,number>;attempts:number|null};
    const tenant="alarm-mux";
    await call(tenant,"init",{id:tenant});
    await call(tenant,"raise",{vmMinutesPerDay:2});
    await call(tenant,"vm",{id:"mux-vm"});
    await call(tenant,"suspend");
    await call(tenant,"vm-config",{id:"mux-vm",failResume:true,required:true});
    await call(tenant,"owe-cost",{refId:"cost:mux"});
    const owed=await call<Jobs>(tenant,"alarm-jobs",{refId:"cost:mux"});
    assert.ok(owed.jobs["tenant:pending-costs"]!<=owed.now+1_000);
    // Started, not awaited: the recovery runs in its Workflow while the lookup stays due.
    const started=await call<AbuseStatus&{workflow:{instanceId:string}}>(tenant,"unsuspend-start");
    const after=await call<Jobs>(tenant,"alarm-jobs",{refId:"cost:mux"});
    assert.equal(after.jobs["tenant:pending-costs"],owed.jobs["tenant:pending-costs"],"the pending-cost lookup keeps its due time");
    assert.ok(after.alarm!==null && after.alarm<=owed.now+1_000,"the alarm stays at the lookup due in a second, not a minute out");
    let record:{finishedAt:number|null;outcomes:Array<{ok:boolean}>|null};
    const finishBy=Date.now()+20_000;
    do { await new Promise(resolve=>setTimeout(resolve,250)); record=await call(tenant,"abuse-workflow",{instanceId:started.workflow.instanceId}); }
    while(record.finishedAt===null && Date.now()<finishBy);
    assert.equal(record.outcomes?.[0]?.ok,false,"the failed resume asks for an abuse recheck a minute out");
    const rechecked=await call<Jobs>(tenant,"alarm-jobs",{refId:"cost:mux"});
    assert.ok(rechecked.jobs["tenant:abuse"]!<=rechecked.now+60_000,"the abuse recheck is due within the minute");
    // The platform alarm fires the lookup on time (no OpenRouter key here, so it counts a failed attempt).
    const deadline=Date.now()+10_000;
    let fired:Jobs;
    do { await new Promise(resolve=>setTimeout(resolve,250)); fired=await call<Jobs>(tenant,"alarm-jobs",{refId:"cost:mux"}); }
    while((fired.attempts??0)<1 && Date.now()<deadline);
    assert.ok((fired.attempts??0)>=1,"the lookup ran within seconds");
    assert.ok(fired.jobs["tenant:abuse"]!>owed.now+30_000,"firing the lookup did not run the abuse recheck early");
  });

  await t.test("log mode records a proposed suspension and disabled mode never samples egress",async()=>{
    await call("log-only","init",{id:"log-only"});
    await call("log-only","vm",{id:"vm"});
    await call("log-only","advance-vms",{ms:300_000});
    const result=await call("log-only","sample",{id:"vm",at:Date.now(),config:{AUTO_SUSPEND_MODE:"log"}});
    assert.equal(result.suspended,false); assert.equal(result.autoSuspendMode,"log");
    assert.ok(result.alerts.some(event=>event.kind==="would_suspend"));
    const disabled=await call("log-only","sample",{id:"vm",at:Date.now()+60_000,bytes:100000,config:{AUTO_SUSPEND_ENABLED:"false",NEW_TENANT_QUOTAS_ENABLED:"false"}});
    assert.equal(disabled.exemption,"disabled"); assert.equal(disabled.suspended,false);
    assert.equal((await call<{egress:number}>("log-only","state-counts")).egress,0);
  });

  await t.test("quotas off and log mode observe VM time and egress without suspending or stopping work",async()=>{
    const tenant="observe-without-quotas";
    await call(tenant,"init",{id:tenant});
    await call(tenant,"config",{config:{NEW_TENANT_QUOTAS_ENABLED:"false",AUTO_SUSPEND_ENABLED:"true",AUTO_SUSPEND_MODE:"log"}});
    // This also exercises the cached eligibility decision across flag/age changes.
    const initial=await call(tenant,"age",{ms:8*86_400_000});
    assert.equal(initial.eligible,false);
    assert.equal(initial.anomalyEligible,true,"old unpaid accounts are still observed");
    assert.equal(initial.exemption,"disabled");
    for(let i=0;i<5;i++) await call(tenant,"run",{id:`unlimited-${i}`});
    await call(tenant,"storage",{objects:[{key:"unlimited",bytes:5000}]});
    assert.equal((await call<{token:string}>(tenant,"begin-write",{key:"unmetered",bytes:5000})).token,"");
    const ids=["observed-one","observed-two"];
    for(const id of ids) await call(tenant,"vm",{id});
    await call(tenant,"advance-vms",{ms:300_000});
    await call(tenant,"alarm");
    const base=Date.now();
    for(let minute=1;minute<=3;minute++) {
      for(const id of ids) await call(tenant,"sample",{id,bytes:minute*60,at:base+minute*60_000});
    }
    await call(tenant,"alarm");
    const observed=await call(tenant,"status");
    assert.equal(observed.suspended,false);
    assert.equal(observed.reason,null);
    assert.equal(observed.suspendedAt,null);
    assert.ok(observed.usage.vmMinutes>=10);
    assert.equal(observed.usage.runs,0,"quota counters stay disabled");
    assert.equal(observed.usage.r2Bytes,0,"storage metering stays disabled");
    assert.ok(observed.alerts.some(event=>event.kind==="would_suspend" && /VM usage/.test(event.reason)));
    assert.ok(observed.alerts.some(event=>event.kind==="would_suspend" && /egress/.test(event.reason)));
    assert.ok(observed.alerts.every(event=>event.kind!=="suspended"));
    const alerts=await call<Array<{eventType:string}>>(tenant,"alerts");
    assert.ok(alerts.some(event=>event.eventType==="tenant.suspension_detected"),"observation uses the ops alert path");
    assert.ok(alerts.every(event=>event.eventType!=="tenant.suspended"));
    for(const id of ids) {
      assert.equal((await call<{calls:number}>(tenant,"vm-stats-calls",{id})).calls,2);
      assert.equal((await call<{calls:number}>(tenant,"vm-stop-calls",{id})).calls,0);
      assert.equal((await call<{stopped:boolean}>(tenant,"vm-stopped",{id})).stopped,false);
    }
    assert.equal((await call<{vms:number}>(tenant,"state-counts")).vms,2,"observation keeps sampling active VMs");
    assert.ok((await call<{alarm:number}>(tenant,"maintenance-state")).alarm>Date.now());
    await call(tenant,"run",{id:"after-anomaly"});
    await call(tenant,"vm",{id:"after-anomaly"});
    await call(tenant,"finish-vm",{id:"after-anomaly"});
  });

  await t.test("observation excludes funded, operator and verified staff tenants with quotas disabled",async()=>{
    for(const [tenant,identity,funding] of [
      ["observe-paid",{},"purchase"], ["observe-grant",{},"grant"], ["observe-infra",{},"infra-grant"],
      ["observe-operator",{kind:"operator"},null], ["observe-operator-made",{kind:"operator_made"},null],
      ["observe-staff",{email:"staff@camelai.com"},null], ["observe-first-party",{},null],
    ] as const) {
      await call(tenant,"init",{id:tenant,identity});
      await call(tenant,"config",{config:{NEW_TENANT_QUOTAS_ENABLED:"false",AUTO_SUSPEND_ENABLED:"true",AUTO_SUSPEND_MODE:"log"}});
      if(tenant==="observe-first-party") await call(tenant,"config",{config:{APP_RUNTIME_CREDIT_TENANT_IDS:tenant}});
      if(funding) await call(tenant,funding);
      assert.equal((await call(tenant,"status")).anomalyEligible,false,tenant);
      await call(tenant,"vm",{id:tenant});
      await call(tenant,"alarm");
      assert.equal((await call<{vms:number}>(tenant,"state-counts")).vms,0);
      assert.equal((await call<{calls:number}>(tenant,"vm-stats-calls",{id:tenant})).calls,0);
      assert.equal((await call(tenant,"status")).alerts.length,0);
    }
  });

  await t.test("switching to log mode ignores old suspension and missing observer RPCs fail open",async()=>{
    const tenant="observe-old-state",id="old-state-vm";
    await call(tenant,"init",{id:tenant});
    await call(tenant,"vm",{id});
    await call(tenant,"suspend");
    await call(tenant,"config",{config:{NEW_TENANT_QUOTAS_ENABLED:"false",AUTO_SUSPEND_ENABLED:"true",AUTO_SUSPEND_MODE:"log"}});
    await call(tenant,"vm-legacy-observation",{id,legacy:true});
    await call(tenant,"alarm");
    assert.equal((await call<{calls:number}>(tenant,"vm-stats-calls",{id})).calls,0,"old RPCs must not fall back to mutating telemetry");
    assert.equal((await call<{calls:number}>(tenant,"vm-stop-calls",{id})).calls,0);
    assert.equal((await call<{vms:number}>(tenant,"state-counts")).vms,1,"upgrade retries keep the observation registered");
    await call(tenant,"vm-legacy-observation",{id,legacy:false});
    await call(tenant,"alarm");
    assert.equal((await call<{calls:number}>(tenant,"vm-stats-calls",{id})).calls,1);
    assert.equal((await call<{calls:number}>(tenant,"vm-stop-calls",{id})).calls,0);
    await call(tenant,"run",{id:"old-state-run"});
    await call(tenant,"vm",{id:"old-state-next-vm"});
  });

  await t.test("log mode leaves enabled quota enforcement independent",async()=>{
    const tenant="observe-with-quotas",id="quota-only-stop";
    await call(tenant,"init",{id:tenant});
    await call(tenant,"config",{config:{AUTO_SUSPEND_ENABLED:"true",AUTO_SUSPEND_MODE:"log"}});
    await call(tenant,"vm",{id});
    await call(tenant,"advance-vms",{ms:300_000});
    const status=await call(tenant,"alarm");
    assert.equal(status.suspended,false);
    assert.ok(status.alerts.some(event=>event.kind==="would_suspend"));
    assert.equal((await call<{calls:number}>(tenant,"vm-stop-calls",{id})).calls,1,"daily quota enforcement still stops an over-budget VM");
  });

  await t.test("operator usage reset clears current triggers and preserves stored data",async()=>{
    await call("reset","init",{id:"reset"});
    await call("reset","run",{id:"run"});
    await call("reset","storage",{objects:[{key:"keep",bytes:100}]});
    await call("reset","vm",{id:"vm"});
    await call("reset","advance-vms",{ms:30_000});
    const reset=await call("reset","reset-usage");
    assert.equal(reset.usage.runs,0); assert.ok(reset.usage.vmMinutes<0.01); assert.equal(reset.usage.r2Bytes,100);
    assert.ok(reset.alerts.some(event=>event.kind==="usage_reset" && event.operator==="operator@example.com"));
  });

  await t.test("incremental baseline inventory attributes legacy media and resumes idempotently",async()=>{
    await call("inventory","init",{id:"inventory"});
    await call("inventory","seed-media",{id:"inventory"});
    const first=await call<{done:boolean;objects:number;status:AbuseStatus}>("inventory","inventory");
    assert.equal(first.done,false);
    assert.equal(first.objects,3);
    assert.equal(first.status.usage.r2Bytes,950);
    const completed=await call<{done:boolean;status:AbuseStatus}>("inventory","inventory");
    assert.equal(completed.done,true);
    const replay=await call<{done:boolean;status:AbuseStatus}>("inventory","inventory");
    assert.equal(replay.status.usage.r2Bytes,950);
    await call("inventory","storage",{objects:[{key:"over-after-inventory",bytes:51}]},429);
  });

  await t.test("baseline inventory imports bytes while runtime quotas are disabled",async()=>{
    await call("disabled-inventory","init",{id:"disabled-inventory"});
    await call("disabled-inventory","seed-media",{id:"disabled-inventory"});
    const result=await call<{status:AbuseStatus}>("disabled-inventory","inventory-disabled");
    assert.equal(result.status.exemption,"disabled");
    assert.equal(result.status.usage.r2Bytes,950);
  });

  await t.test("inventory paginates R2 and replayed pages never double-count",async()=>{
    await call("paged","init",{id:"paged"});
    for(let offset=0;offset<1001;offset+=200) await call("paged","seed-media-page",{id:"paged",offset,count:Math.min(200,1001-offset)});
    const inventory=async()=>{
      let steps=0;
      for(;;) {
        const result=await call<{done:boolean;status:AbuseStatus}>("paged","inventory");
        steps++;
        if(result.done) {
          assert.equal(result.status.usage.r2Bytes,1001);
          return steps;
        }
      }
    };
    assert.ok(await inventory()>=3,"two R2 pages and the repo completion step are required");
    await call("paged","reset-inventory");
    assert.ok(await inventory()>=3);
  });

  await t.test("operator, verified staff, paying, and older tenants are exempt",async()=>{
    for(const tenant of ["operator","staff","paying","older"]) {
      await call(tenant,"init",{id:tenant,identity:tenant==="operator"?{kind:"operator_made"}:tenant==="staff"?{email:"staff@camelai.com"}:undefined});
      if(tenant==="paying") await call(tenant,"purchase");
      if(tenant==="older") await call(tenant,"age",{ms:8*86_400_000});
      assert.equal((await call(tenant,"status")).eligible,false);
      for(let i=0;i<5;i++) await call(tenant,"run",{id:String(i)});
      await call(tenant,"storage",{objects:[{key:"over",bytes:5000}]});
    }
    await call("unverified-staff","init",{id:"unverified-staff",identity:{email:"not-staff@camelai.com",verified:false,provider:"password"}});
    assert.equal((await call("unverified-staff","status")).eligible,true);
    await call("operator","identity",{identity:{kind:"self_serve",email:"oauth@example.com",verified:true,provider:"google",existingOnly:true}});
    assert.equal((await call("operator","status")).exemption,"operator");
  });

  await t.test("concurrent VM boots reserve the remaining compute budget",async()=>{
    await call("vm-budget","init",{id:"vm-budget"});
    await call("vm-budget","vm",{id:"budget-one"});
    await call("vm-budget","vm",{id:"budget-two"},429);
    await call("vm-budget","finish-vm",{id:"budget-one"});
    await call("vm-budget","vm",{id:"budget-two"});
  });

  await t.test("VM minutes block boot and severe overage suspends and stops every registered VM",async()=>{
    await call("vms","init",{id:"vms"});
    await call("vms","raise",{vmMinutesPerDay:2});
    await call("vms","vm",{id:"vm-one"});
    await call("vms","vm",{id:"vm-two"});
    await call("vms","advance-vms",{ms:300_000});
    await call("vms","vm",{id:"vm-three"},429);
    const suspended=await call("vms","alarm");
    assert.equal(suspended.suspended,true);
    assert.match(suspended.reason!,/VM usage/);
    for(const id of ["vm-one","vm-two"]) {
      const response=await worker.fetch("https://test/vms/vm-stopped",{method:"POST",body:JSON.stringify({id})});
      assert.deepEqual(await response.json(),{stopped:true});
    }
    await call("vms","run",{id:"blocked"},403);
    const restored=await call("vms","unsuspend");
    assert.equal(restored.suspended,false);
    assert.equal(restored.alerts[0]?.operator,"operator@example.com");
    await call("vms","raise",{vmMinutesPerDay:20});
    await call("vms","vm",{id:"restored"});
  });

  await t.test("operator suspension is enforced in log mode, stops tracked VMs, and is lifted by unsuspend",async()=>{
    const tenant="manual-log";
    await call(tenant,"init",{id:tenant});
    await call(tenant,"config",{config:{AUTO_SUSPEND_MODE:"log"}});
    await call(tenant,"raise",{vmMinutesPerDay:20});
    await call(tenant,"vm",{id:"manual-log-vm"});
    await call(tenant,"manual-suspend",{reason:"  "},400);
    const suspended=await call<AbuseStatus&{vmsStopping:string[];vmLookupFailures:number}>(tenant,"manual-suspend",{reason:"Confirmed abuse report"});
    assert.equal(suspended.autoSuspendMode,"log");
    assert.equal(suspended.anomalyEligible,true);
    assert.equal(suspended.suspended,true);
    assert.equal(suspended.suspensionKind,"manual");
    assert.equal(suspended.suspensionEnforced,true);
    assert.equal(suspended.reason,"Confirmed abuse report");
    assert.equal(typeof suspended.suspendedAt,"number");
    assert.deepEqual(suspended.vmsStopping,["manual-log-vm"]);
    assert.ok(suspended.alerts.some(event=>event.kind==="operator_suspended" && event.operator==="operator@example.com" && event.reason==="Confirmed abuse report"));
    const denied=await worker.fetch(`https://test/${tenant}/run`,{method:"POST",body:JSON.stringify({id:"blocked"})});
    assert.equal(denied.status,403);
    const deniedError=((await denied.json()) as {error:{code:string;message:string}}).error;
    assert.equal(deniedError.code,"tenant_suspended");
    assert.equal(deniedError.message,"This account is suspended. Contact support.","the operator's reason is not shown to the customer");
    await call(tenant,"vm",{id:"manual-log-new"},403);
    await call(tenant,"storage",{objects:[{key:"blocked",bytes:1}]},403);
    await call(tenant,"alarm");
    assert.deepEqual(await call(tenant,"vm-stopped",{id:"manual-log-vm"}),{stopped:true});
    assert.ok((await call<{calls:number}>(tenant,"vm-stop-calls",{id:"manual-log-vm"})).calls>=1);
    const restored=await call(tenant,"unsuspend");
    assert.equal(restored.suspended,false);
    assert.equal(restored.suspensionKind,null);
    assert.equal(restored.suspensionEnforced,false);
    assert.ok(restored.alerts.some(event=>event.kind==="unsuspended" && event.operator==="operator@example.com"));
    await call(tenant,"run",{id:"after-restore"});
    await call(tenant,"vm",{id:"manual-log-after"});
  });

  await t.test("operator suspension blocks exempt accounts and stops VMs they never registered",async()=>{
    const tenant="manual-exempt";
    await call(tenant,"init",{id:tenant});
    await call(tenant,"config",{config:{AUTO_SUSPEND_MODE:"log"}});
    const paid=await call(tenant,"purchase");
    assert.equal(paid.exemption,"purchase");
    assert.equal(paid.anomalyEligible,false);
    await call(tenant,"vm",{id:"exempt-vm"});
    assert.equal((await call<{vms:number}>(tenant,"state-counts")).vms,0,"exempt VMs are not registered at admission");
    await call(tenant,"add-repo",{id:"repo_exempt",lineage:"lineage"});
    await call(tenant,"vm-running",{ids:["exempt-vm"]});
    const suspended=await call<AbuseStatus&{vmsStopping:string[];vmLookupFailures:number}>(tenant,"manual-suspend",{reason:"Chargeback fraud"});
    assert.equal(suspended.suspensionEnforced,true);
    assert.deepEqual(suspended.vmsStopping,["exempt-vm"]);
    assert.equal(suspended.vmLookupFailures,0);
    await call(tenant,"run",{id:"exempt-blocked"},403);
    await call(tenant,"vm",{id:"exempt-new"},403);
    await call(tenant,"alarm");
    assert.deepEqual(await call(tenant,"vm-stopped",{id:"exempt-vm"}),{stopped:true});
    assert.equal((await call<{vms:number}>(tenant,"state-counts")).vms,0);
    await call(tenant,"vm-running",{ids:[]});
    await call(tenant,"unsuspend");
    await call(tenant,"run",{id:"exempt-restored"});
    await call(tenant,"vm",{id:"exempt-restored-vm"});
  });

  await t.test("egress requires sustained aggregate VM traffic, not one spike",async()=>{
    await call("egress","init",{id:"egress"});
    await call("egress","raise",{vmMinutesPerDay:100});
    await call("egress","vm",{id:"egress-one"});
    await call("egress","vm",{id:"egress-two"});
    const base=Date.now();
    await call("egress","sample",{id:"egress-one",bytes:0,at:base});
    await call("egress","sample",{id:"egress-two",bytes:0,at:base});
    for(let minute=1;minute<=3;minute++) {
      await call("egress","sample",{id:"egress-one",bytes:minute*60,at:base+minute*60_000});
      const status=await call("egress","sample",{id:"egress-two",bytes:minute*60,at:base+minute*60_000});
      assert.equal(status.suspended,minute===3);
    }
    assert.match((await call("egress","status")).reason!,/egress/);
  });
});
}
