import { fireCompatTimers } from "../../worker/src/tenant/compat.ts";
import { TenantDO } from "../../worker/src/tenant-do.ts";
import { readProfileOrNull } from "../../worker/src/tenant/accounts.ts";
import type { Tenant } from "../../worker/src/tenant/context.ts";

export class TimerTenant extends TenantDO {
  protected fireTimers() { return fireCompatTimers(this as unknown as Tenant); }
  async compatTimerGet(namespace: string, id: string): Promise<number | null> {
    const t = this as unknown as Tenant;
    if (!readProfileOrNull(t)) return null;
    return t.ctx.storage.sql
      .exec<{ due_at: number }>(`SELECT due_at FROM compat_timers WHERE namespace = ?1 AND id = ?2`, namespace, id)
      .toArray()[0]?.due_at ?? null;
  }
}
