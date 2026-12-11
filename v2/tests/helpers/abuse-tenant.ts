import { TenantDO } from "../../worker/src/tenant-do.ts";
import { ensureAbuseWorkflowTable } from "../../worker/src/tenant/abuse.ts";
import type { Tenant } from "../../worker/src/tenant/context.ts";

export class AbuseTenant extends TenantDO {
  async listOpenAbuseWorkflows(kind?:"stop"|"unsuspend"): Promise<string[]> {
    const t = this as unknown as Tenant;
    return ensureAbuseWorkflowTable(t).exec<{instance_id:string}>("SELECT instance_id FROM abuse_workflows WHERE finished_at IS NULL AND (?1 IS NULL OR kind=?1) ORDER BY started_at DESC",kind??null).toArray().map(r=>r.instance_id);
  }
}
