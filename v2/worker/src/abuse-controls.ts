import { ApiError, type Env } from "./types.ts";

export interface AbuseIdentity {
  kind: "self_serve" | "operator_made";
  existingOnly?: boolean;
  email: string | null;
  verified: boolean;
  provider: "password" | "github" | "google" | null;
}
export interface AbuseQuotas { vmMinutesPerDay: number; r2Bytes: number; runsPerDay: number }
export interface AbuseStatus {
  verified: boolean | null;
  provider: AbuseIdentity["provider"] | null;
  eligible: boolean;
  exemption: string | null;
  suspended: boolean;
  reason: string | null;
  suspendedAt: number | null;
  usage: { day: string; runs: number; vmMinutes: number; r2Bytes: number };
  quotas: AbuseQuotas;
  overrides: Partial<AbuseQuotas> | null;
  alerts: Array<{ id: string; at: number; kind: string; reason: string; operator?: string }>;
}
interface Profile { id: string; createdAt: number }
type StateRow = { identity: string | null; overrides: string | null; reason: string | null; suspended_at: number | null };

function positive(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return raw !== undefined && Number.isFinite(n) && n > 0 ? n : fallback;
}
export function abuseConfig(env: Env) {
  return {
    enabled: env.NEW_TENANT_QUOTAS_ENABLED !== "false",
    days: positive(env.NEW_TENANT_DAYS, 7),
    quotas: {
      vmMinutesPerDay: positive(env.NEW_TENANT_VM_MINUTES_PER_DAY, 60),
      r2Bytes: positive(env.NEW_TENANT_R2_BYTES, 1024 ** 3),
      runsPerDay: positive(env.NEW_TENANT_RUNS_PER_DAY, 200),
    },
    autoSuspend: env.AUTO_SUSPEND_ENABLED !== "false",
    vmMultiplier: positive(env.ABUSE_VM_QUOTA_MULTIPLIER, 4),
    egressBytesPerMinute: positive(env.ABUSE_EGRESS_BYTES_PER_MINUTE, 1024 ** 3),
    egressMinutes: positive(env.ABUSE_EGRESS_SUSTAINED_MINUTES, 5),
  };
}

/** Synchronous SQL decisions keep admissions atomic across every Worker isolate. */
export class TenantAbuseControls {
  constructor(private storage: DurableObjectStorage, private env: Env, private profile: () => Profile) {
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS abuse_state (id INTEGER PRIMARY KEY CHECK(id=1), identity TEXT, overrides TEXT, reason TEXT, suspended_at INTEGER);
      INSERT OR IGNORE INTO abuse_state(id) VALUES(1);
      CREATE TABLE IF NOT EXISTS abuse_daily (day TEXT PRIMARY KEY, runs INTEGER NOT NULL DEFAULT 0, vm_ms REAL NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS abuse_runs (id TEXT PRIMARY KEY, day TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS abuse_storage (key TEXT PRIMARY KEY, bytes INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS abuse_storage_writes(token TEXT PRIMARY KEY,key TEXT NOT NULL,bytes INTEGER NOT NULL,failed INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS abuse_storage_versions(key TEXT PRIMARY KEY,revision INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS abuse_vms (id TEXT PRIMARY KEY, lineage TEXT NOT NULL, accounted_at INTEGER NOT NULL, egress_bytes INTEGER NOT NULL DEFAULT 0, egress_at INTEGER NOT NULL DEFAULT 0, high_minutes INTEGER NOT NULL DEFAULT 0, reserved_until INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS abuse_events (id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, reason TEXT NOT NULL, operator TEXT);
      CREATE TABLE IF NOT EXISTS abuse_egress_minutes (minute INTEGER PRIMARY KEY, bytes REAL NOT NULL DEFAULT 0);
    `);
  }

  hasIdentity():boolean {
    return this.storage.sql.exec<{identity:string|null}>("SELECT identity FROM abuse_state WHERE id=1").one().identity!==null;
  }

  configure(identity: AbuseIdentity): void {
    // Only authenticated signup/admin paths call this; clients cannot self-declare staff status.
    const raw=this.storage.sql.exec<{identity:string|null}>("SELECT identity FROM abuse_state WHERE id=1").one().identity;
    const previous=raw ? JSON.parse(raw) as AbuseIdentity : null;
    if(identity.existingOnly && !previous) return;
    const merged={...identity,
      kind:previous?.kind === "operator_made" ? "operator_made" : identity.kind,
      verified:identity.verified || Boolean(previous?.verified && previous.email===identity.email),
    };
    this.storage.sql.exec("UPDATE abuse_state SET identity = ? WHERE id = 1", JSON.stringify(merged));
  }

  private accountVmTime(now: number): void {
    const rows = this.storage.sql.exec<{ id: string; accounted_at: number }>("SELECT id, accounted_at FROM abuse_vms").toArray();
    for (const row of rows) {
      let start = row.accounted_at;
      while (start < now) {
        const day = new Date(start).toISOString().slice(0, 10);
        const end = Math.min(now, Date.parse(`${day}T00:00:00Z`) + 86_400_000);
        this.storage.sql.exec("INSERT INTO abuse_daily(day,vm_ms) VALUES (?,?) ON CONFLICT(day) DO UPDATE SET vm_ms=vm_ms+excluded.vm_ms", day, end-start);
        start = end;
      }
    }
    this.storage.sql.exec("UPDATE abuse_vms SET accounted_at = MAX(accounted_at, ?)", now);
  }

  status(now = Date.now()): AbuseStatus {
    this.accountVmTime(now);
    const profile = this.profile();
    const row = this.storage.sql.exec<StateRow>("SELECT identity,overrides,reason,suspended_at FROM abuse_state WHERE id=1").one();
    const identity = row.identity ? JSON.parse(row.identity) as AbuseIdentity : null;
    const overrides = row.overrides ? JSON.parse(row.overrides) as Partial<AbuseQuotas> : null;
    const config = abuseConfig(this.env);
    const internal = new Set((this.env.OPS_INTERNAL_DOMAINS ?? "camelai.com,qaml.ai").split(",").map(s=>s.trim().toLowerCase()).filter(Boolean));
    const staff = identity?.verified && internal.has(identity.email?.split("@").pop()?.toLowerCase() ?? "");
    const purchased = this.storage.sql.exec<{ n: number }>("SELECT COUNT(*) n FROM credit_ledger WHERE kind IN ('purchase','topup') AND amount_usd>0 AND ref_id LIKE 'stripe:%'").one().n > 0;
    const configuredOperator = profile.id === this.env.BUILDER_CUTOVER_CREDIT_TENANT_ID || (this.env.APP_RUNTIME_CREDIT_TENANT_IDS ?? "").split(",").map(s=>s.trim()).includes(profile.id);
    const exemption = !identity || identity.kind === "operator_made" || configuredOperator ? "operator" : staff ? "staff" : purchased ? "purchase" : now-profile.createdAt >= config.days*86_400_000 ? "account_age" : !config.enabled ? "disabled" : null;
    const day = new Date(now).toISOString().slice(0,10);
    const daily = this.storage.sql.exec<{ runs: number; vm_ms: number }>("SELECT runs,vm_ms FROM abuse_daily WHERE day=?", day).toArray()[0];
    const bytes = this.storage.sql.exec<{ n: number }>("SELECT COALESCE(SUM(bytes),0) n FROM (SELECT key,MAX(bytes) bytes FROM (SELECT key,bytes FROM abuse_storage UNION ALL SELECT key,bytes FROM abuse_storage_writes) GROUP BY key)").one().n;
    return {
      verified: identity?.verified ?? null, provider: identity?.provider ?? null,
      eligible: exemption === null, exemption, suspended: row.reason !== null,
      reason: row.reason, suspendedAt: row.suspended_at,
      usage: { day, runs: daily?.runs ?? 0, vmMinutes: (daily?.vm_ms ?? 0)/60_000, r2Bytes: bytes },
      quotas: {...config.quotas,...overrides}, overrides,
      alerts: this.storage.sql.exec<{id:string;at:number;kind:string;reason:string;operator:string|null}>("SELECT * FROM abuse_events ORDER BY at DESC LIMIT 50").toArray().map(e=>({...e, ...(e.operator ? {operator:e.operator} : {operator:undefined})})),
    };
  }

  assertAdmission(status=this.status()): void {
    if (status.suspended) throw new ApiError(403,"tenant_suspended",`This account is suspended: ${status.reason}. Contact support.`);
  }

  admitRun(id: string): void {
    this.storage.transactionSync(()=>{
      const status=this.status(); this.assertAdmission(status);
      if(!status.eligible) return;
      if(this.storage.sql.exec("SELECT 1 FROM abuse_runs WHERE id=?",id).toArray().length) return;
      if(status.eligible && status.usage.runs >= status.quotas.runsPerDay) throw new ApiError(429,"new_tenant_run_quota",`New-account daily run quota reached (${status.quotas.runsPerDay}). Purchase credits or contact support.`);
      this.storage.sql.exec("DELETE FROM abuse_runs WHERE day<?",new Date(Date.now()-8*86_400_000).toISOString().slice(0,10));
      this.storage.sql.exec("INSERT INTO abuse_runs(id,day) VALUES(?,?)",id,status.usage.day);
      this.storage.sql.exec("INSERT INTO abuse_daily(day,runs) VALUES(?,1) ON CONFLICT(day) DO UPDATE SET runs=runs+1",status.usage.day);
    });
  }

  admitStorage(objects: Array<{key:string;bytes:number}>): void {
    this.storage.transactionSync(()=>{
      const status=this.status(); this.assertAdmission(status);
      let total=status.usage.r2Bytes;
      const unique=new Map(objects.map(o=>[o.key,o.bytes]));
      for(const [key,bytes] of unique) {
        if(!Number.isSafeInteger(bytes)||bytes<0) throw new ApiError(400,"invalid_storage_size","Object size must be a non-negative integer");
        const old=this.storage.sql.exec<{bytes:number}>("SELECT MAX(bytes) bytes FROM (SELECT bytes FROM abuse_storage WHERE key=? UNION ALL SELECT bytes FROM abuse_storage_writes WHERE key=?)",key,key).one().bytes??0;
        total+=Math.max(bytes-old,0);
      }
      if(status.eligible && total>status.quotas.r2Bytes) throw new ApiError(429,"new_tenant_storage_quota",`New-account storage quota reached (${status.quotas.r2Bytes} bytes). Purchase credits or contact support.`);
      for(const [key,bytes] of unique) {
        this.storage.sql.exec("INSERT INTO abuse_storage(key,bytes) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET bytes=MAX(bytes,excluded.bytes)",key,bytes);
        this.advanceStorageRevision(key);
      }
    });
  }

  preserveStorage(objects:Array<{key:string;bytes:number}>):void {
    // Final VM snapshots preserve already-running work even when access is suspended.
    for(const {key,bytes} of objects) {
      if(!Number.isSafeInteger(bytes)||bytes<0) throw new ApiError(400,"invalid_storage_size","Object size must be a non-negative integer");
      this.storage.sql.exec("INSERT INTO abuse_storage(key,bytes) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET bytes=MAX(bytes,excluded.bytes)",key,bytes);
      this.advanceStorageRevision(key);
    }
  }

  beginStorageWrite(key:string,bytes:number):string {
    return this.storage.transactionSync(()=>{
      const status=this.status();
      if(!Number.isSafeInteger(bytes)||bytes<0) throw new ApiError(400,"invalid_storage_size","Object size must be a non-negative integer");
      const old=this.storage.sql.exec<{bytes:number}>("SELECT MAX(bytes) bytes FROM (SELECT bytes FROM abuse_storage WHERE key=? UNION ALL SELECT bytes FROM abuse_storage_writes WHERE key=?)",key,key).one().bytes??0;
      // An admitted immutable object may finish uploading after suspension.
      if(bytes>old) this.assertAdmission(status);
      if(status.eligible && bytes>old && status.usage.r2Bytes+Math.max(bytes-old,0)>status.quotas.r2Bytes) throw new ApiError(429,"new_tenant_storage_quota",`New-account storage quota reached (${status.quotas.r2Bytes} bytes). Purchase credits or contact support.`);
      const token=crypto.randomUUID();
      this.storage.sql.exec("INSERT INTO abuse_storage_writes(token,key,bytes) VALUES(?,?,?)",token,key,bytes);
      this.advanceStorageRevision(key);
      return token;
    });
  }

  beginStorageDelete(key:string):string {
    return this.storage.transactionSync(()=>{
      const token=crypto.randomUUID();
      this.storage.sql.exec("INSERT INTO abuse_storage_writes(token,key,bytes) VALUES(?,?,0)",token,key);
      this.advanceStorageRevision(key);
      return token;
    });
  }

  private advanceStorageRevision(key:string):void {
    this.storage.sql.exec("INSERT INTO abuse_storage_versions(key,revision) VALUES(?,1) ON CONFLICT(key) DO UPDATE SET revision=revision+1",key);
  }

  storageReconciliation(key:string):{revision:number;pending:boolean} {
    const revision=this.storage.sql.exec<{revision:number}>("SELECT revision FROM abuse_storage_versions WHERE key=?",key).toArray()[0]?.revision??0;
    const pending=this.storage.sql.exec("SELECT 1 FROM abuse_storage_writes WHERE key=? LIMIT 1",key).toArray().length>0;
    return {revision,pending};
  }

  reconcileStorage(key:string,revision:number,bytes:number):boolean {
    if(!Number.isSafeInteger(bytes)||bytes<0) throw new ApiError(400,"invalid_storage_size","Object size must be a non-negative integer");
    return this.storage.transactionSync(()=>{
      const current=this.storageReconciliation(key);
      if(current.pending || current.revision!==revision) return false;
      if(bytes===0) this.storage.sql.exec("DELETE FROM abuse_storage WHERE key=?",key);
      else this.storage.sql.exec("INSERT INTO abuse_storage(key,bytes) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET bytes=excluded.bytes",key,bytes);
      this.advanceStorageRevision(key);
      return true;
    });
  }

  finishStorageWrite(token:string):void {
    this.storage.transactionSync(()=>{
      const pending=this.storage.sql.exec<{key:string;bytes:number}>("SELECT key,bytes FROM abuse_storage_writes WHERE token=?",token).toArray()[0];
      if(!pending) return;
      // RPC completion order need not match R2 commit order. Keep the high-water
      // reservation until a revision-checked HEAD observes the settled object.
      this.storage.sql.exec("INSERT INTO abuse_storage(key,bytes) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET bytes=MAX(bytes,excluded.bytes)",pending.key,pending.bytes);
      this.storage.sql.exec("DELETE FROM abuse_storage_writes WHERE token=? OR (key=? AND failed=1)",token,pending.key);
      this.advanceStorageRevision(pending.key);
    });
  }

  cancelStorageWrite(token:string):void {
    this.storage.transactionSync(()=>{
      const pending=this.storage.sql.exec<{key:string}>("SELECT key FROM abuse_storage_writes WHERE token=?",token).toArray()[0];
      this.storage.sql.exec("DELETE FROM abuse_storage_writes WHERE token=?",token);
      if(pending) this.advanceStorageRevision(pending.key);
    });
  }

  failStorageWrite(token:string):void {
    this.storage.transactionSync(()=>{
      const pending=this.storage.sql.exec<{key:string}>("SELECT key FROM abuse_storage_writes WHERE token=?",token).toArray()[0];
      this.storage.sql.exec("UPDATE abuse_storage_writes SET failed=1 WHERE token=?",token);
      if(pending) this.advanceStorageRevision(pending.key);
    });
  }

  recordStorageSize(key:string,bytes:number):void {
    this.storage.sql.exec("DELETE FROM abuse_storage_writes WHERE key=? AND failed=1",key);
    if(bytes===0) this.storage.sql.exec("DELETE FROM abuse_storage WHERE key=?",key);
    else this.storage.sql.exec("UPDATE abuse_storage SET bytes=? WHERE key=?",bytes,key);
    this.advanceStorageRevision(key);
  }

  admitVm(id: string, lineage: string): number | null {
    return this.storage.transactionSync(()=>{
      const now=Date.now();
      const status=this.status(now); this.assertAdmission(status);
      const existing=this.storage.sql.exec<{reserved_until:number}>("SELECT reserved_until FROM abuse_vms WHERE id=?",id).toArray()[0];
      if(existing && (!status.eligible || existing.reserved_until>now)) return status.eligible?existing.reserved_until:null;
      let deadline=0;
      if(status.eligible) {
        const reserved=this.storage.sql.exec<{ms:number}>("SELECT COALESCE(SUM(MAX(reserved_until-?,0)),0) ms FROM abuse_vms WHERE id<>?",now,id).one().ms;
        const available=status.quotas.vmMinutesPerDay*60_000-status.usage.vmMinutes*60_000-reserved;
        if(available<=0) throw new ApiError(429,"new_tenant_vm_quota",`New-account daily VM quota reached or reserved (${status.quotas.vmMinutesPerDay} minutes). Purchase credits or contact support.`);
        deadline=now+Math.min(60_000,available);
      }
      this.storage.sql.exec("INSERT INTO abuse_vms(id,lineage,accounted_at,reserved_until) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET reserved_until=excluded.reserved_until",id,lineage,now,deadline);
      return deadline||null;
    });
  }

  finishVm(id: string): void {
    this.storage.transactionSync(()=>{
      this.accountVmTime(Date.now());
      this.storage.sql.exec("DELETE FROM abuse_vms WHERE id=?",id);
    });
  }
  vms(): Array<{id:string;lineage:string;reserved_until:number}> { return this.storage.sql.exec<{id:string;lineage:string;reserved_until:number}>("SELECT id,lineage,reserved_until FROM abuse_vms").toArray(); }

  sampleVm(id: string, egressBytes?: number, now=Date.now()): AbuseStatus {
    this.storage.transactionSync(()=>{
      const status=this.status(now);
      const config=abuseConfig(this.env);
      if(!config.autoSuspend || status.suspended) return;
      if(status.eligible && status.usage.vmMinutes > status.quotas.vmMinutesPerDay*config.vmMultiplier) this.suspend(`VM usage exceeded ${config.vmMultiplier} times the daily quota`,now);
      const egressEligible=status.eligible || status.exemption==="account_age" || status.exemption==="disabled";
      if(!egressEligible || egressBytes===undefined || !Number.isSafeInteger(egressBytes)||egressBytes<0) return;
      const row=this.storage.sql.exec<{egress_bytes:number;egress_at:number;high_minutes:number}>("SELECT egress_bytes,egress_at,high_minutes FROM abuse_vms WHERE id=?",id).toArray()[0];
      if(!row) return;
      const elapsed=now-row.egress_at;
      // Require a full minute per independent sample. Counter resets break the streak.
      if(row.egress_at>0 && elapsed<60_000) return;
      const minute=Math.floor(now/60_000)-1;
      if(row.egress_at>0 && elapsed<=120_000 && egressBytes>=row.egress_bytes) {
        const bytesPerMinute=(egressBytes-row.egress_bytes)*60_000/elapsed;
        this.storage.sql.exec("INSERT INTO abuse_egress_minutes(minute,bytes) VALUES(?,?) ON CONFLICT(minute) DO UPDATE SET bytes=bytes+excluded.bytes",minute,bytesPerMinute);
      }
      this.storage.sql.exec("UPDATE abuse_vms SET egress_bytes=?,egress_at=? WHERE id=?",egressBytes,now,id);
      const recent=this.storage.sql.exec<{minute:number;bytes:number}>("SELECT minute,bytes FROM abuse_egress_minutes WHERE minute<=? ORDER BY minute DESC LIMIT ?",minute,Math.ceil(config.egressMinutes)).toArray();
      if(recent.length>=config.egressMinutes && recent.every((r,index)=>r.minute===minute-index && r.bytes>=config.egressBytesPerMinute)) {
        this.suspend(`Tenant VM egress exceeded ${config.egressBytesPerMinute} bytes/minute for ${config.egressMinutes} consecutive minutes`,now);
      }
      this.storage.sql.exec("DELETE FROM abuse_egress_minutes WHERE minute<?",minute-60);
    });
    return this.status(now);
  }

  private suspend(reason:string,now:number):void {
    const previous=this.storage.sql.exec<{reason:string|null}>("SELECT reason FROM abuse_state WHERE id=1").one();
    if(previous.reason!==null) return;
    this.storage.sql.exec("UPDATE abuse_state SET reason=?,suspended_at=? WHERE id=1",reason,now);
    this.event("suspended",reason,undefined,now);
    console.error(JSON.stringify({event:"tenant_abuse_suspended",tenantId:this.profile().id,reason}));
  }
  private event(kind:string,reason:string,operator?:string,now=Date.now()):void {
    this.storage.sql.exec("INSERT INTO abuse_events(id,at,kind,reason,operator) VALUES(?,?,?,?,?)",crypto.randomUUID(),now,kind,reason,operator??null);
  }
  unsuspend(reason="Operator restored access",operator?:string):AbuseStatus {
    this.storage.transactionSync(()=>{
      this.storage.sql.exec("UPDATE abuse_state SET reason=NULL,suspended_at=NULL WHERE id=1");
      this.storage.sql.exec("UPDATE abuse_vms SET high_minutes=0,egress_at=0");
      this.storage.sql.exec("DELETE FROM abuse_egress_minutes");
      this.event("unsuspended",reason,operator);
    });
    return this.status();
  }
  raiseQuota(input:Partial<AbuseQuotas>,operator?:string):AbuseStatus {
    const current=this.status(); const overrides={...current.overrides};
    for(const key of ["vmMinutesPerDay","r2Bytes","runsPerDay"] as const) if(input[key]!==undefined) {
      const n=input[key]!;
      if(!Number.isSafeInteger(n)||n<current.quotas[key]) throw new ApiError(400,"invalid_quota",`${key} must be an integer at least ${current.quotas[key]}`);
      overrides[key]=n;
    }
    this.storage.transactionSync(()=>{
      this.storage.sql.exec("UPDATE abuse_state SET overrides=? WHERE id=1",JSON.stringify(overrides));
      this.event("quota_raised",JSON.stringify(overrides),operator);
    });
    return this.status();
  }
}
