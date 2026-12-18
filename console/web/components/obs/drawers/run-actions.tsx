import { lazy, Suspense, useContext, useState } from "react";
import { Check, GitFork, Loader2, RotateCcw } from "lucide-react";
import { InlineLink } from "@/components/obs/inline-link";
import { RowMenu } from "@/components/row-menu";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { rememberRun } from "@/lib/client/runs";
import { sendMessage } from "@/lib/client/sessions";
import type { AttachedFile, SessionDetail } from "@/lib/client/types";
import { openDrawer } from "@/lib/drawers";
import { rememberSentRun, SentRunScope } from "@/pages/sessions/session/sent-runs";

const ReplaySheet = lazy(() => import("./replay-sheet").then(module => ({ default: module.ReplaySheet })));

/**
 * Send a finished run's prompt, and the files it came with, to its session again, as a new message. The new run starts
 * (or queues behind the one working) without leaving the page; the note under the buttons says which, and opens it. A
 * session waiting on an answer would have its question cancelled by a new message, so it says that instead.
 */
export function RunAgain({ session, sessionKey, prompt, files, waiting }: {
  session: string;
  sessionKey: string;
  prompt: string;
  files: AttachedFile[];
  waiting: boolean;
}) {
  const scope = useContext(SentRunScope);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const [sent, setSent] = useState<{ id: string; queued: boolean }>();

  async function send() {
    if (sending || sent || waiting) return;
    setSending(true);
    setError(undefined);
    try {
      const run = await sendMessage(session, prompt, files.length ? files : undefined);
      rememberSentRun(scope, session, run.id);
      rememberRun(run.id, session);
      setSent({ id: run.id, queued: run.status === "queued" });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSending(false);
    }
  }

  const about = waiting ? "run-again-waiting" : undefined;
  return (
    <>
      <Tooltip>
        <TooltipTrigger render={<span className="inline-flex" />}>
          <Button variant="outline" disabled={sending || !!sent || waiting} aria-describedby={about} onClick={() => void send()}>
            {sending ? <Loader2 className="animate-spin" data-icon="inline-start" /> : sent ? <Check data-icon="inline-start" /> : <RotateCcw data-icon="inline-start" />}
            {sent ? "Sent again" : "Run again"}
          </Button>
        </TooltipTrigger>
        <TooltipContent>Sends this prompt{files.length ? " and its files" : ""} to {sessionKey} again. The agent runs for real, tools included, and it's billed.</TooltipContent>
      </Tooltip>
      {(waiting || sent || error) && (
        <p id={about} role={error ? "alert" : "status"} className={`order-last basis-full text-[13px]/5 ${error ? "text-destructive" : "text-muted-foreground"}`}>
          {error ? `It wasn't sent: ${error}`
            : sent ? (
              <>
                Sent to {sessionKey}. {sent.queued ? "It starts when the current run ends." : "It's running now."}{" "}
                <InlineLink onClick={() => openDrawer("run", sent.id)}>See the new run</InlineLink>
              </>
            )
            : `${sessionKey} is waiting for a reply. Sending a message closes that question without a reply, so reply to it first.`}
        </p>
      )}
    </>
  );
}

/** The run's "…" menu. It holds what's rarely needed; today, Replay. */
export function RunMenu({ session, runId }: { session: SessionDetail; runId: string }) {
  const [replaying, setReplaying] = useState(false);
  return (
    <>
      <RowMenu size="icon" label="More actions for this run" items={[{
        label: "Replay from a turn",
        description: "Start over at a turn, with the results it recorded, and compare.",
        icon: <GitFork />,
        onSelect: () => setReplaying(true),
      }]} />
      {replaying && (
        <Suspense fallback={null}>
          <ReplaySheet session={session} runId={runId} close={() => setReplaying(false)} />
        </Suspense>
      )}
    </>
  );
}
