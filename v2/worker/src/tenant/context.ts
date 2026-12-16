import type { StatelessWaitOutcome } from "./admission-queue.ts";
import type { AutoTopUp } from "../auto-top-up.ts";
import type { AbuseControlsOptions, AbuseStatus, TenantAbuseControls } from "../abuse-controls.ts";
import type { VaultOAuthTokenResult } from "../compat/vault-oauth.ts";
import type { WagTokenBroker } from "../credentials/wag-exchange.ts";
import type { AlarmJobs } from "../lib/alarm-jobs.ts";
import type { TenantDO } from "../tenant-do.ts";
import type { Env } from "../types.ts";

/**
 * The TenantDO instance as the functions in `tenant/*` see it: its public methods plus the internal fields the
 * class keeps. Every function takes it as `t`; the class passes itself (`tenant(this)` in `tenant-do.ts`).
 */
export type Tenant = Omit<TenantDO, never> & TenantInternals;

export interface TenantInternals {
  readonly ctx: DurableObjectState;
  readonly env: Env;
  /** transfer-window.ts: whether this object already scheduled its reset. */
  readonly bindingPending: { abortScheduled?: boolean };
  readonly autoTopUp: AutoTopUp;
  schemaReady: boolean;
  otelDraining?: boolean;
  readonly alarmJobs: AlarmJobs;
  /** Jobs running in this isolate, with the earliest time a caller asked for while each ran. */
  readonly runningJobs: Map<string, number | null>;
  abuseState?: TenantAbuseControls;
  /** Options for `abuseState` (tests pin the quota day; production passes none). */
  readonly abuseControlsOptions: AbuseControlsOptions;
  abuseInventoryStep?: Promise<{done:boolean;phase:string;objects:number;bytes:number;skipped:number;status:AbuseStatus}>;
  textRunSchemaReady: boolean;
  voiceSchemaReady: boolean;
  consoleAccountsSchemaReady: boolean;
  scanLoginSchemaReady: boolean;
  firstApiKeyRunKnown: boolean;
  /** The abuse identity kind, once known, for a legacy console key (`recordFirstApiKeyRun`). */
  legacyKeyIdentityKind?: "self_serve" | "operator_made" | "operator";
  lastKeyTouchAt: Map<string, number>;
  channelMutation: Promise<unknown>;
  /** Vault OAuth refreshes running in this object, one per credential (`compat/vault-oauth.ts`). */
  readonly vaultOAuthInFlight: Map<string, Promise<VaultOAuthTokenResult>>;
  /** Vault `wag` credentials' tokens (credentials/wag-exchange.ts). */
  /** Made on the first `vaultWagToken` (the module is loaded then). */
  wagBroker: WagTokenBroker | null;
  /** Fast-path flag: false once a probe found `admission_queue` empty; set true on every enqueue. */
  mayHaveAdmissionQueue: boolean;
  admissionAlarmDirty?: boolean;
  nextSlotSweepAt?: number;
  slotSweepAfter?: string;
  readonly statelessAdmissionWaiters: Map<string, Set<(outcome: StatelessWaitOutcome) => void>>;
  readonly statelessAdmissionFailures: Map<string, { code: string; message: string }>;
}
