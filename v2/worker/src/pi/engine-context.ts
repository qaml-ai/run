import type { AsyncLocalStorage } from "node:async_hooks";
import type { Registry } from "@earendil-works/pi-durable";
import type { BrowserSessionManager } from "../browser-session/engine.ts";
import type { SkillRecord } from "../skills.ts";
import type { PiAgentEngine, PiAgentHost } from "./agent-engine.ts";
import type { TmpScratchEntry } from "./camelfs-env.ts";
import type { DiscoveredMcpToolMeta } from "../lib/mcp-tasks.ts";
import type { HumanInputRequiredEvent } from "./extensions.ts";
import type { ActiveRunTracker } from "./engine-shared.ts";
import type { PiHarnessHost } from "./harness-host.ts";
import type { buildPiModels } from "./models.ts";
import type * as billing from "./engine-billing.ts";
import type * as extensions from "./engine-extensions.ts";
import type * as history from "./engine-history.ts";
import type * as runTracker from "./engine-run-tracker.ts";

/**
 * The PiAgentEngine instance as the functions in `pi/engine-*` see it: its public members, plus the private ones
 * kept on the class for tests. Every function takes it as `t` (`engine(this)` in `agent-engine.ts`).
 */
export type Engine = Omit<PiAgentEngine, never> & EngineInternals;

/** A module function `(t, ...args) => R` as the method `(...args) => R` the class delegates to it. */
type Method<F> = F extends (t: Engine, ...args: infer A) => infer R ? (...args: A) => R : never;

export interface StandaloneSignalSlot {
  value?: unknown;
  waiters: Set<(value: unknown) => void>;
}

export interface EngineInternals {
  readonly harness: PiHarnessHost;
  readonly host: PiAgentHost;
  readonly registry: Registry;
  modelsNeedRefresh: boolean;
  currentModelId: string;
  currentModels: Awaited<ReturnType<typeof buildPiModels>> | null;
  readonly standaloneTool: AsyncLocalStorage<boolean>;
  /** Standalone workflow tool signal waiters/buffer (`executeRegisteredTool`, taskId = 0), keyed by `signal\0key`. */
  readonly standaloneSignals: Map<string, StandaloneSignalSlot>;
  /** Standalone workflow interactive `onInputRequired` capture (`executeRegisteredTool`, taskId = 0), keyed by `callId`. */
  readonly standaloneInputCaptures: Map<string, (ev: HumanInputRequiredEvent) => void>;
  activeTracker: ActiveRunTracker | null;
  /** Compaction tasks whose bounded summary failed and declined (`onCompactionFailed`), read by idle and manual compaction. */
  readonly failedCompactions: Map<number, { reason: string; message: string }>;
  /** Inputs whose answer is being delivered to pi in this isolate (respondToInput). */
  readonly answeringInputs: Set<string>;
  rootReady: boolean;
  historyIndexesReady: boolean;
  installedCustomFingerprint: string;
  installedMcpFingerprint: string;
  /** The MCP server list the installed `camelrun-mcp` tools were discovered from (set even when discovery failed). */
  mcpToolsFingerprint: string;
  readonly mcpToolMeta: Map<string, DiscoveredMcpToolMeta>;
  lastAppliedAgentConfigFp: string;
  readonly tmpEntries: Map<string, TmpScratchEntry>;
  readonly activeBillingWork: Set<Promise<unknown>>;
  resolvedSkillsCache: { key: string; skills: SkillRecord[]; expiresAt: number } | null;
  blockedImagesCache: Set<string> | null;
  /** A workspace VM prewarm in flight (`prewarmVm`), awaited by the next bash command. Never rejects. */
  vmPrewarm: Promise<void> | null;
  /** How the last prewarm booted its VM, until its first command reports it (`takePrewarmBootSource`). */
  prewarmBootSource: import("../types.ts").VmBootSource | null;
  /** Until when this agent's VM is known to be up (a prewarm or a command); prewarms skip until then. */
  vmWarmUntil: number;
  historyTablesReady: boolean;
  browserSessionManager: BrowserSessionManager | null;
  // Private test-hook delegators kept on PiAgentEngine:
  getRootConversation: Method<typeof history.getRootConversation>;
  resolveSandboxEnvironment: Method<typeof extensions.resolveSandboxEnvironment>;
  recordVmBillableMs: Method<typeof billing.recordVmBillableMs>;
  assertVmComputeCredits: Method<typeof billing.assertVmComputeCredits>;
  handleBillingUsage: Method<typeof billing.handleBillingUsage>;
  syncRunEntriesFromPi: Method<typeof runTracker.syncRunEntriesFromPi>;
  trackSubmissionSettlement: Method<typeof runTracker.trackSubmissionSettlement>;
  finishTrackedRun: Method<typeof runTracker.finishTrackedRun>;
  recordRunRepoCommit: Method<typeof history.recordRunRepoCommit>;
}
