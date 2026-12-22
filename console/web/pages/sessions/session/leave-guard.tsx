import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { navigate, useNavigationGuard } from "@/lib/router";
import { sessionHref } from "../links";
import type { Answering, Choice } from "./answer";
import { approvalSummary, approvalTool } from "./live";

const BASE = "/console/";
/** The console path the address shows, as the router compares it ("sessions/agt_1"). */
const here = () => (location.pathname.startsWith(BASE) ? location.pathname.slice(BASE.length) : "").replace(/\/+$/, "");
const placeOf = (state: unknown) => {
  const index = state && typeof state === "object" ? (state as { consoleIndex?: unknown }).consoleIndex : undefined;
  return typeof index === "number" ? index : undefined;
};

function holdWords(choice: Choice) {
  const tool = approvalTool(choice.input);
  const summary = approvalSummary(choice.input);
  const named = summary ? <bdi>{summary}</bdi> : tool ? <code className="font-mono text-[0.92em]">{tool}</code> : "the tool";
  const what = choice.kind === "approve" ? <>Approving {named} is</> : choice.kind === "deny" ? <>Denying {named} is</>
    : choice.kind === "form" ? <>Your answers are</> : <>Your answer is</>;
  return <>{what} still in its 5-second hold. Leaving sends it now.</>;
}

/**
 * Leaving the page while an answer is held asks first: "Send and leave" sends it now and waits for it to arrive, then
 * goes where you were going; if it doesn't arrive you stay, and the panel says so. "Stay" keeps the hold as it is.
 * Moving between this session's own tabs or opening a drawer keeps the page, so it doesn't ask. Closing the tab sends
 * the answer with keepalive (`useHeldDecision`).
 *
 * The console's guard (`useNavigationGuard`) catches every in-app move and Back or Forward. Its own prompt speaks of
 * unsaved edits, so this guard holds the move without that prompt (`holds`) and asks with its own words. `allows`
 * sees where each blocked move was going, which is how the move is made again after the answer arrives.
 */
export function LeaveDuringHold({ ids, answer }: { ids: readonly string[]; answer: Answering }) {
  const holding = answer.phase === "holding" ? answer.chosen : undefined;
  const [asking, setAsking] = useState<{ choice: Choice; go: () => void }>();
  const [sending, setSending] = useState(false);
  const leaving = useRef(false);
  const attempt = useRef<() => void>(undefined);
  // This entry's place in the history, as the router numbers it, so Back or Forward can be made again.
  const place = useRef<number>(undefined);
  useLayoutEffect(() => { place.current = placeOf(history.state); });

  // A new hold asks again, whatever happened to the last one.
  useEffect(() => {
    if (holding) leaving.current = false;
  }, [holding?.key]);
  // The hold ran out while the question was open and the send didn't arrive: you're staying, and the panel says so.
  useEffect(() => {
    if (answer.problem && !sending) setAsking(undefined);
  }, [answer.problem]);

  // The router hands the guard a destination without its query or hash: a link clicked during the hold keeps them.
  const clicked = useRef<{ path: string; full: string }>(undefined);
  useEffect(() => {
    if (!holding) return;
    const remember = (event: MouseEvent) => {
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
      const url = link && new URL(link.href, location.href);
      if (!url || url.origin !== location.origin || !url.pathname.startsWith(BASE)) return;
      const path = url.pathname.slice(BASE.length).replace(/\/+$/, "");
      clicked.current = { path, full: path + url.search + url.hash };
    };
    document.addEventListener("click", remember, true);
    return () => document.removeEventListener("click", remember, true);
  }, [!!holding]);

  const own = (to: string) => ids.some(id => to === sessionHref(id) || to.startsWith(`${sessionHref(id)}/`));
  useNavigationGuard(!!holding, {
    title: "Send your decision now?",
    description: "Leaving sends it now.",
    allows: to => {
      if (leaving.current || own(to)) return true;
      if (here() !== to) {
        // An in-app move: the address hasn't changed yet.
        const full = clicked.current?.path === to ? clicked.current.full : to;
        clicked.current = undefined;
        attempt.current = () => navigate(full);
      } else {
        // Back or Forward: the address already moved, and the router is putting it back.
        const from = place.current;
        const target = placeOf(history.state);
        const steps = from !== undefined && target !== undefined ? target - from : 0;
        attempt.current = steps ? () => history.go(steps) : () => history.back();
      }
      return false;
    },
    holds: () => {
      const go = attempt.current;
      attempt.current = undefined;
      if (go && holding) setAsking({ choice: holding, go });
      return true;
    },
  });

  async function sendAndLeave() {
    if (!asking) return;
    setSending(true);
    const arrived = await answer.settle();
    setSending(false);
    const { go } = asking;
    setAsking(undefined);
    // It didn't arrive: you stay, and the panel says what happened, with Try again.
    if (!arrived) return;
    // Back and Forward arrive later, as a popstate: the guard lets every move through until the next hold.
    leaving.current = true;
    go();
  }

  // While it closes, the dialog keeps its words instead of emptying mid-fade.
  const shown = useRef<Choice>(undefined);
  if (asking) shown.current = asking.choice;
  return (
    <AlertDialog open={!!asking} onOpenChange={open => { if (!open && !sending) setAsking(undefined); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Send your decision now?</AlertDialogTitle>
          <AlertDialogDescription>{shown.current && holdWords(shown.current)}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={sending}>Stay</AlertDialogCancel>
          <Button disabled={sending} onClick={() => void sendAndLeave()}>
            {sending && <Loader2 className="animate-spin" data-icon="inline-start" />}
            Send and leave
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
