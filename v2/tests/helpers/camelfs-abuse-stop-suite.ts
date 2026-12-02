import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { durableTaskConfig, type DurableTaskEngine } from "./durable-task-engines.ts";

export function camelfsAbuseStopSuite(engine: DurableTaskEngine): void {
  test(`abuse stop caps retries, preserves data and resumes through operator recovery (${engine})`, {timeout:120_000}, async t => {
  const dir = mkdtempSync(join(tmpdir(), "camelfs-abuse-stop-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let failSnapshot = true;
  let snapshotFailureStatus = 503;
  let unmounts = 0;
  let pauses = 0;
  let dirty = true;
  let snapshots = 0;
  let resumes = 0;
  let fixtureVmResumes = 0;
  let pauseStatus=200;
  let statsStatus=200;
  let snapshotLost=false;
  let failUnmount=false;
  let holdProbe=false;
  let holdResume=false;
  let probeBlocked:(()=>void)|undefined;
  let resumeBlocked:(()=>void)|undefined;
  let heldProbe:ServerResponse|undefined;
  let heldResume:ServerResponse|undefined;
  let pausesDuringResume=0;
  const daemon = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/pause") { pauses++; if(heldResume) pausesDuringResume++; res.statusCode=pauseStatus; res.end(pauseStatus===200?"{}":JSON.stringify({error:{code:pauseStatus===410?"vm_lost":"not_found",message:"Missing pause"}})); }
    else if (req.url?.startsWith("/stats")) {
      if(holdProbe && req.headers["x-camel-vm-id"]==="fixture-vm") { heldProbe=res; probeBlocked?.(); return; }
      const status=req.headers["x-camel-vm-id"]==="live-vm"?200:statsStatus;
      res.statusCode=status; res.end(status===200?JSON.stringify({egressBytes:0}):JSON.stringify({error:{code:status===410?"vm_lost":"not_found",message:"Missing VM"}}));
    }
    else if (req.url === "/resume") {
      resumes++;
      if (req.headers["x-camel-vm-id"] === "fixture-vm") {
        fixtureVmResumes++;
        if (holdResume) {
          heldResume = res;
          resumeBlocked?.();
          return;
        }
      }
      res.end("{}");
    }
    else if (req.url === "/collect_delta" && snapshotLost) {
      res.statusCode=410;
      res.end(JSON.stringify({error:{code:"vm_lost",message:"Checkpoint session is gone"}}));
    }
    else if (req.url === "/collect_delta" && failSnapshot) {
      snapshots++;
      res.statusCode = snapshotFailureStatus;
      res.end(JSON.stringify({ error: { code: "snapshot_unavailable", message: "Retry snapshot" } }));
    } else if (req.url === "/collect_delta") res.end(JSON.stringify({ puts: [{ path: "kept.txt", mode: 420, base64: Buffer.from("precious data").toString("base64") }], deletes: [], deltaId: "snapshot" }));
    else if (req.url === "/unmount") { unmounts++; dirty = false; res.statusCode=failUnmount?503:200; res.end("{}"); }
    else res.end("{}");
  });
  await new Promise<void>(resolve => daemon.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => daemon.close(error => error ? reject(error) : resolve())));
  const address = daemon.address();
  assert.ok(address && typeof address === "object");
  const config = join(dir, "wrangler.json");
  const tasks = durableTaskConfig(engine, [
    { name: "camelfs-abuse-stop-abuse-stop", binding: "ABUSE_STOP_WORKFLOW", class_name: "AbuseStopWorkflow" },
    { name: "camelfs-abuse-stop-abuse-unsuspend", binding: "ABUSE_UNSUSPEND_WORKFLOW", class_name: "AbuseUnsuspendWorkflow" },
  ]);
  writeFileSync(config, JSON.stringify({
    name: `camelfs-abuse-stop-test-${engine}`,
    main: fileURLToPath(new URL("../fixtures/camelfs-abuse-stop-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05", compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET: "test", VAULT_SECRET: "fixture-vault-secret-32-bytes-min!!", CAMELFS_CONTAINER_URL: `http://127.0.0.1:${address.port}`, CAMELFS_CONTAINER_TOKEN: "fixture-token", CAMELFS_SELF_URL: "https://fixture.test", DEFAULT_MODEL: "mock/default", AUTO_SUSPEND_MODE:"enforce",NEW_TENANT_VM_MINUTES_PER_DAY:"1", ...tasks.vars },
    r2_buckets: [{ binding: "CAMELFS_BUCKET", bucket_name: "camelfs-abuse-stop" }],
    durable_objects: { bindings: [{ name: "TENANT_DO", class_name: "TenantDO" }, { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" }, ...tasks.durableObjects] },
    ...(tasks.workflows.length ? { workflows: tasks.workflows } : {}),
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "CamelfsLineageDO", ...tasks.sqliteClasses] }],
  }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());
  const call = async <T>(action: string, status = 200): Promise<T> => {
    const response = await worker.fetch(`https://fixture.test/${action}`, { signal: AbortSignal.timeout(20_000) }).catch((error: unknown) => {
      throw new Error(`fixture action ${action}: ${error instanceof Error ? error.message : String(error)}`);
    });
    assert.equal(response.status, status, await response.clone().text());
    return response.json() as Promise<T>;
  };
  type State = { state: string; sync_failures: number; abuse_stop_requested: number; billed_ms:number;created_at:number;last_active_at:number };
  await call("init");
  const initialState=await call<State>("state");
  for(const status of [404,503,410]) {
    statsStatus=status;
    if(status===410) assert.equal((await call<{stopped:boolean}>("abuse-observation")).stopped,true);
    else await call("abuse-observation",status);
    assert.deepEqual(await call<State>("state"),initialState,"observation cannot mutate or retire a VM");
    assert.equal(unmounts,0,"observation cannot unmount an old or missing daemon session");
    assert.equal(pauses,0);
    assert.equal(resumes,0);
  }
  statsStatus=200;
  assert.deepEqual(await call("abuse-observation"),{stopped:false,egressBytes:0});
  await call("suspend");
  await call("exec-empty",403);
  await call("mode-log");
  await call("exec-empty",400);
  await call("exhaust-vm-quota");
  await call("exec-empty",429);
  await call("mode-enforce");
  await call("purchase");
  await call("exec-empty",400);
  await call("self-serve");
  await call("unsuspend");
  await call("suspend");
  await call("abuse-stop", 503);
  assert.ok(pauses > 0);
  assert.equal((await call<State>("state")).abuse_stop_requested, 1);
  for (let i = 0; i < 3; i++) await call("alarm");
  await call("normal-stop", 409);
  // Capped recovery retains the workspace without hammering a broken snapshot endpoint.
  for (let i = 0; i < 6; i++) {
    await call("alarm");
    await call("normal-stop", 409);
  }
  const retained = await call<State>("state");
  assert.equal(retained.state, "running");
  assert.equal(retained.sync_failures, 5);
  assert.equal(snapshots, 5);
  assert.equal((await call<{recoveryRequired:boolean}>("abuse-stats")).recoveryRequired,true);
  const recoveryStatus=await call<{recoveryRequiredVms:Array<{vmId:string}>}>("tenant-alarm");
  assert.equal(recoveryStatus.recoveryRequiredVms[0]?.vmId,"fixture-vm");
  assert.equal(unmounts, 0);
  assert.equal(dirty, true);
  failSnapshot = false;
  const beforeRecoveryResumes=resumes;
  await call("unsuspend");
  assert.equal(resumes,beforeRecoveryResumes+1);
  assert.equal((await call<State>("state")).abuse_stop_requested,0);
  await call("clear-busy");
  await call("normal-stop");
  assert.equal((await call<State>("state")).state, "stopped");
  assert.equal(unmounts, 1);
  assert.equal((await call<{ content: string }>("read")).content, "precious data");
  await call("reject-vm", 429);
  assert.equal((await call<{ holder: string }>("lease")).holder, "other-holder", "rejected VM admission must release its ref lease");

  // Normal reaping can discard an oversized delta, but an abuse checkpoint must
  // retain the paused workspace for operator recovery even when it returns 413.
  await call("reset-vm");
  failSnapshot = true;
  snapshotFailureStatus = 413;
  await call("suspend");
  const beforeOversizedUnmounts = unmounts;
  const beforeOversizedSnapshots = snapshots;
  await call("abuse-stop", 503);
  for (let i = 0; i < 3; i++) await call("alarm");
  await call("normal-stop", 409);
  assert.equal((await call<State>("state")).sync_failures, 5);
  assert.equal((await call<State>("state")).state, "running");
  assert.equal(unmounts, beforeOversizedUnmounts);
  await call("alarm");
  assert.equal(snapshots - beforeOversizedSnapshots, 5);
  failSnapshot = false;
  snapshotFailureStatus = 503;
  await call("unsuspend");

  // A tenant at 55/60 recorded minutes must not be suspended for a lost VM's
  // five-hour unobserved interval, even while another VM remains alive.
  await call("reset-vm");
  await call("add-live-vm");
  await call("recorded-55");
  const observed=await call<{suspended:boolean;usage:{vmMinutes:number}}>("tenant-status");
  assert.equal(observed.suspended,false);
  assert.ok(observed.usage.vmMinutes>=55 && observed.usage.vmMinutes<56,"status reads cannot confirm unobserved VM time");
  statsStatus=410;
  const lost=await call<{suspended:boolean;usage:{vmMinutes:number}}>("tenant-alarm");
  assert.equal(lost.suspended,false);
  assert.ok(lost.usage.vmMinutes>=55 && lost.usage.vmMinutes<56);
  assert.equal((await call<State>("state")).state,"lost");
  statsStatus=200;

  for(const unavailable of [404,410]) {
    await call("reset-vm");
    pauseStatus=unavailable;
    await call("abuse-stop");
    assert.equal((await call<State>("state")).state,"lost");
  }
  pauseStatus=200;
  await call("reset-vm");
  failSnapshot=true;
  await call("suspend");
  await call("abuse-stop",503);
  const beforeRetire=unmounts;
  await call("force-retire");
  const retired=await call<State>("state");
  assert.equal(retired.state,"lost");
  assert.equal(retired.billed_ms,retired.last_active_at-retired.created_at,"force retirement records the final unbilled duration");
  assert.equal(unmounts,beforeRetire+1);
  snapshotLost=true;
  failUnmount=true;
  for(const action of ["abuse-stop","normal-stop"]) {
    await call("reset-vm");
    await call("age-vm");
    const beforeLostStop:number=unmounts;
    await call(action);
    assert.equal((await call<State>("state")).state,"lost");
    assert.equal(unmounts,beforeLostStop,"a lost checkpoint must not attempt another unmount");
    const status=await call<{usage:{vmMinutes:number}}>("tenant-status");
    assert.ok(status.usage.vmMinutes<1,"lost checkpoint time must not be charged");
  }
  snapshotLost=false;
  failUnmount=false;
  await call("reset-vm");
  await call("suspend");
  await call("abuse-stop",503);
  holdProbe=true;
  const probeSeen=new Promise<void>(resolve=>{probeBlocked=resolve;});
  const pendingAlarm=call("tenant-alarm");
  await probeSeen;
  holdResume=true;
  const resumeSeen=new Promise<void>(resolve=>{resumeBlocked=resolve;});
  const pendingRecovery=call("unsuspend");
  await resumeSeen;
  const queuedStop=call("normal-stop",503);
  await call("state");
  const beforeRecoveryPauses=pauses;
  holdProbe=false;
  heldProbe!.end(JSON.stringify({egressBytes:0}));
  heldProbe=undefined;
  await pendingAlarm;
  assert.equal(pauses,beforeRecoveryPauses,"an in-flight alarm must not start a stop during recovery");
  holdResume=false;
  heldResume!.end("{}");
  heldResume=undefined;
  await pendingRecovery;
  await queuedStop;
  assert.equal(pausesDuringResume,0);
  assert.equal((await call<State>("state")).abuse_stop_requested,0);
  assert.equal((await call<{suspended:boolean}>("tenant-status")).suspended,false);

  for(const exemption of ["purchase","operator"]) {
    await call("self-serve");
    await call("reset-vm");
    await call("suspend");
    await call("abuse-stop",503);
    // A tenant alarm during suspension can also pause live-vm for recovery.
    const beforeExemptResume = fixtureVmResumes;
    await call(exemption);
    const exempt=await call<{eligible:boolean}>("tenant-alarm");
    assert.equal(exempt.eligible,false);
    assert.equal((await call<State>("state")).abuse_stop_requested,0,`${exemption} must clear the existing pause before dropping accounting`);
    assert.equal(fixtureVmResumes, beforeExemptResume + 1, `${exemption} must resume fixture-vm exactly once`);
  }
  const inventory=await call<{done:boolean;skipped:number;objects:Array<{key:string;bytes:number}>}>("pruned-inventory");
  assert.equal(inventory.done,true);
  assert.equal(inventory.skipped,1,"a pruned blob is reported and does not block the inventory");
  assert.ok(inventory.objects.length>0,"existing objects remain counted alongside the pruned blob");

  await call("reset-vm");
  statsStatus=404;
  const beforeEnforcedCleanup=unmounts;
  assert.equal((await call<{stopped:boolean}>("abuse-stats")).stopped,true);
  assert.equal((await call<State>("state")).state,"lost");
  assert.equal(unmounts,beforeEnforcedCleanup+1,"enforcement still retires an incompatible daemon");
});
}
