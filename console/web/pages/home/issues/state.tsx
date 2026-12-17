import { useEffect, useId, useRef, useState } from "react";
import { MoreHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { stageIssueState } from "@/lib/client/issues";
import type { IssueState } from "@/lib/client/types";
import { closeDrawer } from "@/lib/drawers";
import type { IssueStateRow, IssueView } from "@/lib/issue-model";
import { formatAgo } from "@/lib/time-words";
import { showToast } from "./toast";

type Settable = "open" | "resolved" | "ignored";
const HOUR = 3_600_000;

/** The tab an issue sits in: a regressed issue is open again. */
const tabOf = (state: IssueState) => (state === "resolved" ? "Resolved" : state === "ignored" ? "Ignored" : "Open");

/** Mock F's words. The person just acted on this issue, so the toast doesn't repeat its name. */
function doneWords(next: Settable, from: IssueState) {
  if (next === "resolved") return "Marked resolved. If this happens again, we’ll reopen it as Regressed and keep its history.";
  if (next === "ignored") return "Ignored. It won’t show in Open or count toward Issues.";
  return from === "ignored" ? "No longer ignored. It’s back in Open." : "Reopened. It’s back in Open.";
}

/** A failure arrives when the Undo window closes, when the person may be looking at something else, so it names the issue. */
function failedWords(next: Settable, from: IssueState, name: string) {
  const verb = next === "resolved" ? "mark “" + name + "” resolved" : next === "ignored" ? "ignore “" + name + "”"
    : from === "ignored" ? "stop ignoring “" + name + "”" : "reopen “" + name + "”";
  return `Couldn’t ${verb}. It’s still ${tabOf(from).toLowerCase()}.`;
}

/**
 * Every view of the issue changes at once; the API hears about it when the toast and its Undo go. Undo takes it back
 * exactly as it was, Regressed included, without a write. A write that fails puts the issue back and says so.
 */
function apply(row: IssueStateRow, next: Settable, name: string) {
  const change = stageIssueState(row, next);
  showToast({
    text: doneWords(next, row.state),
    action: { label: "Undo", run: () => { if (change.undo()) showToast({ text: `Undone. It’s back in ${tabOf(row.state)}.` }); } },
    onLeave: change.commit,
  });
  change.settled.catch(() => {
    showToast({ text: failedWords(next, row.state, name), action: { label: "Try again", run: () => apply(row, next, name) } });
  });
}

/**
 * Mark as resolved and Ignore (under ⋯) for an open issue, Reopen or Stop ignoring for the others. An issue seen in the
 * last hour will likely come back, so resolving it asks first, and only the question's own button goes ahead. The queue
 * issue says why it has neither; nothing shows when issue states couldn't load.
 */
export function IssueStateActions({ issue }: { issue: IssueView }) {
  const [confirming, setConfirming] = useState(false);
  const confirmId = useId();
  const questionId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);
  useEffect(() => {
    if (confirming) confirmButton.current?.focus({ preventScroll: true });
    else if (asked.current) trigger.current?.focus({ preventScroll: true });
    asked.current ||= confirming;
  }, [confirming]);
  const row = issue.change;
  if (!row) {
    if (issue.source !== "queue") return null;
    return (
      <p className="text-muted-foreground basis-full pt-1 text-[13px]/5">
        Waiting for a free slot can’t be resolved or ignored. It clears once runs stop waiting.
      </p>
    );
  }
  const go = (next: Settable) => {
    closeDrawer();
    apply(row, next, issue.titleText);
  };

  if (issue.bucket !== "open") {
    return (
      <Button variant="outline" onClick={() => go("open")}>
        {issue.bucket === "ignored" ? "Stop ignoring" : "Reopen"}
      </Button>
    );
  }

  const recent = Date.now() - issue.lastSeen < HOUR;
  const regressed = issue.status === "Regressed";
  return (
    <>
      {/* While the question is up, this button folds it: a second click never skips the warning. */}
      <Button ref={trigger} variant="outline" aria-expanded={recent ? confirming : undefined} aria-controls={recent ? confirmId : undefined}
        className={confirming ? "border-strong" : undefined}
        onClick={() => (recent ? setConfirming(!confirming) : go("resolved"))}>
        Mark as resolved
      </Button>
      <DropdownMenu>
        <Tooltip>
          <TooltipTrigger delay={300} render={<DropdownMenuTrigger render={<Button variant="outline" size="icon" aria-label="More actions" className="data-popup-open:border-strong" />} />}>
            <MoreHorizontal />
          </TooltipTrigger>
          <TooltipContent side="top">More actions</TooltipContent>
        </Tooltip>
        <DropdownMenuContent align="start" className="w-64">
          <DropdownMenuItem className="items-start py-2" onClick={() => go("ignored")}>
            <span className="flex min-w-0 flex-col">
              <span>Ignore</span>
              <span className="text-muted-foreground mt-0.5 text-xs/4 whitespace-normal">
                Moves it to Ignored. It stays there even if it happens again.
              </span>
            </span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {recent && (
        <Collapsible open={confirming} className="basis-full">
          <CollapsibleContent id={confirmId}>
            {/* Escape folds the question and stays in the drawer; a second Escape closes the drawer. */}
            <div role="group" aria-labelledby={questionId} className="bg-card mt-2 border px-4 py-3"
              onKeyDownCapture={event => {
                if (event.key !== "Escape") return;
                event.preventDefault();
                event.stopPropagation();
                event.nativeEvent.stopImmediatePropagation();
                setConfirming(false);
              }}>
              <p id={questionId} className="text-foreground text-sm/5">
                {regressed
                  ? `This happened ${formatAgo(issue.lastSeen)} and already came back once after it was resolved, so it will likely reopen. Mark it as resolved anyway?`
                  : `This happened ${formatAgo(issue.lastSeen)}, so it will likely reopen. Mark it as resolved anyway?`}
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <Button ref={confirmButton} size="sm" aria-describedby={questionId} onClick={() => go("resolved")}>Mark as resolved</Button>
                <Button size="sm" variant="outline" onClick={() => setConfirming(false)}>Cancel</Button>
              </div>
            </div>
          </CollapsibleContent>
        </Collapsible>
      )}
    </>
  );
}
