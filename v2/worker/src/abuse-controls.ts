import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DoSqlite, SqlStorageError } from "./effect/do-sqlite.ts";
import { BadRequestError, ForbiddenError, isDomainError, RateLimitError, toApiError } from "./effect/errors.ts";
import type { ApiError, Env } from "./types.ts";

export interface AbuseIdentity {
  kind: "self_serve" | "operator_made" | "operator";
  existingOnly?: boolean;
  email: string | null;
  verified: boolean;
  provider: "password" | "github" | "google" | null;
}
export interface AbuseQuotas { vmMinutesPerDay: number; r2Bytes: number; runsPerDay: number }
export interface AbuseVmRecovery { vmId:string; lineage:string; resumed:boolean; error?:{code:string;message:string} }
/** The abuse Workflow an operator action started (`abuse-workflows.ts`), or why none runs. */
export interface AbuseWorkflowRef { instanceId:string; kind:"stop"|"unsuspend"; status:"started"|"joined"|"not_configured"; statusPath:string }
/** `vmRecovery` is empty while the recovery Workflow runs; its per-VM outcome is in the workflow's record. */
export interface AbuseUnsuspendResult extends AbuseStatus { vmRecovery:AbuseVmRecovery[]; workflow?:AbuseWorkflowRef|null }
export interface AbuseStatus {
  verified: boolean | null;
  provider: AbuseIdentity["provider"] | null;
  eligible: boolean;
  exemption: string | null;
  /** Anomaly observation is independent of quota admission and account age. */
  anomalyEligible: boolean;
  suspended: boolean;
  /** "manual" is an operator suspension, enforced regardless of AUTO_SUSPEND_MODE or anomaly eligibility. */
  suspensionKind?: "manual" | "automatic" | null;
  /** Whether the current suspension blocks admission. Older TenantDOs omit it; use isSuspensionEnforced. */
  suspensionEnforced?: boolean;
  reason: string | null;
  suspendedAt: number | null;
  autoSuspendMode: "log" | "enforce";
  usage: { day: string; runs: number; vmMinutes: number; r2Bytes: number };
  quotas: AbuseQuotas;
  overrides: Partial<AbuseQuotas> | null;
  recoveryRequiredVms?:Array<{vmId:string;lineage:string;reason:string}>;
  alerts: Array<{ id: string; at: number; kind: string; reason: string; operator?: string }>;
}
interface Profile { id: string; createdAt: number }
type StateRow = { identity: string | null; overrides: string | null; reason: string | null; suspended_at: number | null; eligibility: string | null; suspension_kind: string | null };
export interface AbuseSuspendResult extends AbuseStatus { vmsStopping:string[]; vmLookupFailures:number; workflow?:AbuseWorkflowRef|null }

const MANUAL_SUSPENSION_MESSAGE="This account is suspended. Contact support.";
const columnName = Schema.Struct({ name: Schema.String });
const suspensionRow = Schema.Struct({ reason: Schema.NullOr(Schema.String), suspension_kind: Schema.NullOr(Schema.String) });
const abuseColumnsSql = "PRAGMA table_info(abuse_state)";
const suspensionSql = "SELECT reason,suspension_kind FROM abuse_state WHERE id=1";
const manualSuspension = () => new ForbiddenError({ code: "tenant_suspended", message: MANUAL_SUSPENSION_MESSAGE });

/**
 * Read-only credential gate. It runs no schema setup or migration, so verifying a credential never creates
 * tables; a missing table or column means the account was never manually suspended.
 */
export function assertNotManuallySuspended(sql:SqlStorage):void {
  const columns = sql.exec<typeof columnName.Type>(abuseColumnsSql).toArray();
  if (!columns.some(column => column.name === "suspension_kind")) return;
  const [row] = sql.exec<typeof suspensionRow.Type>(suspensionSql).toArray();
  if (row && row.reason !== null && row.suspension_kind === "manual") throw toApiError(manualSuspension());
}

export const assertNotManuallySuspendedEffect = Effect.fn("AbuseControls.assertNotManuallySuspended")(function*() {
  const sqlite = yield* DoSqlite;
  const columns = yield* sqlite.queryDecoded(columnName, abuseColumnsSql);
  if (!columns.some(column => column.name === "suspension_kind")) return;
  const [row] = yield* sqlite.queryDecoded(suspensionRow, suspensionSql);
  if (row && row.reason !== null && row.suspension_kind === "manual") return yield* manualSuspension();
});

/** Any suspension in force, manual or automatic (log mode records none). Read-only, like the check above. */
export function isSuspended(sql:SqlStorage):boolean {
  const hasTable=sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='abuse_state'").toArray().length>0;
  return hasTable && sql.exec<{reason:string|null}>("SELECT reason FROM abuse_state WHERE id=1").toArray()[0]?.reason!=null;
}

/** Computed from the reported fields so a status from an older TenantDO still enforces automatic suspension. */
export function isSuspensionEnforced(status:Pick<AbuseStatus,"suspended"|"suspensionKind"|"anomalyEligible"|"autoSuspendMode">):boolean {
  if(!status.suspended) return false;
  return status.suspensionKind==="manual" || (status.anomalyEligible===true && status.autoSuspendMode==="enforce");
}

/** Manual suspension reasons are operator notes; the customer sees only the generic message. */
export function suspensionError(status:Pick<AbuseStatus,"suspensionKind"|"reason">,withSupport=true):ApiError {
  return toApiError(status.suspensionKind === "manual" ? manualSuspension() : new ForbiddenError({
    code: "tenant_suspended",
    message: `This account is suspended: ${status.reason}${withSupport ? ". Contact support." : ""}`,
  }));
}

const invalidStorageSize = () => new BadRequestError({
  code: "invalid_storage_size", message: "Object size must be a non-negative integer",
});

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
    autoSuspendMode: env.AUTO_SUSPEND_MODE === "enforce" ? "enforce" as const : "log" as const,
    vmMultiplier: positive(env.ABUSE_VM_QUOTA_MULTIPLIER, 4),
    egressBytesPerMinute: positive(env.ABUSE_EGRESS_BYTES_PER_MINUTE, 1024 ** 3),
    egressMinutes: positive(env.ABUSE_EGRESS_SUSTAINED_MINUTES, 5),
  };
}

const initializeAbuse = Effect.fn("AbuseControls.initialize")(function*() {
  const sqlite = yield* DoSqlite;
  yield* sqlite.exec(`
    CREATE TABLE IF NOT EXISTS abuse_state (id INTEGER PRIMARY KEY CHECK(id=1), identity TEXT, overrides TEXT, reason TEXT, suspended_at INTEGER);
    INSERT OR IGNORE INTO abuse_state(id) VALUES(1);
    CREATE TABLE IF NOT EXISTS abuse_daily (day TEXT PRIMARY KEY, runs INTEGER NOT NULL DEFAULT 0, vm_ms REAL NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS abuse_runs (id TEXT PRIMARY KEY, day TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS abuse_storage (key TEXT PRIMARY KEY, bytes INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS abuse_storage_writes(token TEXT PRIMARY KEY,key TEXT NOT NULL,bytes INTEGER NOT NULL,failed INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS abuse_storage_versions(key TEXT PRIMARY KEY,revision INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS abuse_storage_key_totals(key TEXT PRIMARY KEY,bytes INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS abuse_storage_totals(id INTEGER PRIMARY KEY CHECK(id=1),bytes INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS abuse_storage_reconcile_due(key TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS abuse_vms (id TEXT PRIMARY KEY, lineage TEXT NOT NULL, accounted_at INTEGER NOT NULL, egress_bytes INTEGER NOT NULL DEFAULT 0, egress_at INTEGER NOT NULL DEFAULT 0, high_minutes INTEGER NOT NULL DEFAULT 0, reserved_until INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS abuse_vm_recovery (vm_id TEXT PRIMARY KEY, reason TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS abuse_events (id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, reason TEXT NOT NULL, operator TEXT);
    CREATE TABLE IF NOT EXISTS abuse_egress_minutes (minute INTEGER PRIMARY KEY, bytes REAL NOT NULL DEFAULT 0);
  `);
  const columns = new Set((yield* sqlite.queryDecoded(columnName, abuseColumnsSql)).map(row => row.name));
  if(!columns.has("eligibility")) yield* sqlite.exec("ALTER TABLE abuse_state ADD COLUMN eligibility TEXT");
  // NULL with a reason is an automatic suspension; 'manual' is an operator suspension.
  if(!columns.has("suspension_kind")) yield* sqlite.exec("ALTER TABLE abuse_state ADD COLUMN suspension_kind TEXT");
  const writeColumns = yield* sqlite.queryDecoded(columnName, "PRAGMA table_info(abuse_storage_writes)");
  if (!writeColumns.some(({ name }) => name === "expires_at")) {
    yield* sqlite.exec("ALTER TABLE abuse_storage_writes ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0");
    yield* sqlite.exec("UPDATE abuse_storage_writes SET expires_at=?",(yield* Clock.currentTimeMillis) + 3_600_000);
  }
  yield* sqlite.exec("CREATE INDEX IF NOT EXISTS abuse_storage_writes_key ON abuse_storage_writes(key)");
  yield* sqlite.exec("CREATE INDEX IF NOT EXISTS abuse_storage_writes_expiry ON abuse_storage_writes(expires_at)");
  yield* sqlite.exec(`CREATE TRIGGER IF NOT EXISTS abuse_funding_changed AFTER INSERT ON credit_ledger
    WHEN NEW.amount_usd>0 AND NEW.kind IN ('purchase','topup','grant') AND NEW.ref_id<>'initial_grant'
    BEGIN UPDATE abuse_state SET eligibility=NULL WHERE id=1; END`);
  yield* sqlite.exec(`CREATE TRIGGER IF NOT EXISTS abuse_infra_funding_changed AFTER INSERT ON infra_credit_refs
    WHEN NEW.amount_usd>0 AND NEW.kind='grant' AND NEW.ref_id<>'initial_infra_grant'
    BEGIN UPDATE abuse_state SET eligibility=NULL WHERE id=1; END`);
  // Expand once from existing rows. Thereafter every mutation adjusts one key,
  // so status/admission never scans the tenant's full object inventory.
  if (!(yield* sqlite.exec("SELECT 1 FROM abuse_storage_totals WHERE id=1")).length) yield* sqlite.transactionSync((sql) => {
    sql.exec("INSERT OR REPLACE INTO abuse_storage_key_totals(key,bytes) SELECT key,MAX(bytes) FROM (SELECT key,bytes FROM abuse_storage UNION ALL SELECT key,bytes FROM abuse_storage_writes) GROUP BY key");
    sql.exec("INSERT INTO abuse_storage_totals(id,bytes) SELECT 1,COALESCE(SUM(bytes),0) FROM abuse_storage_key_totals");
  });
  for(const table of ["abuse_storage","abuse_storage_writes"]) for(const operation of ["INSERT","UPDATE","DELETE"]) {
    const key=operation==="DELETE"?"OLD.key":"NEW.key";
    yield* sqlite.exec(`DROP TRIGGER IF EXISTS ${table}_${operation.toLowerCase()}_total;
    CREATE TRIGGER ${table}_${operation.toLowerCase()}_total AFTER ${operation} ON ${table} BEGIN
      UPDATE abuse_storage_totals SET bytes=bytes-COALESCE((SELECT bytes FROM abuse_storage_key_totals WHERE key=${key}),0) WHERE id=1;
      DELETE FROM abuse_storage_key_totals WHERE key=${key};
      INSERT INTO abuse_storage_key_totals(key,bytes) SELECT ${key},COALESCE(MAX(bytes),0) FROM (SELECT bytes FROM abuse_storage WHERE key=${key} UNION ALL SELECT bytes FROM abuse_storage_writes WHERE key=${key});
      UPDATE abuse_storage_totals SET bytes=bytes+COALESCE((SELECT bytes FROM abuse_storage_key_totals WHERE key=${key}),0) WHERE id=1;
      DELETE FROM abuse_storage_key_totals WHERE key=${key} AND bytes=0;
    END`);
  }
});

const abuseTransaction = Effect.fn("AbuseControls.transactionSync")(<A>(
  apply: (sql: SqlStorage) => A & (A extends PromiseLike<unknown> ? never : unknown),
) => DoSqlite.use((sqlite) => sqlite.transactionSync<A>(apply)));

/** Synchronous SQL decisions keep admissions atomic across every Worker isolate. */
export class TenantAbuseControls {
  private sql: SqlStorage;
  private sqlite: typeof DoSqlite.Service;
  private now: () => number;
  private env:Env;
  private profile:()=>Profile;

  constructor(storage: DurableObjectStorage, env: Env, profile: () => Profile) {
    this.sql = storage.sql;
    this.env=env;
    this.profile=profile;
    this.sqlite = Effect.runSync(DoSqlite.pipe(Effect.provide(DoSqlite.fromStorage(storage))));
    this.now = Effect.runSync(Clock.clockWith((clock) => Effect.succeed(() => clock.currentTimeMillisUnsafe())));
    this.run(initializeAbuse());
  }

  private run<A, E>(effect: Effect.Effect<A, E, DoSqlite>): A {
    return Effect.runSync(effect.pipe(
      Effect.provideService(DoSqlite, this.sqlite),
      Effect.mapError((error) => {
        const cause = error instanceof SqlStorageError ? error.cause : error;
        return isDomainError(cause) ? toApiError(cause) : cause;
      }),
    ));
  }

  private transactionSync<A>(apply: (sql: SqlStorage) => A & (A extends PromiseLike<unknown> ? never : unknown)): A {
    return this.run(abuseTransaction<A>(apply));
  }

  invalidateEligibility():void { this.sql.exec("UPDATE abuse_state SET eligibility=NULL WHERE id=1"); }

  /** The account's kind as registered (self_serve, operator_made, operator), or null before it is known. */
  identityKind():AbuseIdentity["kind"]|null {
    const raw=this.sql.exec<{identity:string|null}>("SELECT identity FROM abuse_state WHERE id=1").one().identity;
    return raw ? (JSON.parse(raw) as AbuseIdentity).kind : null;
  }

  hasIdentity():boolean {
    return this.sql.exec<{identity:string|null}>("SELECT identity FROM abuse_state WHERE id=1").one().identity!==null;
  }

  configure(identity: AbuseIdentity): void {
    // Only authenticated signup/admin paths call this; clients cannot self-declare staff status.
    const raw=this.sql.exec<{identity:string|null}>("SELECT identity FROM abuse_state WHERE id=1").one().identity;
    const previous=raw ? JSON.parse(raw) as AbuseIdentity : null;
    if(identity.existingOnly && !previous) return;
    const merged={...identity,
      kind:previous?.kind === "operator_made" || previous?.kind === "operator" ? "operator_made" : identity.kind,
      verified:identity.verified || Boolean(previous?.verified && previous.email===identity.email),
    };
    this.sql.exec("UPDATE abuse_state SET identity = ?,eligibility=NULL WHERE id = 1", JSON.stringify(merged));
  }

  markOperator(kind:"operator"|"operator_made",operator?:string):AbuseStatus {
    this.transactionSync((sql) => {
      const raw=sql.exec<{identity:string|null}>("SELECT identity FROM abuse_state WHERE id=1").one().identity;
      const identity=raw?JSON.parse(raw) as AbuseIdentity:{email:null,verified:false,provider:null};
      // Reclassification changes authorization only. Keep existing provider proof.
      sql.exec("UPDATE abuse_state SET identity=?,eligibility=NULL WHERE id=1",JSON.stringify({...identity,kind}));
      this.event("operator_classified",kind,operator);
    });
    return this.status();
  }

  private accountVmTime(now: number,id:string): void {
    const rows = this.sql.exec<{ id: string; accounted_at: number }>("SELECT id, accounted_at FROM abuse_vms WHERE id=?",id).toArray();
    for (const row of rows) {
      let start = row.accounted_at;
      while (start < now) {
        const day = new Date(start).toISOString().slice(0, 10);
        const end = Math.min(now, Date.parse(`${day}T00:00:00Z`) + 86_400_000);
        this.sql.exec("INSERT INTO abuse_daily(day,vm_ms) VALUES (?,?) ON CONFLICT(day) DO UPDATE SET vm_ms=vm_ms+excluded.vm_ms", day, end-start);
        start = end;
      }
    }
    this.sql.exec("UPDATE abuse_vms SET accounted_at = MAX(accounted_at, ?) WHERE id=?", now,id);
  }

  status(now = this.now()): AbuseStatus {
    const profile = this.profile();
    const row = this.sql.exec<StateRow>("SELECT identity,overrides,reason,suspended_at,eligibility,suspension_kind FROM abuse_state WHERE id=1").one();
    const identity = row.identity ? JSON.parse(row.identity) as AbuseIdentity : null;
    const overrides = row.overrides ? JSON.parse(row.overrides) as Partial<AbuseQuotas> : null;
    const config = abuseConfig(this.env);
    // V2-L6: cache only account exemptions. Quota flags/age must not disable
    // observation, and a flag change must not reuse the old combined cache.
    const cacheKey=JSON.stringify(["account-exemptions-v3",row.identity,this.env.OPS_INTERNAL_DOMAINS,this.env.BUILDER_CUTOVER_CREDIT_TENANT_ID,this.env.APP_RUNTIME_CREDIT_TENANT_IDS]);
    let cached=row.eligibility?JSON.parse(row.eligibility) as {key:string;exemption:string|null}:null;
    if(!cached || cached.key!==cacheKey) {
      const internal=new Set((this.env.OPS_INTERNAL_DOMAINS??"").split(",").map(s=>s.trim().toLowerCase()).filter(Boolean));
      const staff=identity?.verified && internal.has(identity.email?.split("@").pop()?.toLowerCase()??"");
      const operator=!identity || identity.kind==="operator_made" || identity.kind==="operator" || profile.id===this.env.BUILDER_CUTOVER_CREDIT_TENANT_ID || (this.env.APP_RUNTIME_CREDIT_TENANT_IDS??"").split(",").map(s=>s.trim()).includes(profile.id);
      let exemption=operator?"operator":staff?"staff":null;
      if(exemption===null) {
        // Luna grants live in starter_credit. Older free signup grants also confer no exemption.
        const funded=this.sql.exec<{ref_id:string}>("SELECT ref_id FROM credit_ledger WHERE kind IN ('purchase','topup','grant') AND amount_usd>0 AND ref_id<>'initial_grant' AND ref_id NOT GLOB 'starter_grant:*' LIMIT 1").toArray()[0];
        const infra=this.sql.exec("SELECT 1 FROM infra_credit_refs WHERE kind='grant' AND amount_usd>0 AND ref_id<>'initial_infra_grant' LIMIT 1").toArray().length>0;
        if(funded || infra) exemption=funded?.ref_id.startsWith("stripe:")?"purchase":"grant";
      }
      cached={key:cacheKey,exemption};
      this.sql.exec("UPDATE abuse_state SET eligibility=? WHERE id=1",JSON.stringify(cached));
    }
    const exemption=!config.enabled?"disabled":cached.exemption??(now-profile.createdAt>=config.days*86_400_000?"account_age":null);
    if(exemption===null) {
      this.expireStorageReservations(now);
    }
    const day = new Date(now).toISOString().slice(0,10);
    const daily = this.sql.exec<{ runs: number; vm_ms: number }>("SELECT runs,vm_ms FROM abuse_daily WHERE day=?", day).toArray()[0];
    const bytes = this.sql.exec<{bytes:number}>("SELECT bytes FROM abuse_storage_totals WHERE id=1").one().bytes;
    const suspended=row.reason !== null;
    const suspensionKind=!suspended?null:row.suspension_kind==="manual"?"manual" as const:"automatic" as const;
    const anomalyEligible=config.autoSuspend && cached.exemption === null;
    return {
      verified: identity?.verified ?? null, provider: identity?.provider ?? null,
      eligible: exemption === null, exemption, suspended, suspensionKind,
      suspensionEnforced: isSuspensionEnforced({suspended,suspensionKind,anomalyEligible,autoSuspendMode:config.autoSuspendMode}),
      anomalyEligible,
      reason: row.reason, suspendedAt: row.suspended_at,autoSuspendMode:config.autoSuspendMode,
      usage: { day, runs: daily?.runs ?? 0, vmMinutes: (daily?.vm_ms ?? 0)/60_000, r2Bytes: bytes },
      quotas: {...config.quotas,...overrides}, overrides,
      recoveryRequiredVms:this.sql.exec<{vmId:string;lineage:string;reason:string}>("SELECT r.vm_id vmId,v.lineage,r.reason FROM abuse_vm_recovery r JOIN abuse_vms v ON v.id=r.vm_id ORDER BY r.vm_id").toArray(),
      alerts: this.sql.exec<{id:string;at:number;kind:string;reason:string;operator:string|null}>("SELECT * FROM abuse_events ORDER BY at DESC LIMIT 50").toArray().map(e=>({...e, ...(e.operator ? {operator:e.operator} : {operator:undefined})})),
    };
  }

  assertAdmission(status=this.status()): void {
    if (isSuspensionEnforced(status)) throw suspensionError(status);
  }

  /** Operator suspension. Always enforced, whatever AUTO_SUSPEND_MODE or anomaly eligibility says. */
  suspendManually(reason:string,operator?:string):void {
    const now=this.now();
    this.transactionSync((sql) => {
      sql.exec("UPDATE abuse_state SET reason=?,suspended_at=?,suspension_kind='manual' WHERE id=1",reason,now);
      this.event("operator_suspended",reason,operator,now);
    });
    console.error(JSON.stringify({event:"tenant_operator_suspended",tenantId:this.profile().id}));
  }

  /** Registers a running VM for the alarm's suspension stop. Exempt accounts never register VMs at admission. */
  trackVm(id:string,lineage:string):void {
    this.sql.exec("INSERT INTO abuse_vms(id,lineage,accounted_at,reserved_until) VALUES(?,?,?,0) ON CONFLICT(id) DO NOTHING",id,lineage,this.now());
  }

  admitRun(id: string): void {
    this.transactionSync((sql) => {
      const status=this.status(); this.assertAdmission(status);
      if(!status.eligible) return;
      if(sql.exec("SELECT 1 FROM abuse_runs WHERE id=?",id).toArray().length) return;
      if(status.eligible && status.usage.runs >= status.quotas.runsPerDay) throw new RateLimitError({ code: "new_tenant_run_quota", message: `New-account daily run quota reached (${status.quotas.runsPerDay}). Purchase credits or contact support.` });
      sql.exec("DELETE FROM abuse_runs WHERE day<?",new Date(this.now()-8*86_400_000).toISOString().slice(0,10));
      sql.exec("INSERT INTO abuse_runs(id,day) VALUES(?,?)",id,status.usage.day);
      sql.exec("INSERT INTO abuse_daily(day,runs) VALUES(?,1) ON CONFLICT(day) DO UPDATE SET runs=runs+1",status.usage.day);
    });
  }

  admitStorage(objects: Array<{key:string;bytes:number}>): void {
    this.transactionSync((sql) => {
      const status=this.status(); this.assertAdmission(status);
      if(!status.eligible) return;
      let total=status.usage.r2Bytes;
      const unique=new Map(objects.map(o=>[o.key,o.bytes]));
      for(const [key,bytes] of unique) {
        if(!Number.isSafeInteger(bytes)||bytes<0) throw invalidStorageSize();
        const old=sql.exec<{bytes:number}>("SELECT MAX(bytes) bytes FROM (SELECT bytes FROM abuse_storage WHERE key=? UNION ALL SELECT bytes FROM abuse_storage_writes WHERE key=?)",key,key).one().bytes??0;
        total+=Math.max(bytes-old,0);
      }
      if(status.eligible && total>status.quotas.r2Bytes) throw new RateLimitError({ code: "new_tenant_storage_quota", message: `New-account storage quota reached (${status.quotas.r2Bytes} bytes). Purchase credits or contact support.` });
      for(const [key,bytes] of unique) {
        sql.exec("INSERT INTO abuse_storage(key,bytes) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET bytes=MAX(bytes,excluded.bytes)",key,bytes);
        this.advanceStorageRevision(key);
      }
    });
  }

  preserveStorage(objects:Array<{key:string;bytes:number}>,inventory=false):void {
    if(!inventory && !this.status().eligible) return;
    // Final VM snapshots preserve already-running work even when access is suspended.
    for(const {key,bytes} of objects) {
      if(!Number.isSafeInteger(bytes)||bytes<0) throw toApiError(invalidStorageSize());
      this.sql.exec("INSERT INTO abuse_storage(key,bytes) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET bytes=MAX(bytes,excluded.bytes)",key,bytes);
      this.advanceStorageRevision(key);
    }
  }

  beginStorageWrite(key:string,bytes:number):string {
    return this.transactionSync((sql) => {
      const status=this.status();
      if(!status.eligible) return "";
      if(!Number.isSafeInteger(bytes)||bytes<0) throw invalidStorageSize();
      const old=sql.exec<{bytes:number}>("SELECT MAX(bytes) bytes FROM (SELECT bytes FROM abuse_storage WHERE key=? UNION ALL SELECT bytes FROM abuse_storage_writes WHERE key=?)",key,key).one().bytes??0;
      // An admitted immutable object may finish uploading after suspension.
      if(bytes>old) this.assertAdmission(status);
      if(status.eligible && bytes>old && status.usage.r2Bytes+Math.max(bytes-old,0)>status.quotas.r2Bytes) throw new RateLimitError({ code: "new_tenant_storage_quota", message: `New-account storage quota reached (${status.quotas.r2Bytes} bytes). Purchase credits or contact support.` });
      const token=crypto.randomUUID();
      sql.exec("INSERT INTO abuse_storage_writes(token,key,bytes,expires_at) VALUES(?,?,?,?)",token,key,bytes,this.now()+3_600_000);
      this.advanceStorageRevision(key);
      return token;
    });
  }

  beginStorageDelete(key:string):string {
    return this.transactionSync((sql) => {
      if(!this.status().eligible) return "";
      const token=crypto.randomUUID();
      sql.exec("INSERT INTO abuse_storage_writes(token,key,bytes,expires_at) VALUES(?,?,0,?)",token,key,this.now()+3_600_000);
      this.advanceStorageRevision(key);
      return token;
    });
  }

  private advanceStorageRevision(key:string):void {
    this.sql.exec("INSERT INTO abuse_storage_versions(key,revision) VALUES(?,1) ON CONFLICT(key) DO UPDATE SET revision=revision+1",key);
  }

  expireStorageReservations(now=this.now()):void {
    if(!this.sql.exec("SELECT 1 FROM abuse_storage_writes WHERE expires_at<=? LIMIT 1",now).toArray().length) return;
    const expired=this.sql.exec<{key:string;bytes:number}>("SELECT key,MAX(bytes) bytes FROM abuse_storage_writes WHERE expires_at<=? GROUP BY key LIMIT 32",now).toArray();
    if(!expired.length) return;
    this.transactionSync((sql) => {
      for(const {key,bytes} of expired) {
        // Expiry removes abandoned intents, not evidence that R2 may contain an
        // object. Keep bytes charged until a revision-fenced HEAD proves its size.
        sql.exec("INSERT INTO abuse_storage(key,bytes) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET bytes=MAX(bytes,excluded.bytes)",key,bytes);
        sql.exec("DELETE FROM abuse_storage_writes WHERE key=? AND expires_at<=?",key,now);
        sql.exec("INSERT OR IGNORE INTO abuse_storage_reconcile_due(key) VALUES(?)",key);
        this.advanceStorageRevision(key);
      }
    });
  }

  storageReconciliationKeys(limit=32):string[] {
    return this.sql.exec<{key:string}>("SELECT key FROM abuse_storage_reconcile_due ORDER BY key LIMIT ?",limit).toArray().map(row=>row.key);
  }

  nextStorageReservationExpiry():number|null {
    return this.sql.exec<{expires_at:number}>("SELECT expires_at FROM abuse_storage_writes ORDER BY expires_at LIMIT 1").toArray()[0]?.expires_at??null;
  }

  storageReconciliation(key:string):{revision:number;pending:boolean} {
    const revision=this.sql.exec<{revision:number}>("SELECT revision FROM abuse_storage_versions WHERE key=?",key).toArray()[0]?.revision??0;
    const pending=this.sql.exec("SELECT 1 FROM abuse_storage_writes WHERE key=? LIMIT 1",key).toArray().length>0;
    return {revision,pending};
  }

  reconcileStorage(key:string,revision:number,bytes:number):boolean {
    if(!Number.isSafeInteger(bytes)||bytes<0) throw toApiError(invalidStorageSize());
    return this.transactionSync((sql) => {
      const current=this.storageReconciliation(key);
      if(current.pending || current.revision!==revision) return false;
      if(bytes===0) sql.exec("DELETE FROM abuse_storage WHERE key=?",key);
      else sql.exec("INSERT INTO abuse_storage(key,bytes) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET bytes=excluded.bytes",key,bytes);
      this.advanceStorageRevision(key);
      sql.exec("DELETE FROM abuse_storage_reconcile_due WHERE key=?",key);
      return true;
    });
  }

  finishStorageWrite(token:string):void {
    this.transactionSync((sql) => {
      const pending=sql.exec<{key:string;bytes:number}>("SELECT key,bytes FROM abuse_storage_writes WHERE token=?",token).toArray()[0];
      if(!pending) return;
      // RPC completion order need not match R2 commit order. Keep the high-water
      // reservation until a revision-checked HEAD observes the settled object.
      sql.exec("INSERT INTO abuse_storage(key,bytes) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET bytes=MAX(bytes,excluded.bytes)",pending.key,pending.bytes);
      sql.exec("DELETE FROM abuse_storage_writes WHERE token=? OR (key=? AND failed=1)",token,pending.key);
      this.advanceStorageRevision(pending.key);
    });
  }

  cancelStorageWrite(token:string):void {
    this.transactionSync((sql) => {
      const pending=sql.exec<{key:string}>("SELECT key FROM abuse_storage_writes WHERE token=?",token).toArray()[0];
      sql.exec("DELETE FROM abuse_storage_writes WHERE token=?",token);
      if(pending) this.advanceStorageRevision(pending.key);
    });
  }

  failStorageWrite(token:string):void {
    this.transactionSync((sql) => {
      const pending=sql.exec<{key:string}>("SELECT key FROM abuse_storage_writes WHERE token=?",token).toArray()[0];
      sql.exec("UPDATE abuse_storage_writes SET failed=1 WHERE token=?",token);
      if(pending) this.advanceStorageRevision(pending.key);
    });
  }

  recordStorageSize(key:string,bytes:number):void {
    this.sql.exec("DELETE FROM abuse_storage_writes WHERE key=? AND failed=1",key);
    if(bytes===0) this.sql.exec("DELETE FROM abuse_storage WHERE key=?",key);
    else this.sql.exec("UPDATE abuse_storage SET bytes=? WHERE key=?",bytes,key);
    this.advanceStorageRevision(key);
  }

  admitVm(id: string, lineage: string): number | null {
    return this.transactionSync((sql) => {
      const now=this.now();
      const status=this.status(now); this.assertAdmission(status);
      if(!status.eligible && !status.anomalyEligible) return null;
      const existing=sql.exec<{reserved_until:number;accounted_at:number}>("SELECT reserved_until,accounted_at FROM abuse_vms WHERE id=?",id).toArray()[0];
      if(existing && existing.reserved_until>now) return existing.reserved_until;
      // With quotas disabled, this deadline schedules observation only. It
      // reserves no quota and cannot deny or stop work.
      let deadline=now+60_000;
      if(status.eligible) {
        const reserved=sql.exec<{ms:number}>("SELECT COALESCE(SUM(MAX(MAX(reserved_until,?)-accounted_at,0)),0) ms FROM abuse_vms WHERE id<>?",now,id).one().ms;
        const unconfirmed=existing?Math.max(0,now-existing.accounted_at):0;
        const available=status.quotas.vmMinutesPerDay*60_000-status.usage.vmMinutes*60_000-reserved-unconfirmed;
        if(available<=0) throw new RateLimitError({ code: "new_tenant_vm_quota", message: `New-account daily VM quota reached or reserved (${status.quotas.vmMinutesPerDay} minutes). Purchase credits or contact support.` });
        deadline=now+Math.min(60_000,available);
      }
      sql.exec("INSERT INTO abuse_vms(id,lineage,accounted_at,reserved_until) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET reserved_until=excluded.reserved_until",id,lineage,now,status.eligible?deadline:0);
      return deadline||null;
    });
  }

  finishVm(id: string,account=true): void {
    this.transactionSync((sql) => {
      const status=this.status();
      if(account && (status.eligible || status.anomalyEligible)) this.accountVmTime(this.now(),id);
      sql.exec("DELETE FROM abuse_vms WHERE id=?",id);
      sql.exec("DELETE FROM abuse_vm_recovery WHERE vm_id=?",id);
    });
  }
  vms(): Array<{id:string;lineage:string;reserved_until:number}> { return this.sql.exec<{id:string;lineage:string;reserved_until:number}>("SELECT id,lineage,reserved_until FROM abuse_vms").toArray(); }

  requireVmRecovery(id:string,reason:string):void {
    this.transactionSync((sql) => {
      const existed=sql.exec("SELECT 1 FROM abuse_vm_recovery WHERE vm_id=?",id).toArray().length>0;
      sql.exec("INSERT INTO abuse_vm_recovery(vm_id,reason) VALUES(?,?) ON CONFLICT(vm_id) DO UPDATE SET reason=excluded.reason",id,reason);
      if(!existed) this.event("vm_recovery_required",`${id}: ${reason}`);
    });
  }

  clearVmRecovery(id:string):void { this.sql.exec("DELETE FROM abuse_vm_recovery WHERE vm_id=?",id); }

  sampleVm(id: string, egressBytes?: number, now=this.now()): AbuseStatus {
    this.transactionSync((sql) => {
      let status=this.status(now);
      if(status.eligible || status.anomalyEligible) { this.accountVmTime(now,id); status=this.status(now); }
      const config=abuseConfig(this.env);
      if(!status.anomalyEligible || (status.suspended && config.autoSuspendMode === "enforce")) return;
      if(status.usage.vmMinutes > status.quotas.vmMinutesPerDay*config.vmMultiplier) this.suspend(`VM usage exceeded ${config.vmMultiplier} times the daily quota`,now);
      if(egressBytes===undefined || !Number.isSafeInteger(egressBytes)||egressBytes<0) return;
      const row=sql.exec<{egress_bytes:number;egress_at:number;high_minutes:number}>("SELECT egress_bytes,egress_at,high_minutes FROM abuse_vms WHERE id=?",id).toArray()[0];
      if(!row) return;
      const elapsed=now-row.egress_at;
      // Require a full minute per independent sample. Counter resets break the streak.
      if(row.egress_at>0 && elapsed<60_000) return;
      const minute=Math.floor(now/60_000)-1;
      if(row.egress_at>0 && elapsed<=120_000 && egressBytes>=row.egress_bytes) {
        const bytesPerMinute=(egressBytes-row.egress_bytes)*60_000/elapsed;
        sql.exec("INSERT INTO abuse_egress_minutes(minute,bytes) VALUES(?,?) ON CONFLICT(minute) DO UPDATE SET bytes=bytes+excluded.bytes",minute,bytesPerMinute);
      }
      sql.exec("UPDATE abuse_vms SET egress_bytes=?,egress_at=? WHERE id=?",egressBytes,now,id);
      const recent=sql.exec<{minute:number;bytes:number}>("SELECT minute,bytes FROM abuse_egress_minutes WHERE minute<=? ORDER BY minute DESC LIMIT ?",minute,Math.ceil(config.egressMinutes)).toArray();
      if(recent.length>=config.egressMinutes && recent.every((r,index)=>r.minute===minute-index && r.bytes>=config.egressBytesPerMinute)) {
        this.suspend(`Tenant VM egress exceeded ${config.egressBytesPerMinute} bytes/minute for ${config.egressMinutes} consecutive minutes`,now);
      }
      sql.exec("DELETE FROM abuse_egress_minutes WHERE minute<?",minute-60);
    });
    return this.status(now);
  }

  private suspend(reason:string,now:number):void {
    if(abuseConfig(this.env).autoSuspendMode==="log") {
      const recent=this.sql.exec("SELECT 1 FROM abuse_events WHERE kind='would_suspend' AND reason=? AND at>? LIMIT 1",reason,now-60_000).toArray().length;
      if(!recent) { this.event("would_suspend",reason,undefined,now); console.warn({event:"tenant_abuse_would_suspend",tenantId:this.profile().id,reason}); }
      return;
    }
    const previous=this.sql.exec<{reason:string|null}>("SELECT reason FROM abuse_state WHERE id=1").one();
    if(previous.reason!==null) return;
    this.sql.exec("UPDATE abuse_state SET reason=?,suspended_at=? WHERE id=1",reason,now);
    this.event("suspended",reason,undefined,now);
    console.error(JSON.stringify({event:"tenant_abuse_suspended",tenantId:this.profile().id,reason}));
  }
  private event(kind:string,reason:string,operator?:string,now=this.now()):void {
    this.sql.exec("INSERT INTO abuse_events(id,at,kind,reason,operator) VALUES(?,?,?,?,?)",crypto.randomUUID(),now,kind,reason,operator??null);
  }
  unsuspend(reason="Operator restored access",operator?:string):AbuseStatus {
    this.transactionSync((sql) => {
      sql.exec("UPDATE abuse_state SET reason=NULL,suspended_at=NULL,suspension_kind=NULL WHERE id=1");
      this.resetUsageState();
      this.event("unsuspended",reason,operator);
    });
    return this.status();
  }
  private resetUsageState():void {
    const now=this.now(); const day=new Date(now).toISOString().slice(0,10);
    this.sql.exec("DELETE FROM abuse_daily WHERE day=?",day);
    this.sql.exec("DELETE FROM abuse_runs WHERE day=?",day);
    this.sql.exec("UPDATE abuse_vms SET accounted_at=?,reserved_until=0,high_minutes=0,egress_at=0,egress_bytes=0",now);
    this.sql.exec("DELETE FROM abuse_egress_minutes");
  }
  resetUsage(reason="Operator reset abuse usage",operator?:string):AbuseStatus {
    this.transactionSync(()=>{this.resetUsageState();this.event("usage_reset",reason,operator);});
    return this.status();
  }
  raiseQuota(input:Partial<AbuseQuotas>,operator?:string):AbuseStatus {
    const current=this.status(); const overrides={...current.overrides};
    for(const key of ["vmMinutesPerDay","r2Bytes","runsPerDay"] as const) if(input[key]!==undefined) {
      const n=input[key]!;
      if(!Number.isSafeInteger(n)||n<current.quotas[key]) throw toApiError(new BadRequestError({ code: "invalid_quota", message: `${key} must be an integer at least ${current.quotas[key]}` }));
      overrides[key]=n;
    }
    this.transactionSync((sql) => {
      sql.exec("UPDATE abuse_state SET overrides=? WHERE id=1",JSON.stringify(overrides));
      this.event("quota_raised",JSON.stringify(overrides),operator);
    });
    return this.status();
  }
}
