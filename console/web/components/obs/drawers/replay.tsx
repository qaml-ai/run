import { useState, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { ErrorAlert } from "@/components/common";
import { ObsDrawer } from "@/components/obs/drawer";
import { InlineLink } from "@/components/obs/inline-link";
import { StatusDot } from "@/components/obs/status-dot";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { rememberRun } from "@/lib/client/runs";
import { cancelReplay, useReplay } from "@/lib/client/replay";
import type { Replay, ReplayTrial } from "@/lib/client/types";
import { openDrawer } from "@/lib/drawers";
import { formatRunCost } from "@/lib/time-words";
import { ActionsSkeleton, Code, DrawerMessage, DrawerSkeleton, Dots, MetaSkeleton, RetryButton } from "./shared";
import { callNames, isActiveReplay, replayStatusWords, trialsCost, trialWords } from "./replay-words";

const POLL_MS = 2_000;

/**
 * A replay and what it found: the run's own reply and calls first, then one block per trial. It polls while the replay
 * works, and is reached by its ID, so a link to it reopens the comparison.
 */
export function ReplayDrawer({ value: id }: { value: string }) {
  const [active, setActive] = useState(false);
  const read = useReplay(id, { pollMs: active ? POLL_MS : undefined });
  const replay = read.data;
  if (replay && isActiveReplay(replay) !== active) setActive(isActiveReplay(replay));
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string>();

  if (read.error?.status === 404 || read.error?.status === 400) {
    return (
      <ObsDrawer title="Replay not found">
        <DrawerMessage>No replay has the ID <Code>{id}</Code>. Check the link.</DrawerMessage>
      </ObsDrawer>
    );
  }
  if (read.error && !replay) {
    return (
      <ObsDrawer title="Couldn't load this replay">
        <DrawerMessage action={<RetryButton onClick={() => void read.reload()} />}>
          Something went wrong on our side. Try again in a moment.
        </DrawerMessage>
      </ObsDrawer>
    );
  }
  if (!replay) {
    return (
      <ObsDrawer title="Replay" status={<Skeleton aria-hidden="true" className="h-3 w-24 rounded-none" />} meta={<MetaSkeleton />} actions={<ActionsSkeleton />}>
        <DrawerSkeleton rows={3} heading />
      </ObsDrawer>
    );
  }

  async function cancel() {
    setCancelling(true);
    setCancelError(undefined);
    try {
      await cancelReplay(id);
      await read.reload();
    } catch (caught) {
      setCancelError((caught as Error).message);
    } finally {
      setCancelling(false);
    }
  }

  const live = isActiveReplay(replay);
  const stopping = cancelling || !!replay.cancelling;
  const pending = !live && replay.trials.some(trial => trial.costPending);
  const total = trialsCost(replay.trials);
  const count = replay.trials.length;
  return (
    <ObsDrawer
      title={`Replay from turn ${replay.turn}`}
      status={<ReplayStatus status={replay.status} />}
      meta={(
        <Dots>{[
          <InlineLink key="run" onClick={() => {
            rememberRun(replay.runId, replay.sessionId);
            openDrawer("run", replay.runId);
          }}>The original run</InlineLink>,
          count > 0 && `${count} ${count === 1 ? "trial" : "trials"}`,
          count > 0 && (pending ? "Cost pending" : formatRunCost(total)),
        ]}</Dots>
      )}
      actions={(live || pending) && (
        <>
          {live && (
            <Button variant="outline" disabled={stopping} onClick={() => void cancel()}>
              {stopping && <Loader2 className="animate-spin" data-icon="inline-start" />}
              {stopping ? "Stopping…" : "Stop replay"}
            </Button>
          )}
          {pending && <Button variant="outline" onClick={() => void read.reload()}>Refresh costs</Button>}
        </>
      )}
    >
      <ErrorAlert error={cancelError ?? replay.error} className="mb-6" />
      <div className="grid gap-6">
        <Section label="Original">
          <p className="text-muted-foreground font-mono text-xs/5 break-words">{callNames(replay.original.calls) || <span className="font-sans">No calls</span>}</p>
          <p className="mt-2 text-sm/5 break-words whitespace-pre-wrap">{replay.original.text || <span className="text-muted-foreground">No reply</span>}</p>
        </Section>
        {replay.trials.map(trial => <Trial key={trial.trial} trial={trial} turn={replay.turn} />)}
        {count === 0 && live && <p className="text-muted-foreground text-[13px]/5">The first trial starts in a moment.</p>}
      </div>
    </ObsDrawer>
  );
}

function ReplayStatus({ status }: { status: Replay["status"] }) {
  const word = replayStatusWords[status] ?? status.replaceAll("_", " ");
  if (status === "running") return <StatusDot tone="live">{word}</StatusDot>;
  if (status === "queued") return <StatusDot tone="hollow">{word}</StatusDot>;
  if (status === "failed") return <StatusDot tone="error">{word}</StatusDot>;
  if (status === "completed_with_errors" || status === "budget_exhausted") return <StatusDot tone="ink">{word}</StatusDot>;
  return <span className="text-muted-foreground text-[13px]/5">{word}</span>;
}

function Section({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <section className="bg-card border px-4 py-3.5">
      <h3 className="mb-2 text-sm/5 font-medium">{label}</h3>
      {children}
    </section>
  );
}

/** One trial: how it ended and what it cost, the calls it made, where it stopped matching, and what it said. */
function Trial({ trial, turn }: { trial: ReplayTrial; turn: number }) {
  const mismatch = trial.divergence;
  const word = trialWords[trial.status] ?? trial.status.replaceAll("_", " ");
  return (
    <Section label={<Dots>{[`Trial ${trial.trial}`, <TrialStatus key="s" status={trial.status}>{word}</TrialStatus>, trial.costPending ? "Cost pending" : formatRunCost(trial.costUsd)]}</Dots>}>
      <div className="grid gap-2 text-[13px]/5">
        {trial.calls && <p className="text-muted-foreground font-mono text-xs/5 break-words">{callNames(trial.calls) || <span className="font-sans">No calls</span>}</p>}
        {mismatch && (
          <p>
            Turn {mismatch.turn} had no recorded match. {mismatch.reason}
            <span className="text-muted-foreground block">
              Recorded: <span className="font-mono text-xs/5">{callNames(mismatch.expected) || "no calls"}</span>
              <br />
              This trial: <span className="font-mono text-xs/5">{callNames(mismatch.actual) || "no calls"}</span>
            </span>
          </p>
        )}
        {!mismatch && trial.failedTurn !== undefined && trial.failedTurn !== turn && (
          <p className="text-muted-foreground">It went wrong at turn {trial.failedTurn}.</p>
        )}
        {trial.error && <p className="text-destructive break-words">{trial.error}</p>}
        {trial.outputExcerpt && <p className="text-sm/5 break-words whitespace-pre-wrap">{trial.outputExcerpt}</p>}
      </div>
    </Section>
  );
}

function TrialStatus({ status, children }: { status: string; children: ReactNode }) {
  const tone = status === "fail" || status === "run_error" ? "error" : status === "grader_error" || status === "diverged" ? "ink"
    : status === "skipped" ? "hollow" : "muted";
  return <StatusDot tone={tone}>{children}</StatusDot>;
}
