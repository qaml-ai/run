import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { useCopyFeedback } from "@/components/common";
import { CopyAsPrompt } from "@/components/obs/copy-as-prompt";
import { InlineLink, inlineLinkStyle } from "@/components/obs/inline-link";
import { PreviewBreadcrumb } from "@/components/obs/placeholder";
import { StatusDot } from "@/components/obs/status-dot";
import { DetailHeader } from "@/components/page-header";
import { RowMenu } from "@/components/row-menu";
import { useSessionRuns, useSessionTotals } from "@/lib/client/sessions";
import type { SessionDetail, SessionRun, SessionSchedule } from "@/lib/client/types";
import { agentPath } from "@/lib/config-changes";
import { formatSpend } from "@/lib/time-words";
import { cn } from "@/lib/utils";
import { HandedOffDot } from "../handed-off";
import { sessionMenu, type Dialog } from "./kept-tabs";
import { channelWord, elapsedSince, nextRunMeta, scheduleWords, sessionPrompt, useNow, type Live } from "./live";
import { spendSoFar } from "./spend";

/**
 * The session's name, what it runs and what it has cost, with Copy as prompt and the "…" menu: the agent, the channel
 * that made it, for a job its schedule, the status, the spend so far, and its ID to copy.
 */
export function SessionHeader({ session, live, job, schedules, since, records, onDialog }: {
  session: SessionDetail;
  live: Live;
  job: boolean;
  schedules: readonly SessionSchedule[];
  /** Since when the live run has been working or queued. */
  since?: number;
  /** The session's recent run records, read again after every change; undefined while they're read. */
  records?: readonly SessionRun[];
  onDialog: (dialog: Dialog) => void;
}) {
  // Only a complete list can tell us which recent costs the total already includes.
  const { spendSoFar: indexTotal, indexedRuns } = useSessionTotals(session.id, session.createdAt);
  const index = useSessionRuns(session.id, session.createdAt);
  const spend = indexTotal === undefined || index.loading ? undefined
    : index.error || index.truncated || indexedRuns === undefined || index.byId.size < indexedRuns ? indexTotal
    : !records ? undefined
    : spendSoFar(indexTotal, index.byId, [...records, session.lastRun]);
  const now = useNow(60_000, job);
  return (
    <DetailHeader
      breadcrumb={<PreviewBreadcrumb to="sessions" label="Sessions" />}
      title={session.key}
      actions={
        <>
          <SessionCopyPrompt session={session} live={live} since={since} />
          <RowMenu size="icon" label={`More actions for ${session.key}`} items={sessionMenu(onDialog)} />
        </>
      }
      meta={[
        session.agent && <InlineLink key="agent" to={agentPath(session.agent)}>{session.agent}</InlineLink>,
        session.channel?.kind && channelWord(session.channel.kind),
        job && "Scheduled",
        job && scheduleWords(schedules),
        job && nextRunMeta(schedules, now),
        <StatusWord key="status" live={live} />,
        // With nothing live, a handoff is the last thing that happened: the list marks it, and so does the header.
        live.kind === "idle" && session.handedOff === true && session.lastRun?.status === "completed" && (
          <HandedOffDot key="handed-off">Latest run handed off</HandedOffDot>
        ),
        spend !== undefined && (
          // It's summed after the page shows, so it fades in rather than pops.
          <span key="spend" className="tabular-nums motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-200">
            {formatSpend(spend)} so far
          </span>
        ),
        <CopyId key="id" id={session.id} />,
      ]}
    />
  );
}

function StatusWord({ live }: { live: Live }) {
  switch (live.kind) {
    case "running": return <StatusDot tone="live">Running</StatusDot>;
    // Ink: it needs you.
    case "waiting": return <StatusDot tone="ink">Waiting for an answer</StatusDot>;
    case "queued": return <>Queued</>;
    case "idle": return <>Idle</>;
  }
}

/**
 * Copies the session's ID; the icon turns into a check and the words say "Copied" for a moment. Both labels share one
 * grid cell, so the width never changes; the new one fades in (a short animation, so nothing stays on its own layer).
 */
function CopyId({ id }: { id: string }) {
  const { copied, copy } = useCopyFeedback();
  const [used, setUsed] = useState(false);
  const cell = "col-start-1 row-start-1";
  const enter = used && "motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-150";
  return (
    <button
      type="button"
      onClick={() => {
        setUsed(true);
        void copy(id).catch(() => {});
      }}
      className="text-muted-foreground hover:text-foreground focus-visible:ring-ring inline-flex cursor-pointer items-center gap-1 outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
    >
      <span aria-hidden="true" className="inline-flex [&_svg]:size-3.5">
        {copied
          ? <Check key="check" className={cn(enter, "motion-safe:zoom-in-75")} />
          : <Copy key="copy" className={cn(enter)} />}
      </span>
      <span className="inline-grid">
        <span key={`id-${copied}`} aria-hidden={copied} className={cn(cell, inlineLinkStyle, "text-current", copied ? "invisible" : enter)}>Copy ID</span>
        <span key={`copied-${copied}`} aria-hidden={!copied} className={cn(cell, copied ? enter : "invisible")}>Copied</span>
      </span>
      <span className="sr-only" aria-live="polite">{copied ? "Copied the session ID" : ""}</span>
    </button>
  );
}

/** The prompt follows what's live; a working run's time is read when the button renders, about every 15 seconds. */
function SessionCopyPrompt({ session, live, since }: { session: SessionDetail; live: Live; since?: number }) {
  const now = useNow(15_000, since !== undefined);
  return <CopyAsPrompt prompt={sessionPrompt({ agent: session.agent, name: session.key, id: session.id, live, elapsed: elapsedSince(since, now) })} />;
}
