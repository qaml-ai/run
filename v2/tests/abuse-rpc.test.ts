import assert from "node:assert/strict";
import { test } from "node:test";
import { compatibleTenantStub, getTenantStub } from "../worker/src/tenant-rpc.ts";
import { abuseConfig } from "../worker/src/abuse-controls.ts";
import { abuseMeteredBucket } from "../worker/src/abuse-storage.ts";
import { ApiError, type Env, type RpcStub } from "../worker/src/types.ts";
import type { TenantDO } from "../worker/src/tenant-do.ts";

test("RPC callables are invoked without resolving remote bind or apply properties",async()=>{
  const called:string[]=[];
  const remote=(name:string,result:unknown)=>new Proxy(()=>result,{
    get(){throw new Error("RPC function properties must not be resolved");},
    apply(target,thisArg,args){called.push(name);return Reflect.apply(target,thisArg,args);},
  });
  const tenant=compatibleTenantStub({
    getProfile:remote("profile",{id:"test"}),
    getAbuseStatus:remote("abuse",{eligible:true}),
  } as unknown as RpcStub<TenantDO>,"test");
  assert.deepEqual(await tenant.getProfile(),{id:"test"});
  assert.equal((await tenant.getAbuseStatus()).eligible,true);
  assert.deepEqual(called,["profile","abuse"]);
});

test("old or unavailable TenantDO abuse methods fail open without affecting billing RPCs", async () => {
  for (const unavailable of [{}, new Proxy({}, { get: (_target,method) => async () => { throw new Error(`The RPC receiver does not implement the method "${String(method)}".`); } }), new Proxy({}, {get:()=>async()=>{throw {status:404,code:"method_not_found",message:"RPC method does not exist"};}})]) {
    const tenant = compatibleTenantStub(unavailable as RpcStub<TenantDO>, "test");
    await tenant.configureAbuseIdentity({ kind: "self_serve", email: null, verified: false, provider: "password" });
    await tenant.assertAbuseAdmission();
    await tenant.assertAccountAccess();
    await tenant.admitAbuseRun("run");
    await tenant.admitAbuseVm("vm", "lineage");
    await tenant.finishAbuseVm("vm");
    await tenant.admitAbuseStorage([{ key: "key", bytes: 10 }]);
    await tenant.preserveAbuseStorage([{ key: "key", bytes: 10 }]);
    assert.deepEqual(await tenant.beginAbuseStorageWrites([{key:"key",bytes:10}]),[]);
    await tenant.finishAbuseStorageWrites(["token"]);
    await tenant.cancelAbuseStorageWrites(["token"]);
    assert.equal(await tenant.beginAbuseStorageWrite("key", 10), "");
    assert.equal(await tenant.beginAbuseStorageDelete("key"), "");
    await tenant.finishAbuseStorageWrite("token");
    await tenant.cancelAbuseStorageWrite("token");
    await tenant.failAbuseStorageWrite("token");
    await tenant.recordAbuseStorageSize("key", 0);
    assert.equal((await tenant.getAbuseStatus()).exemption, "unavailable");
    assert.equal((await tenant.sampleAbuseVm("vm")).eligible, false);
    assert.equal((await tenant.getAbuseStorageReconciliation("key")).pending, true);
    assert.equal(await tenant.reconcileAbuseStorage("key", 0, 0), false);
    assert.equal(await tenant.getAbuseRegistration("test"), undefined);
    for (const operation of [() => tenant.suspendAbuse("Reviewed"), () => tenant.unsuspendAbuse(), () => tenant.resetAbuseUsage(), () => tenant.raiseAbuseQuota({runsPerDay:500}), () => tenant.inventoryAbuseStorage(), () => tenant.consoleIdentityInventory(),()=>tenant.forceRetireAbuseVm("vm","Reviewed"),()=>tenant.markAbuseOperator("operator")]) {
      await assert.rejects(operation, error => error instanceof ApiError && error.code === "abuse_upgrade_pending");
    }
  }
  const tenant = compatibleTenantStub({ getProfile: async () => { throw new Error("billing unavailable"); } } as unknown as RpcStub<TenantDO>, "test");
  await assert.rejects(() => tenant.getProfile(), /billing unavailable/);
});

test("operator actions preserve backend failures instead of labeling them as version skew",async()=>{
  for(const message of ["Checkpoint storage is unavailable","Snapshot retry is not implemented","The RPC receiver does not implement the method \"unsuspendAbuse\"."]) {
    const backendFailure={status:503,code:"snapshot_unavailable",message};
    for(const method of ["suspendAbuse","unsuspendAbuse","raiseAbuseQuota","resetAbuseUsage","inventoryAbuseStorage","consoleIdentityInventory","forceRetireAbuseVm","markAbuseOperator"] as const) {
      const tenant=compatibleTenantStub({[method]:async()=>{throw backendFailure;}} as unknown as RpcStub<TenantDO>,"test");
      const invoke=tenant[method] as (...args:unknown[])=>Promise<unknown>;
      await assert.rejects(()=>invoke(),error=>error instanceof ApiError && error.status===503 && error.code===backendFailure.code && error.message===backendFailure.message);
    }
  }
  const unexpected=new Error("Storage recovery is not implemented");
  const tenant=compatibleTenantStub({unsuspendAbuse:async()=>{throw unexpected;}} as unknown as RpcStub<TenantDO>,"test");
  await assert.rejects(()=>tenant.unsuspendAbuse(),error=>error===unexpected);
});

test("quota and suspension rejections survive the compatibility boundary", async () => {
  for (const [status, code] of [[429,"new_tenant_run_quota"],[403,"tenant_suspended"]] as const) {
    const tenant = compatibleTenantStub({ admitAbuseRun: async () => { throw {status,code,message:"Denied"}; } } as unknown as RpcStub<TenantDO>, "test");
    await assert.rejects(() => tenant.admitAbuseRun("run"), error => error instanceof ApiError && error.status===status && error.code===code);
  }
  const suspended = compatibleTenantStub({ assertAccountAccess: async () => { throw {status:403,code:"tenant_suspended",message:"This account is suspended. Contact support."}; } } as unknown as RpcStub<TenantDO>, "test");
  await assert.rejects(() => suspended.assertAccountAccess(), error => error instanceof ApiError && error.status===403 && error.code==="tenant_suspended");
  assert.equal(abuseConfig({} as Env).autoSuspendMode, "log");
});

test("R2 writes still complete when an old or broken metering RPC cannot reserve", async () => {
  for (const stub of [{}, {beginAbuseStorageWrite:async()=>{throw new Error("SQLite unavailable");}}, {beginAbuseStorageWrite:async()=>"",beginAbuseStorageDelete:async()=>""}]) {
    const env = { TENANT_DO: { idFromName: () => ({}), get: () => stub } } as unknown as Env;
    const written: string[] = [];
    const raw = { put: async (key: string) => { written.push(key); return {key}; }, delete: async () => {}, head:async()=>{throw new Error("Exempt writes must not reconcile");} } as unknown as R2Bucket;
    const bucket = abuseMeteredBucket(env,"test",raw);
    await bucket.put("allowed","data");
    await bucket.delete("allowed");
    assert.deepEqual(written,["allowed"]);
    assert.equal((await getTenantStub(env,"test").getAbuseStatus()).eligible,false);
  }
});

test("R2 writes and deletes survive a failing metering namespace factory",async()=>{
  const env={TENANT_DO:{idFromName:()=>{throw new Error("Namespace unavailable");}}} as unknown as Env;
  const calls:string[]=[];
  const bucket=abuseMeteredBucket(env,"test",{put:async()=>{calls.push("put");return {};},delete:async()=>{calls.push("delete");}} as unknown as R2Bucket);
  await bucket.put("key","data"); await bucket.delete("key");
  assert.deepEqual(calls,["put","delete"]);
});
