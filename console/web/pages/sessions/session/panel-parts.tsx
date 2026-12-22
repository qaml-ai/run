import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Loader2 } from "lucide-react";
import { InlineLink } from "@/components/obs/inline-link";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { HOLD_ROW, secondsLeft, type Answering, type Choice } from "./answer";
import { agentObject, agentSubject, approvalSummary, approvalTool, useNow } from "./live";

/** What the live panel's requests share: an approval, a question, a form and a sign-in are drawn from these. */
export type Ref = RefObject<HTMLDivElement | null>;

export function Section({ title, children, className }: { title: string; children: ReactNode; className?: string }) {
  return (
    <div className={cn("mt-5", className)}>
      <h3 className="text-sm/5 font-semibold">{title}</h3>
      <div className="mt-2">{children}</div>
    </div>
  );
}

export const Mono = ({ children }: { children: ReactNode }) => <code className="font-mono text-[0.92em]">{children}</code>;

/** Long text shows four lines, then "Show all". */
export function Clamped({ children, className }: { children: ReactNode; className?: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [long, setLong] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element && !open) setLong(element.scrollHeight > element.clientHeight + 1);
  }, [children, open]);
  return (
    <>
      <p ref={ref} className={cn(className, !open && "line-clamp-4")}>{children}</p>
      {long && (
        <p className="mt-1.5 text-[13px]/5">
          <InlineLink onClick={() => setOpen(!open)}>{open ? "Show less" : "Show all"}</InlineLink>
        </p>
      )}
    </>
  );
}

export function Problem({ children }: { children?: ReactNode }) {
  return children ? <p role="alert" className="text-destructive mt-3 text-[13px]/5">{children}</p> : null;
}

/**
 * While an answer is held or on its way, the control you pressed keeps its full look, picked with an ink border as
 * the console marks a choice, and everything else in the panel dims. Nothing takes a click; the text you wrote stays.
 */
export const off = "pointer-events-none opacity-50";
export function heldLook(answer: Answering, control: string) {
  if (answer.phase === "ready") return undefined;
  return answer.chosen?.pressed === control ? "pointer-events-none border-foreground" : off;
}

/** During a hold and after it, until the panel moves on, a line stands in for the panel's buttons. */
export const holdsRow = (answer: Answering) => answer.phase === "holding" || answer.phase === "sending"
  || (answer.phase === "sent" && answer.chosen?.outcome === "sent");

function decisionWords(choice: Choice, agent: string | null) {
  const tool = approvalTool(choice.input);
  const summary = approvalSummary(choice.input);
  const named = summary ? <bdi>{summary}</bdi> : tool ? <Mono>{tool}</Mono> : "the tool";
  const who = agentSubject(agent);
  switch (choice.kind) {
    case "approve": return { doing: <>Approving {named}</>, done: <>Approved. {who} is running {named}.</> };
    case "deny": return { doing: <>Denying {named}</>, done: <>Denied. {who} carries on without {named}.</> };
    case "answer": return { doing: <>Sending your answer</>, done: <>Sent. {who} has your answer and is working again.</> };
    case "form": return { doing: <>Sending your answers</>, done: <>Sent. {who} has your answers and is working again.</> };
    case "finished": return { doing: <>Telling {agentObject(agent)} you've finished</>, done: <>{who} knows you've finished and is working again.</> };
    case "decline": return { doing: <>Declining</>, done: <>Declined. {who} carries on without it.</> };
  }
}

function HoldCountdown({ endsAt }: { endsAt: number }) {
  const now = useNow(200);
  return <>{secondsLeft(endsAt, now)}</>;
}

/**
 * Where you clicked, the hold counts down: "Approving create_refund in 4 sec" and Undo, which has the focus. Once it's
 * on its way the line says so, then what happened, until the panel moves on. The toast says the same in a second place.
 */
export function HoldRow({ answer, agent, actionsRef, className }: { answer: Answering; agent: string | null; actionsRef?: Ref; className?: string }) {
  const undo = useRef<HTMLButtonElement>(null);
  const lineId = useId();
  const holding = answer.phase === "holding";
  useEffect(() => {
    if (holding) undo.current?.focus({ preventScroll: true });
  }, [holding]);
  if (!answer.chosen) return null;
  const { doing, done } = decisionWords(answer.chosen, agent);
  return (
    <div ref={actionsRef} {...{ [HOLD_ROW]: "" }} className={cn("flex min-h-8 flex-wrap items-center gap-x-4 gap-y-2", className)}>
      {holding && answer.endsAt !== undefined ? (
        <>
          <p id={lineId} className="text-sm/5 tabular-nums">{doing} in <HoldCountdown endsAt={answer.endsAt} /> sec</p>
          <Button ref={undo} variant="outline" aria-describedby={lineId} onClick={answer.undo}>Undo</Button>
        </>
      ) : answer.phase === "sending" ? (
        <p className="text-muted-foreground inline-flex items-center gap-2 text-sm/5">
          <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
          <span>{doing}…</span>
        </p>
      ) : (
        <p className="text-muted-foreground text-sm/5">{done}</p>
      )}
    </div>
  );
}

/** What went wrong with an answer, and for a send that didn't arrive, Try again (it sends at once). */
export function AnswerProblem({ answer }: { answer: Answering }) {
  const { problem } = answer;
  if (!problem) return null;
  return (
    <Problem>
      {problem.text}
      {problem.retry && <>{" "}<InlineLink onClick={answer.retry}>Try again</InlineLink></>}
    </Problem>
  );
}
