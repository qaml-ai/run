/**
 * The migration report `POST /anthropic/v1/_camelrun/import` returns, for a dry run and a real run alike: one item per
 * object or reference with a status and a reason, what each model became, how tools, permissions and networking
 * changed, which sessions are ready to use, notes for what the importer never moves (always present), counts, an
 * "after importing" checklist and a plain-text summary.
 *
 * Nothing here does I/O; `importer.ts` fills a `ReportBuilder` as it reads Anthropic and writes camelRun.
 */

/** What happened to one object or reference. */
export type ItemStatus = "imported" | "imported_with_changes" | "skipped" | "needs_action";

export type ItemKind =
  | "agent"
  | "agent_version"
  | "environment"
  | "session"
  /** An account vault: its credentials are write-only at Anthropic. */
  | "vault"
  /** A session's `vault_ids` entry. */
  | "vault_reference"
  /** A file in the session's container (listed by the Files API, seen in the transcript, or mounted). */
  | "file"
  /** A session resource that is a GitHub repository. */
  | "repository_reference"
  /** A session resource that is a memory store. */
  | "memory_store_reference"
  /** A memory store, copied with its current memories. */
  | "memory_store";

export interface ReportItem {
  kind: ItemKind;
  /** The Anthropic id (`agent_…@3` for a version); for a file, its Anthropic file id or its path. */
  id: string;
  status: ItemStatus;
  reason: string;
  /** Set on `imported_with_changes`: each difference from the Anthropic object. */
  changes?: string[];
  /** Set on `needs_action`: the exact thing to do. */
  next_step?: string;
  docs?: string;
  session_id?: string;
  agent_id?: string;
  environment_id?: string;
  /** Files: where it was in the Anthropic container, and (when copied) where it is in the camelRun workspace. */
  path?: string;
  camelrun_path?: string;
  size_bytes?: number;
  source?: "session_outputs" | "transcript" | "mounted_resource";
}

export interface ModelMapping {
  anthropic_model: string;
  /** The camelRun model ref sessions run on; null when it could not be mapped. Never a silent substitute. */
  camelrun_model: string | null;
  status: Exclude<ItemStatus, "skipped">;
  reason: string;
  next_step?: string;
  docs?: string;
  /** Agent versions (`agent_…@2`) and sessions that use it. */
  used_by: string[];
}

export type ToolDifferenceStatus = "honoured" | "changed" | "dropped" | "not_enforced" | "enforced" | "needs_action";

export interface ToolDifference {
  /** `agent_…@2` for an agent version (sessions share their version's entries), `env_…` for networking. */
  subject: string;
  kind: "toolset" | "permission" | "mcp_server" | "custom_tool" | "skill" | "multiagent" | "networking" | "web_search";
  status: ToolDifferenceStatus;
  detail: string;
  next_step?: string;
  docs?: string;
}

/** Something the importer never moves. Always present, whatever the account holds. */
export interface NotMovedNote {
  what: "workspace_files" | "environment_packages" | "vault_secrets" | "mcp_credentials" | "memory_store_history" | "files" | "deployments_and_schedules" | "skills" | "outcome_evaluations";
  detail: string;
  next_step: string;
  docs: string;
}

export interface SessionReadiness {
  id: string;
  ready_to_use: boolean;
  /** Why it is not ready (empty when it is): each a needs_action item, model or tool difference of this session. */
  blockers: string[];
}

export type Counts = Record<ItemStatus, number> & { total: number };

export interface ImportReport {
  dry_run: boolean;
  /** Plain-text summary: what is ready, what needs action, the checklist. */
  summary: string;
  counts: Partial<Record<ItemKind, Counts>> & { all: Counts };
  items: ReportItem[];
  models: ModelMapping[];
  tools: ToolDifference[];
  sessions_ready: SessionReadiness[];
  not_moved: NotMovedNote[];
  checklist: string[];
  // The original report fields, kept for existing callers.
  agents: { imported: string[]; skipped: string[] };
  environments: { imported: string[]; skipped: string[] };
  sessions: { imported: Array<{ id: string; messages: number }>; skipped: string[]; failed: Array<{ id: string; error: string }> };
  needs_reentry: Array<{ kind: "vault" | "session_vaults" | "session_resources"; id: string; detail: string }>;
  /** Every change and needs-action reason as one line each, plus the not-moved notice; never empty. */
  warnings: string[];
}

export const GUIDE = "https://run.camelai.com/docs/guides/migrate-from-claude-managed-agents.md";
export const API_V2 = "https://github.com/qaml-ai/run/blob/main/v2/docs/API_V2.md";
export const DOCS = {
  workspaceFiles: `${GUIDE}#workspace-files`,
  packages: `${GUIDE}#environment-packages`,
  secrets: `${GUIDE}#vault-secrets-and-mcp-credentials`,
  memory: `${GUIDE}#memory-stores`,
  files: `${GUIDE}#files-and-mounted-resources`,
  schedules: `${GUIDE}#deployments-and-scheduled-runs`,
  skills: `${GUIDE}#skills`,
  outcomes: `${GUIDE}#outcomes`,
  models: `${GUIDE}#models`,
  tools: `${GUIDE}#tools-and-permissions`,
  networking: `${GUIDE}#networking`,
  repos: `${API_V2}#repos-v2repos`,
} as const;

/** The steps for a file the importer could not copy; `sessionId` names the camelRun agent `cma_<session id>`. */
export function fileNextStep(sessionId: string, path: string): string {
  return (
    `Download ${path} from the Anthropic session, then write it to the camelRun workspace: ` +
    `GET /v2/agents/cma_${sessionId} gives repoId, then POST /v2/repos/<repoId>/write with ` +
    `{"puts":[{"path":"<path under /workspace>","base64":"…"}]}`
  );
}

export const NOT_MOVED: NotMovedNote[] = [
  {
    what: "workspace_files",
    detail:
      "Transcripts are copied; the files in each session's container are not. Anthropic's API lists only the files a " +
      "session wrote to /mnt/session/outputs/ (copy_files: true copies those); files anywhere else in the container " +
      "cannot be read through the API, so they are listed only when the transcript shows the agent writing them.",
    next_step:
      "For each `file` item with status needs_action, download the file from Anthropic (or have the Anthropic agent " +
      "copy it to /mnt/session/outputs/ and re-run with copy_files) and write it with POST /v2/repos/<repoId>/write " +
      "(repoId from GET /v2/agents/cma_<session id>).",
    docs: DOCS.workspaceFiles,
  },
  {
    what: "environment_packages",
    detail:
      "Environment `packages` install once and every session boots from a snapshot of the result: apt from Debian " +
      "trixie's signed archive (as root, at build time only), pip, npm, cargo and go as the sandbox user (uid 1000). " +
      "gem packages need Ruby, which the image does not include.",
    next_step: "For an environment with status needs_action, replace the packages camelRun cannot install (POST /v1/environments/:id), or install them from the session.",
    docs: DOCS.packages,
  },
  {
    what: "vault_secrets",
    detail: "Vault credentials are write-only at Anthropic, so no secret is copied. Imported sessions have no vault_ids.",
    next_step:
      "Recreate each vault in camelRun (POST /v1/vaults) and re-enter its static_bearer, mcp_oauth and " +
      "environment_variable credentials (POST /v1/vaults/:id/credentials), then name the " +
      "vaults in new sessions' vault_ids. Model keys go in PUT /v2/providers/:provider.",
    docs: DOCS.secrets,
  },
  {
    what: "mcp_credentials",
    detail: "MCP server URLs are copied; the credentials they used (from vaults) are not, so authenticated servers fail until re-entered.",
    next_step:
      "Store the token in a camelRun vault (POST /v1/vaults/:id/credentials, static_bearer) and create a session with its vault_ids, " +
      "or PUT /v2/agents/cma_<session id> with mcpServers: [{ name, url, headers: { Authorization: \"Bearer …\" } }].",
    docs: DOCS.secrets,
  },
  {
    what: "memory_store_history",
    detail:
      "Memory stores are copied with their current memories (same store ids, new memory ids). Their memory version " +
      "history is not, and an imported session does not mount the stores it had: stores attach when a session is created.",
    next_step: "Attach the imported stores to new sessions (resources: [{ type: \"memory_store\", memory_store_id }] on POST /v1/sessions).",
    docs: DOCS.memory,
  },
  {
    what: "files",
    detail: "Files API uploads and mounted file or repository resources are not copied; Anthropic does not let uploaded files be downloaded.",
    next_step: "Upload the originals from your own copy into the session's workspace (POST /v2/repos/<repoId>/write), or a repository with POST /v2/repos.",
    docs: DOCS.files,
  },
  {
    what: "deployments_and_schedules",
    detail: "Deployments and scheduled runs are not read or copied; nothing runs on a schedule after the import.",
    next_step: "Recreate each schedule with POST /v2/agents/cma_<session id>/schedules (cron, optional timeZone).",
    docs: DOCS.schedules,
  },
  {
    what: "skills",
    detail: "Anthropic prebuilt skills are dropped; custom skills are referenced by their Anthropic id and their content is not copied (sessions of such an agent are refused until the reference is replaced).",
    next_step: "Upload each skill's files with POST /anthropic/v1/skills (client.skills.create), then update the agent's skills to the new skill id.",
    docs: DOCS.skills,
  },
  {
    what: "outcome_evaluations",
    detail:
      "A session's user.define_outcome is imported as a user message holding its description and an inline rubric (a " +
      "file rubric is named, not copied); the grader's evaluations are not, and an outcome still in progress does not " +
      "continue after the import.",
    next_step: "To keep grading, send a new user.define_outcome to the imported session (upload a file rubric again first).",
    docs: DOCS.outcomes,
  },
];

const emptyCounts = (): Counts => ({ imported: 0, imported_with_changes: 0, skipped: 0, needs_action: 0, total: 0 });

export class ReportBuilder {
  readonly items: ReportItem[] = [];
  readonly tools: ToolDifference[] = [];
  private readonly models = new Map<string, ModelMapping>();
  private readonly toolSubjects = new Set<string>();
  /** Session id → the agent version subject and model id it runs, for readiness. */
  private readonly sessionUses = new Map<string, { subject: string; model: string; environmentId: string | null }>();

  item(item: ReportItem): ReportItem {
    if (item.changes && item.changes.length === 0) delete item.changes;
    if (item.status === "imported" && item.changes?.length) item.status = "imported_with_changes";
    this.items.push(item);
    return item;
  }

  /** Records what a model id became (the first time it is seen; `mapping` may then be null) and who uses it. */
  model(anthropicModel: string, mapping: Omit<ModelMapping, "anthropic_model" | "used_by"> | null, usedBy: string): void {
    const existing = this.models.get(anthropicModel);
    if (existing) {
      if (!existing.used_by.includes(usedBy)) existing.used_by.push(usedBy);
      return;
    }
    if (!mapping) throw new Error(`model ${anthropicModel} recorded without a mapping`);
    this.models.set(anthropicModel, { anthropic_model: anthropicModel, ...mapping, used_by: [usedBy] });
  }

  hasModel(anthropicModel: string): boolean {
    return this.models.has(anthropicModel);
  }

  /** Tool differences of one agent version, recorded once however many sessions run it. */
  toolsFor(subject: string, build: () => ToolDifference[]): void {
    if (this.toolSubjects.has(subject)) return;
    this.toolSubjects.add(subject);
    this.tools.push(...build());
  }

  useSession(sessionId: string, subject: string, model: string, environmentId: string | null): void {
    this.sessionUses.set(sessionId, { subject, model, environmentId });
  }

  finish(dry_run: boolean): ImportReport {
    const counts: ImportReport["counts"] = { all: emptyCounts() };
    for (const it of this.items) {
      const c = (counts[it.kind] ??= emptyCounts());
      c[it.status]++;
      c.total++;
      counts.all[it.status]++;
      counts.all.total++;
    }
    const models = [...this.models.values()];

    const sessionsReady: SessionReadiness[] = [];
    for (const s of this.items.filter((i) => i.kind === "session")) {
      const blockers: string[] = [];
      if (s.status === "needs_action") blockers.push(`session: ${s.reason}`);
      for (const it of this.items) {
        if (it.kind !== "session" && it.session_id === s.id && it.status === "needs_action") blockers.push(`${it.kind} ${it.path ?? it.id}: ${it.reason}`);
      }
      const uses = this.sessionUses.get(s.id);
      if (uses) {
        const m = this.models.get(uses.model);
        if (m?.status === "needs_action") blockers.push(`model ${uses.model}: ${m.reason}`);
        for (const t of this.tools) {
          if (t.status === "needs_action" && (t.subject === uses.subject || t.subject === uses.environmentId)) blockers.push(`${t.kind} (${t.subject}): ${t.detail}`);
        }
        const env = uses.environmentId ? this.items.find((i) => i.kind === "environment" && i.id === uses.environmentId) : undefined;
        if (env?.status === "needs_action") blockers.push(`environment ${env.id}: ${env.reason}`);
      }
      sessionsReady.push({ id: s.id, ready_to_use: blockers.length === 0, blockers });
    }

    const needsAction = this.items.filter((i) => i.status === "needs_action");
    const fileItems = this.items.filter((i) => i.kind === "file");
    const checklist = [
      `Files: ${fileItems.filter((f) => f.status === "needs_action").length} file(s) to move by hand into the camelRun workspace (items of kind "file"); files the agent wrote outside /mnt/session/outputs/ are not visible to the importer, so check each session's container too.`,
      `Secrets: re-enter ${this.items.filter((i) => i.kind === "vault").length} vault(s) and the MCP credentials of ${this.items.filter((i) => i.kind === "vault_reference").length} session vault reference(s).`,
      `Models: ${models.filter((m) => m.status === "needs_action").length} model(s) could not be mapped; ${models.filter((m) => m.status === "imported_with_changes").length} run differently (see models).`,
      `Tools: review ${this.tools.filter((t) => t.status !== "honoured").length} tool, permission or networking difference(s) (see tools).`,
      `Packages: install ${this.items.filter((i) => i.kind === "environment" && i.status === "needs_action").length} environment(s)' packages in the session or the system prompt.`,
      "Schedules and deployments: recreate them with POST /v2/agents/cma_<session id>/schedules.",
      "Memory stores and skills: attach the imported memory stores to new sessions (resources on POST /v1/sessions), upload skills with POST /anthropic/v1/skills and point the agents at the new ids.",
      `Then try each session: ${sessionsReady.filter((s) => s.ready_to_use).length} of ${sessionsReady.length} are ready to use now (sessions_ready).`,
    ];

    const lines: string[] = [];
    lines.push(dry_run ? "Claude Managed Agents import: dry run (nothing was written)." : "Claude Managed Agents import: done.");
    const kindLine = (label: string, kind: ItemKind) => {
      const c = counts[kind];
      if (!c) return `${label}: 0`;
      return `${label}: ${c.imported + c.imported_with_changes} imported (${c.imported_with_changes} with changes), ${c.skipped} skipped, ${c.needs_action} need action`;
    };
    lines.push(`${kindLine("Agents", "agent")}. ${kindLine("Agent versions", "agent_version")}.`);
    lines.push(`${kindLine("Environments", "environment")}. ${kindLine("Sessions", "session")}.`);
    lines.push(`Ready to use: ${sessionsReady.filter((s) => s.ready_to_use).length} of ${sessionsReady.length} session(s).`);
    for (const s of sessionsReady.filter((r) => !r.ready_to_use).slice(0, 20)) lines.push(`- ${s.id}: ${s.blockers.length} blocker(s): ${s.blockers[0]}`);
    if (models.length > 0) {
      lines.push("Models:");
      for (const m of models) lines.push(`- ${m.anthropic_model} -> ${m.camelrun_model ?? "NOT MAPPED"} (${m.status}): ${m.reason}`);
    }
    if (needsAction.length > 0) {
      lines.push(`Needs action (${needsAction.length}):`);
      for (const it of needsAction.slice(0, 50)) {
        lines.push(`- ${it.kind} ${it.path ?? it.id}${it.session_id && it.kind !== "session" ? ` (session ${it.session_id})` : ""}: ${it.reason}${it.next_step ? ` Next: ${it.next_step}` : ""}`);
      }
      if (needsAction.length > 50) lines.push(`- … and ${needsAction.length - 50} more (items with status needs_action).`);
    }
    lines.push(`Not moved by the importer: ${NOT_MOVED.map((n) => n.what.replace(/_/g, " ")).join(", ")} (see not_moved).`);
    lines.push("After importing:");
    checklist.forEach((c, i) => lines.push(`${i + 1}. ${c}`));

    const agents: ImportReport["agents"] = { imported: [], skipped: [] };
    const environments: ImportReport["environments"] = { imported: [], skipped: [] };
    const sessions: ImportReport["sessions"] = { imported: [], skipped: [], failed: [] };
    const needsReentry: ImportReport["needs_reentry"] = [];
    const warnings: string[] = [];
    const vaultRefs = new Map<string, string[]>(), resCounts = new Map<string, number>();
    for (const it of this.items) {
      if (!it.session_id) continue;
      if (it.kind === "vault_reference") (vaultRefs.get(it.session_id) ?? vaultRefs.set(it.session_id, []).get(it.session_id)!).push(it.id);
      else if (it.kind === "repository_reference" || it.kind === "memory_store_reference" || (it.kind === "file" && it.source === "mounted_resource")) {
        resCounts.set(it.session_id, (resCounts.get(it.session_id) ?? 0) + 1);
      }
    }
    for (const it of this.items) {
      if (it.kind === "agent") {
        if (it.status === "imported" || it.status === "imported_with_changes") agents.imported.push(it.id);
        else if (it.reason.startsWith("already in camelRun")) agents.skipped.push(it.id);
        else if (it.reason === "its id is not a valid Managed Agents id") warnings.push("an agent with an invalid id was skipped");
        else if (it.status === "skipped") warnings.push(`agent ${it.id}: ${it.reason}`);
      } else if (it.kind === "environment") {
        if (it.status !== "skipped") environments.imported.push(it.id);
        else if (it.reason.startsWith("already in camelRun")) environments.skipped.push(it.id);
        else warnings.push(`environment ${it.id}: not found at Anthropic`);
      } else if (it.kind === "vault") {
        if (it.id === "vaults") warnings.push(it.reason.replace(/; any secret they hold must be re-entered$/, ""));
        else needsReentry.push({ kind: "vault", id: it.id, detail: it.reason.replace(/: its credentials are write-only at Anthropic, so none were copied$/, ": credentials are write-only at Anthropic") });
      } else if (it.kind === "memory_store" && it.status === "needs_action") {
        warnings.push(it.id === "memory_stores" ? it.reason.replace(/; none were copied$/, "") : `memory store ${it.id}: ${it.reason.replace(/^not copied: /, "")}`);
      } else if (it.kind === "session") {
        if (it.status === "skipped") sessions.skipped.push(it.id);
        else if (it.reason === "not found at Anthropic") sessions.failed.push({ id: it.id, error: "not found at Anthropic" });
        else if (it.reason.startsWith("import failed: ")) sessions.failed.push({ id: it.id, error: it.reason.slice("import failed: ".length) });
        else {
          const m = /^transcript copied \((\d+) message\(s\)\)/.exec(it.reason);
          sessions.imported.push({ id: it.id, messages: m ? Number(m[1]) : 0 });
          const vaults = vaultRefs.get(it.id), resCount = resCounts.get(it.id) ?? 0;
          if (vaults?.length) needsReentry.push({ kind: "session_vaults", id: it.id, detail: `uses vaults ${vaults.join(", ")}` });
          if (resCount > 0) needsReentry.push({ kind: "session_resources", id: it.id, detail: `${resCount} mounted resource(s) not copied; use camelRun repos` });
        }
      }
      if (it.status === "needs_action") warnings.push(`${it.kind} ${it.path ?? it.id}: ${it.reason}`);
    }
    for (const m of models) if (m.status === "needs_action") warnings.push(`model ${m.anthropic_model}: ${m.reason}`);
    for (const t of this.tools) if (t.status !== "honoured" && t.status !== "enforced") warnings.push(`${t.subject} ${t.kind}: ${t.detail}`);
    warnings.push("Transcripts are copied. Workspace files, environment packages, vault secrets, MCP credentials, memory store history, files, deployments and scheduled runs are not: see not_moved");

    return {
      dry_run,
      summary: lines.join("\n"),
      counts,
      items: this.items,
      models,
      tools: this.tools,
      sessions_ready: sessionsReady,
      not_moved: NOT_MOVED,
      checklist,
      agents,
      environments,
      sessions,
      needs_reentry: needsReentry,
      warnings: [...new Set(warnings)],
    };
  }
}


/** A kind of thing a dry run found not ready, and how many: the importer's demand signal (`compat_import_gap`). */
export interface ImportGap {
  /** `item:<kind>`, `tool:<kind>` or `model:<anthropic model>`: never an id, a path or a reason's text. */
  kind: string;
  status: "needs_action" | "dropped";
  count: number;
}

/** At most this many gap kinds per import (the Analytics Engine points one dry run writes). */
export const MAX_IMPORT_GAPS = 24;

/** What the report says is not ready, by kind: needs_action items and models, needs_action or dropped tools. */
export function importGaps(report: Pick<ImportReport, "items" | "models" | "tools">): ImportGap[] {
  const counts = new Map<string, ImportGap>();
  const add = (kind: string, status: ImportGap["status"]) => {
    const key = `${kind}\u0000${status}`;
    const gap = counts.get(key);
    if (gap) gap.count++;
    else counts.set(key, { kind, status, count: 1 });
  };
  for (const it of report.items) if (it.status === "needs_action") add(`item:${it.kind}`, "needs_action");
  for (const m of report.models) if (m.status === "needs_action") add(`model:${m.anthropic_model.slice(0, 96)}`, "needs_action");
  for (const t of report.tools) if (t.status === "needs_action" || t.status === "dropped") add(`tool:${t.kind}`, t.status);
  return [...counts.values()].sort((a, b) => b.count - a.count).slice(0, MAX_IMPORT_GAPS);
}
