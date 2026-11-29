import assert from "node:assert/strict";
import { mkdtempSync,rmSync,writeFileSync } from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {test} from "node:test";
import {unstable_startWorker} from "wrangler";
import type {AbuseStatus} from "../worker/src/abuse-controls.ts";

test("durable tenant abuse admission, exemptions, suspension and recovery",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"abuse-controls-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const config=join(dir,"wrangler.json");
  writeFileSync(config,JSON.stringify({name:"abuse-controls-test",main:fileURLToPath(new URL("./fixtures/abuse-controls-worker.ts",import.meta.url)),compatibility_date:"2026-11-05",compatibility_flags:["nodejs_compat","enhanced_error_serialization"],vars:{ADMIN_SECRET:"test",VAULT_SECRET:"test",NEW_TENANT_RUNS_PER_DAY:"3",NEW_TENANT_R2_BYTES:"1000",NEW_TENANT_VM_MINUTES_PER_DAY:"1",ABUSE_EGRESS_BYTES_PER_MINUTE:"100",ABUSE_EGRESS_SUSTAINED_MINUTES:"3"},r2_buckets:[{binding:"MEDIA_BUCKET",bucket_name:"abuse-inventory-test"}],durable_objects:{bindings:[{name:"TENANT_DO",class_name:"AbuseTestTenant"},{name:"CAMELFS_LINEAGE_DO",class_name:"AbuseTestLineage"}]},migrations:[{tag:"v1",new_sqlite_classes:["AbuseTestTenant","AbuseTestLineage"]}]}));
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
