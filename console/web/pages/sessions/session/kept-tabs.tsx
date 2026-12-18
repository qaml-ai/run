import { Suspense, useEffect, useState, type ReactNode } from "react";
import { Code, Copy, Eraser, Minimize2, Trash2 } from "lucide-react";
import { CallFromCodeDialog } from "@/components/agent-code";
import { ConfirmDialog, DeleteAgentDialog, DuplicateAgentDialog } from "@/components/agent-dialogs";
import { ErrorAlert } from "@/components/common";
import type { RowMenuItem } from "@/components/row-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { reloadAgentIndex } from "@/lib/agent-index";
import { api, useApi, type AgentDetail } from "@/lib/api";
import { USE_V3 } from "@/lib/client/version";
import { openDrawer } from "@/lib/drawers";
import { navigate, useNavigationGuard } from "@/lib/router";
import { lazyNamed } from "@/lib/utils";
import { draftIsDirty, type SettingsDraft } from "@/pages/agent/settings-save";
import { sessionHref } from "../links";
import type { Toaster } from "./toast";

/*
 * The tabs and actions this page keeps from today's agent page. They read today's agent record (`AgentDetail`), so
 * this file is the one place the session page reaches past the client: everything else reads `lib/client`.
 */

const AgentSchedules = lazyNamed(() => import("@/pages/agent-schedules"), "AgentSchedules");
const AgentFiles = lazyNamed(() => import("@/pages/agent/files"), "AgentFiles");
const AgentRuns = lazyNamed(() => import("@/pages/agent/runs"), "AgentRuns");
const SuggestedEvals = lazyNamed(() => import("@/pages/evals"), "SuggestedEvals");
const AgentSettings = lazyNamed(() => import("@/pages/agent/settings"), "AgentSettings");

export type KeptTabName = "runs" | "evals" | "files" | "schedules" | "settings";
export type Dialog = "code" | "duplicate" | "summarize" | "clear" | "delete";

const needsRecord = (tab?: string) => tab === "runs" || tab === "files" || tab === "settings";
const agentPath = (id: string) => `/v2/agents/${encodeURIComponent(id)}`;

/**
 * Today's record for the kept tabs, with Settings' unsaved draft. It's read once a tab that needs it opens, then kept,
 * so the draft and the unsaved-changes guard survive moving between this session's tabs.
 */
export function useKept(id: string, tab: string | undefined) {
  const [wanted, setWanted] = useState(needsRecord(tab));
  useEffect(() => {
    if (needsRecord(tab)) setWanted(true);
  }, [tab]);
  const record = useApi<AgentDetail>(wanted ? agentPath(id) : undefined);
  const [draft, setDraft] = useState<SettingsDraft>({});
  // Once the session is deleted its edits go with it, so leaving asks nothing.
  const [deleted, setDeleted] = useState(false);
  const unsaved = !!record.data && !deleted && draftIsDirty(record.data, draft);
  const own = sessionHref(id);
  useNavigationGuard(unsaved, {
    title: "Discard unsaved changes?",
    description: "Your edits to this session's settings haven't been saved.",
    allows: to => to === own || to.startsWith(own + "/"),
  });
  useEffect(() => {
    if (!deleted) return;
    // The lists (and the sidebar's count) drop it now, not at their next read.
    void reloadAgentIndex();
    navigate("sessions");
  }, [deleted]);
  return { record, draft, setDraft, unsaved, markDeleted: () => setDeleted(true) };
}
export type Kept = ReturnType<typeof useKept>;

const loading = <Skeleton className="h-64 w-full" />;

export function KeptTab({ tab, id, kept, onChanged, onDialog }: {
  tab: KeptTabName;
  id: string;
  kept: Kept;
  /** The session changed (saved settings, a repository attached): read it again. */
  onChanged: () => void;
  onDialog: (dialog: Dialog) => void;
}) {
  const { record } = kept;
  let body: ReactNode;
  if (tab === "evals") body = <SuggestedEvals key={id} agent={id} />;
  else if (tab === "schedules") body = <AgentSchedules agentId={id} />;
  else if (!record.data) return record.error ? <ErrorAlert error={record.error} /> : loading;
  else if (tab === "runs") body = <AgentRuns agent={record.data} onOpenRun={runId => openDrawer("run", runId)} />;
  else if (tab === "files") {
    body = <AgentFiles agent={record.data} onRepoReady={() => { void record.reload(); onChanged(); }} />;
  } else {
    body = (
      <AgentSettings
        sessionConfig={USE_V3}
        agent={record.data}
        draft={kept.draft}
        onDraftChange={kept.setDraft}
        onSaved={async () => {
          onChanged();
          await record.reload();
        }}
        onClear={() => onDialog("clear")}
        onDelete={() => onDialog("delete")}
      />
    );
  }
  return <Suspense fallback={loading}>{body}</Suspense>;
}

/** The "…" menu's actions, as today's agent page has them, with "session" for the instance. */
export function sessionMenu(open: (dialog: Dialog) => void): RowMenuItem[] {
  return [
    { label: "Call from code", description: "Code that sends it a message and prints the reply.", icon: <Code />, onSelect: () => open("code") },
    { label: "Duplicate", description: "Copy this session with its history and files.", icon: <Copy />, onSelect: () => open("duplicate") },
    { label: "Summarize history", description: "Replaces old messages with a summary to save tokens.", icon: <Minimize2 />, onSelect: () => open("summarize") },
    { label: "Clear conversation", description: "Deletes every message. Files, settings and schedules stay.", icon: <Eraser />, onSelect: () => open("clear") },
    { label: "Delete session", description: "Deletes it with its history. Its repository stays.", icon: <Trash2 />, destructive: true, onSelect: () => open("delete") },
  ];
}

export function SessionDialogs({ dialog, onDialog, session, kept, toast, onChanged }: {
  dialog?: Dialog;
  onDialog: (dialog?: Dialog) => void;
  session: { id: string; key: string };
  kept: Kept;
  toast: Toaster;
  /** The history changed (summarized, cleared): read it again. */
  onChanged: () => void;
}) {
  const { id, key } = session;
  const openChange = (which: Dialog) => (open: boolean) => onDialog(open ? which : undefined);
  return (
    <>
      <CallFromCodeDialog agentKey={key} name={key} open={dialog === "code"} onOpenChange={openChange("code")} />
      <DuplicateAgentDialog agent={session} open={dialog === "duplicate"} onOpenChange={openChange("duplicate")} />
      <ConfirmDialog
        open={dialog === "summarize"}
        onOpenChange={openChange("summarize")}
        title={`Summarize ${key}'s history?`}
        description="Older messages are replaced with one summary, so each run sends fewer tokens. Files and settings don't change."
        confirm="Summarize history"
        onConfirm={async () => {
          const result = await api<{ compactedCount: number }>(`${agentPath(id)}/compact`, { method: "POST", body: {} });
          toast.show({
            text: result.compactedCount
              ? `Summarized ${result.compactedCount} message${result.compactedCount === 1 ? "" : "s"}.`
              : "There was nothing old enough to summarize.",
          });
          onChanged();
        }}
      />
      <ConfirmDialog
        open={dialog === "clear"}
        onOpenChange={openChange("clear")}
        title={`Clear ${key}'s conversation?`}
        description="Every message goes, and the next run starts fresh. Files, settings and schedules stay. This can't be undone."
        confirm="Clear conversation"
        destructive
        onConfirm={async () => {
          await api(`${agentPath(id)}/reset-context`, { method: "POST", body: { keepLast: 0 } });
          toast.show({ text: "Conversation cleared." });
          onChanged();
        }}
      />
      <DeleteAgentDialog agent={session} open={dialog === "delete"} onOpenChange={openChange("delete")} onDeleted={kept.markDeleted} />
    </>
  );
}
