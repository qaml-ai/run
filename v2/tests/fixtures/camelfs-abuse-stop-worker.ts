import { CamelfsLineageDO as RuntimeLineageDO } from "../../worker/src/camelfs/lineage-do.ts";
import { TenantDO as RuntimeTenantDO } from "../../worker/src/tenant-do.ts";
import { ApiError, extractApiError } from "../../worker/src/types.ts";
import { AbuseStopWorkflow as RuntimeStop, AbuseUnsuspendWorkflow as RuntimeUnsuspend } from "../../worker/src/abuse-workflows.ts";
import { FAST_ABUSE_RETRIES, settleAbuseWorkflows } from "../helpers/abuse-workflows.ts";
import { registerDurableWorkflow } from "../../worker/src/lib/durable-task.ts";
import { DurableTaskDO as RuntimeDurableTaskDO } from "../../worker/src/lib/durable-task-do.ts";
import { middayQuotaDayKey, middayQuotaDayShift } from "../helpers/quota-day.ts";

export class AbuseStopWorkflow extends RuntimeStop { protected override readonly retries = FAST_ABUSE_RETRIES; }
export class AbuseUnsuspendWorkflow extends RuntimeUnsuspend { protected override readonly retries = FAST_ABUSE_RETRIES; }
// The same classes on the durable_object engine, when the test selects it (no Workflows bound then).
registerDurableWorkflow("abuse_stop", AbuseStopWorkflow as never);
registerDurableWorkflow("abuse_unsuspend", AbuseUnsuspendWorkflow as never);
export class DurableTaskDO extends RuntimeDurableTaskDO {}

export class TenantDO extends RuntimeTenantDO {
  // Pin the quota day away from UTC midnight (tests/helpers/quota-day.ts); usage rows below use its key.
  protected override readonly abuseControlsOptions = { quotaDayShiftMs: middayQuotaDayShift() };
  async fixture(action: string): Promise<void> {
    if (action === "suspend") this.ctx.storage.sql.exec("UPDATE abuse_state SET reason='fixture suspension',suspended_at=?", Date.now());
    if (action === "reject-vm") this.ctx.storage.kv.put("reject-vm", true);
    // 55 minutes nobody observed: no sampling ran in them (the runtime's alarm never samples here, see alarm() below).
    if (action === "age-vm") this.ctx.storage.sql.exec("UPDATE abuse_vms SET accounted_at=accounted_at-? WHERE id='fixture-vm'",55*60_000);
    if (action === "recorded-55") {
      await this.raiseAbuseQuota({vmMinutesPerDay:60},"fixture");
      this.ctx.storage.sql.exec("INSERT INTO abuse_daily(day,vm_ms) VALUES(?,?) ON CONFLICT(day) DO UPDATE SET vm_ms=excluded.vm_ms",middayQuotaDayKey(),55*60_000);
      this.ctx.storage.sql.exec("UPDATE abuse_vms SET accounted_at=accounted_at-? WHERE id='fixture-vm'",300*60_000);
    }
    if (action === "allow-vm") this.ctx.storage.kv.delete("reject-vm");
    if (action === "mode-log") this.env.AUTO_SUSPEND_MODE="log";
    if (action === "mode-enforce") this.env.AUTO_SUSPEND_MODE="enforce";
    if (action === "exhaust-vm-quota") this.ctx.storage.sql.exec("INSERT INTO abuse_daily(day,vm_ms) VALUES(?,?) ON CONFLICT(day) DO UPDATE SET vm_ms=excluded.vm_ms",middayQuotaDayKey(),60_000);
    if (action === "alarm") { await this.makeAlarmJobsDue(); await super.alarm(); await settleAbuseWorkflows(this,"stop"); }
    if (action === "purchase") this.ctx.storage.sql.exec("INSERT INTO credit_ledger(id,ref_id,amount_usd,kind,created_at) VALUES('fixture-payment','stripe:fixture',10,'purchase',?)",Date.now());
    if (action === "operator") await this.configureAbuseIdentity({kind:"operator_made",email:"operator@example.com",verified:true,provider:"github"});
    if (action === "self-serve") {
      this.ctx.storage.sql.exec("DELETE FROM credit_ledger WHERE id='fixture-payment'; UPDATE abuse_state SET identity=NULL,eligibility=NULL WHERE id=1");
      await this.configureAbuseIdentity({kind:"self_serve",email:"test@example.com",verified:true,provider:"github"});
    }
  }
  /**
   * The test runs this object's alarm by hand (the "alarm" action above), so the runtime's own alarm does nothing. It
   * would fire on whatever schedule the last step left (a finished abuse Workflow asks for a recheck a second out, a
   * recovery five seconds out, and moving the job later does not hold: an earlier request wins) and sample the VMs
   * between two steps. After age-vm that sample finds the VM alive and charges the 55 unobserved minutes ("lost
   * checkpoint time must not be charged"); after recorded-55 it charges the five hours and suspends the tenant.
   */
  override async alarm(): Promise<void> {}
  override async admitAbuseVm(id: string, lineage: string): Promise<{ vmTimeCounted: boolean }> {
    if (this.ctx.storage.kv.get("reject-vm")) throw new ApiError(429, "tenant_vm_quota", "VM quota reached");
    return super.admitAbuseVm(id, lineage);
  }
}

export class CamelfsLineageDO extends RuntimeLineageDO {
  async fixture(action: string): Promise<unknown> {
    const tenant = this.env.TENANT_DO.getByName("fixture-tenant") as unknown as TenantDO;
    if (action === "init") {
      await tenant.initTenant({ tenantId: "fixture-tenant", name: "Fixture", keyId: "key", keyHash: "hash", keyPrefix: "test" });
      await tenant.configureAbuseIdentity({ kind: "self_serve", email: "test@example.com", provider: "github", verified: true });
      const created = await this.createLineage({ lineage: "fixture", tenantId: "fixture-tenant" });
      const lease = await this.leaseRef({ holder: "fixture" });
      const now = Date.now();
      this.ctx.storage.sql.exec(`INSERT INTO vms(vm_id,ref,holder,lease_epoch,state,head_commit,vcpus,memory_mib,idle_timeout_s,created_at,last_active_at,lease_expires_at,busy_until)
        VALUES('fixture-vm',?,'fixture',?,'running',?,2,2048,300,?,?,?,?)`, created.defaultRef, lease.epoch, created.commit, now, now, now + 600_000, now + 600_000);
      await tenant.admitAbuseVm("fixture-vm", "fixture");
      return created;
    }
    if (action === "suspend") { await tenant.fixture("suspend"); return null; }
    if (action === "mode-log" || action === "mode-enforce" || action === "exhaust-vm-quota") { await tenant.fixture(action); return null; }
    if (action === "unsuspend") { await tenant.unsuspendAbuse("Reviewed", "fixture"); await settleAbuseWorkflows(tenant); return null; }
    if (action === "force-retire") return tenant.forceRetireAbuseVm("fixture-vm","Failed checkpoint","fixture");
    if (action === "age-vm") { await tenant.fixture("age-vm"); return null; }
    if (action === "recorded-55") { await tenant.fixture(action); return null; }
    if (action === "reset-vm") {
      await tenant.unsuspendAbuse("Reset fixture", "fixture");
      await settleAbuseWorkflows(tenant);
      await tenant.fixture("allow-vm");
      this.ctx.storage.sql.exec("UPDATE refs SET lease_holder=NULL,lease_expires_at=0");
      const lease=await this.leaseRef({holder:"fixture"});
      this.ctx.storage.sql.exec("UPDATE vms SET state='running',abuse_stop_requested=0,sync_failures=0,lease_epoch=?,lease_expires_at=?,head_commit=?,busy_until=0 WHERE vm_id='fixture-vm'",lease.epoch,lease.expiresAt,lease.commit);
      await tenant.admitAbuseVm("fixture-vm","fixture");
      return null;
    }
    if (action === "tenant-alarm") { await tenant.fixture("alarm"); return tenant.getAbuseStatus(); }
    if (action === "purchase" || action === "operator" || action === "self-serve") { await tenant.fixture(action); return null; }
    if (action === "tenant-status") return tenant.getAbuseStatus();
    if (action === "add-live-vm") {
      await tenant.raiseAbuseQuota({vmMinutesPerDay:2},"fixture");
      this.ctx.storage.sql.exec(`INSERT INTO vms(vm_id,ref,holder,lease_epoch,state,head_commit,vcpus,memory_mib,idle_timeout_s,created_at,last_active_at,lease_expires_at,busy_until)
        SELECT 'live-vm',ref,holder,lease_epoch,'running',head_commit,vcpus,memory_mib,idle_timeout_s,created_at,last_active_at,lease_expires_at,0 FROM vms WHERE vm_id='fixture-vm'`);
      await tenant.admitAbuseVm("live-vm","fixture");
      return null;
    }
    if (action === "pruned-inventory") {
      this.ctx.storage.sql.exec("INSERT OR IGNORE INTO blob_index(hash) VALUES(?)","0".repeat(64));
      return this.inventoryAbuseStorage({phase:"objects"});
    }
    if (action === "clear-busy") { this.ctx.storage.sql.exec("UPDATE vms SET busy_until=0"); return null; }
    if (action === "abuse-stop") return this.stopVmForAbuse("fixture-vm");
    if (action === "normal-stop") return this.stopVm("fixture-vm");
    if (action === "alarm") { await this.alarm(); return null; }
    if (action === "state") return this.ctx.storage.sql.exec("SELECT state,sync_failures,abuse_stop_requested,billed_ms,created_at,last_active_at FROM vms WHERE vm_id='fixture-vm'").one();
    if (action === "abuse-stats") return this.getVmAbuseStats("fixture-vm");
    if (action === "abuse-observation") return this.getVmAbuseObservation("fixture-vm");
    if (action === "exec-empty") return this.execVm("fixture-vm",{execId:"fixture-empty-command",command:""});
    if (action === "read") return this.read({ path: "kept.txt" });
    if (action === "reject-vm") {
      await tenant.fixture("reject-vm");
      return this.bootOrReuseVm({ lineage: "fixture", holder: "next-holder" });
    }
    if (action === "lease") return this.leaseRef({ holder: "other-holder" });
    throw new Error("Unknown fixture action");
  }
}

interface FixtureEnv { CAMELFS_LINEAGE_DO: DurableObjectNamespace<CamelfsLineageDO> }
export default {
  async fetch(request: Request, env: FixtureEnv): Promise<Response> {
    try {
      const result = await env.CAMELFS_LINEAGE_DO.getByName("fixture").fixture(new URL(request.url).pathname.slice(1));
      return Response.json(result ?? null);
    } catch (error) {
      const api = extractApiError(error);
      return Response.json({ error: api ?? { message: String(error) } }, { status: api?.status ?? 500 });
    }
  },
};
