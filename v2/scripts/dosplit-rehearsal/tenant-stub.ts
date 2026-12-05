// A stand-in TenantDO for the DO script-split transfer rehearsal (docs/operations/do-script-split-runbook.md): the
// camelfs classes call these abuse-accounting methods on TENANT_DO. It admits everything and counts the calls, so the
// rehearsal shows the cross-script TENANT_DO hop working in each step. Never deployed outside the rehearsal.
import { DurableObject } from "cloudflare:workers";

export class TenantDO extends DurableObject {
  private bump(name: string): void {
    this.ctx.storage.kv.put(`calls:${name}`, ((this.ctx.storage.kv.get(`calls:${name}`) as number | undefined) ?? 0) + 1);
  }
  calls(): Record<string, number> {
    return Object.fromEntries([...this.ctx.storage.kv.list({ prefix: "calls:" })].map(([k, v]) => [k.slice(6), v as number]));
  }
  async assertAbuseAdmission(): Promise<void> { this.bump("assertAbuseAdmission"); }
  async admitAbuseStorage(_o: Array<{ key: string; bytes: number }>): Promise<void> { this.bump("admitAbuseStorage"); }
  async preserveAbuseStorage(_o: Array<{ key: string; bytes: number }>): Promise<void> { this.bump("preserveAbuseStorage"); }
  async beginAbuseStorageWrites(o: Array<{ key: string; bytes: number }>): Promise<string[]> {
    this.bump("beginAbuseStorageWrites");
    return o.map((_, i) => `r${Date.now()}-${i}`);
  }
  async beginAbuseStorageWrite(_k: string, _b: number): Promise<string> { this.bump("beginAbuseStorageWrite"); return `r${Date.now()}`; }
  async finishAbuseStorageWrite(_t: string): Promise<void> { this.bump("finishAbuseStorageWrite"); }
  async cancelAbuseStorageWrite(_t: string): Promise<void> { this.bump("cancelAbuseStorageWrite"); }
  async failAbuseStorageWrite(_t: string): Promise<void> { this.bump("failAbuseStorageWrite"); }
  async beginAbuseStorageDelete(_k: string): Promise<string> { this.bump("beginAbuseStorageDelete"); return `d${Date.now()}`; }
  async getAbuseStorageReconciliation(_k: string): Promise<{ revision: number; pending: boolean }> { return { revision: 0, pending: false }; }
  async reconcileAbuseStorage(_k: string, _r: number, _b: number): Promise<boolean> { return true; }
  async keepAlive(): Promise<void> {}
  async getAbuseStatus(): Promise<Record<string, unknown>> {
    this.bump("getAbuseStatus");
    return {
      verified: null, provider: null, eligible: false, exemption: null, anomalyEligible: false, suspended: false,
      suspensionKind: null, suspensionEnforced: false, reason: null, suspendedAt: null, autoSuspendMode: "log",
      usage: { day: "", runs: 0, vmMinutes: 0, r2Bytes: 0 },
      quotas: { days: 0, runsPerDay: 1e9, vmMinutesPerDay: 1e9, r2Bytes: 1e15 }, overrides: null, alerts: [],
    };
  }
  async sampleAbuseVm(_id: string, _egress?: number): Promise<Record<string, unknown>> { this.bump("sampleAbuseVm"); return this.getAbuseStatus(); }
  async finishAbuseStorageWrites(_t: string[]): Promise<void> { this.bump("finishAbuseStorageWrites"); }
  async cancelAbuseStorageWrites(_t: string[]): Promise<void> { this.bump("cancelAbuseStorageWrites"); }
  async admitAbuseVm(_id: string, _lineage: string): Promise<{ vmTimeCounted: boolean }> {
    this.bump("admitAbuseVm");
    return { vmTimeCounted: false };
  }
  async finishAbuseVm(_id: string, _account = true): Promise<void> { this.bump("finishAbuseVm"); }
}
