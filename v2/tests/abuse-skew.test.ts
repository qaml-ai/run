import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

test("new TenantDO run admission survives an old console directory without persisting exemption",{timeout:120_000},async t=>{
  const dir=mkdtempSync(join(tmpdir(),"abuse-skew-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const config=join(dir,"wrangler.json");
  writeFileSync(config,JSON.stringify({name:"abuse-skew-test",main:fileURLToPath(new URL("./fixtures/abuse-skew-worker.ts",import.meta.url)),compatibility_date:"2026-11-05",compatibility_flags:["nodejs_compat","enhanced_error_serialization"],vars:{ADMIN_SECRET:"fixture",VAULT_SECRET:"fixture"},durable_objects:{bindings:[{name:"TENANT_DO",class_name:"TenantDO"},{name:"LEGACY_CONSOLE_DO",class_name:"LegacyConsoleDO"}]},migrations:[{tag:"v1",new_sqlite_classes:["TenantDO","LegacyConsoleDO"]}]}));
  const worker=await unstable_startWorker({config,dev:{persist:false,logLevel:"none",server:{hostname:"127.0.0.1",port:0},inspector:false}});
  t.after(()=>worker.dispose());
  const response=await worker.fetch("https://skew.test/",{signal:AbortSignal.timeout(20_000)});
  assert.equal(response.status,200,await response.clone().text());
  assert.deepEqual(await response.json(),{acquired:true,identity:null});
});
