import { useCallback, useEffect, useRef, useState } from "react";
import { answerInput, useHeldDecision } from "@/lib/client/sessions";
import type { FormAnswer, PendingInput } from "@/lib/client/types";
import { agentObject, agentSubject, approvalSummary, approvalTool, useNow } from "./live";
import type { Toaster } from "./toast";

export type Choice = {
  /** `form`: an MCP form's `fields`. `finished`: you did what a sign-in's page asked. `decline`: no to either. */
  kind: "approve" | "deny" | "answer" | "form" | "finished" | "decline"; input: PendingInput; text?: string; fields?: FormAnswer;
  /** The control that was pressed ("approve", "deny", "send", "option:<answer>"): it keeps its look while held. */
  pressed: string;
};
/** How a send ended: it arrived, someone else answered first, or the input expired before it arrived. */
type Outcome = "sent" | "gone" | "expired";
type Pending = Choice & { key: string; outcome?: Outcome };

/** Where an answer is: still in the panel, held for Undo, on its way, or settled (the panel waits for the next read). */
export type AnswerPhase = "ready" | "holding" | "sending" | "sent";
/** What went wrong, in the panel; a send that didn't arrive can be tried again with the same choice. */
export type AnswerProblem = { inputId: string; text: string; expired?: true; retry?: Choice };

function words(choice: Choice, agent: string | null) {
  // What was approved, in the request's own words when it has them.
  const tool = approvalSummary(choice.input) ?? approvalTool(choice.input) ?? "the tool";
  const to = agentObject(agent);
  const who = agentSubject(agent);
  switch (choice.kind) {
    case "approve": return {
      hold: (n: number) => `Approving ${tool}. It reaches ${to} in ${n} sec.`,
      sending: `Approving ${tool}…`,
      sent: `Approved. ${who} is running ${tool}.`,
      failed: `Your approval didn't reach ${to}. Nothing ran.`,
    };
    case "deny": return {
      hold: (n: number) => `Denying ${tool}. It reaches ${to} in ${n} sec.`,
      sending: `Denying ${tool}…`,
      sent: `Denied. ${who} carries on without ${tool}.`,
      failed: `Your denial didn't reach ${to}.`,
    };
    case "answer": return {
      hold: (n: number) => `Sending your answer. It reaches ${to} in ${n} sec.`,
      sending: "Sending your answer…",
      sent: `Sent. ${who} has your answer and is working again.`,
      failed: `Your answer didn't reach ${to}.`,
    };
    case "form": return {
      hold: (n: number) => `Sending your answers. They reach ${to} in ${n} sec.`,
      sending: "Sending your answers…",
      sent: `Sent. ${who} has your answers and is working again.`,
      failed: `Your answers didn't reach ${to}.`,
    };
    case "finished": return {
      hold: (n: number) => `Telling ${to} you've finished. It carries on in ${n} sec.`,
      sending: `Telling ${to} you've finished…`,
      sent: `${who} knows you've finished and is working again.`,
      failed: `${who} wasn't told that you've finished.`,
    };
    case "decline": return {
      hold: (n: number) => `Declining. It reaches ${to} in ${n} sec.`,
      sending: "Declining…",
      sent: `Declined. ${who} carries on without it.`,
      failed: `Your answer didn't reach ${to}.`,
    };
  }
}

/** Seconds left in a hold, counting down from 5 and never below 1. */
export function secondsLeft(endsAt: number, now: number) {
  return Math.min(5, Math.max(1, Math.ceil((endsAt - now) / 1000)));
}

/** The hold's words, counting down each second. */
function Countdown({ endsAt, text }: { endsAt: number; text: (n: number) => string }) {
  const now = useNow(200);
  return <>{text(secondsLeft(endsAt, now))}</>;
}

/** Where Esc belongs to the typing: a text box, a text input, or editable text. */
function isTextField(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target instanceof HTMLTextAreaElement || target.isContentEditable) return true;
  return target instanceof HTMLInputElement
    && !["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"].includes(target.type);
}

/** The panel marks the line that stands in for its buttons during a hold, so Undo there gives focus back to them. */
export const HOLD_ROW = "data-hold-row";
/** Each answer control names itself, so focus can find it again after Undo brings it back. */
export const CONTROL = "data-answer-control";

/**
 * Answering a paused run, with a real Undo: nothing is sent for 5 seconds (`useHeldDecision`), the panel and the toast
 * count down, and Undo or Esc takes it back. The answer goes with the paused run's actor, so the agent reads it as that
 * person's. A send that doesn't arrive says so in the panel, with Try again (no second hold).
 */
export function useAnswer({ sessionId, agent, toast, current, onSettled, onGone }: {
  sessionId: string;
  agent: string | null;
  toast: Toaster;
  /** The input the panel shows now (also while it folds away). */
  current?: string;
  /** Read the session again. */
  onSettled: () => Promise<unknown>;
  /** Someone else answered this input first: stop offering it. */
  onGone: (inputId: string) => void;
}) {
  const { held, hold, sendNow, settle, undo, result } = useHeldDecision();
  const [pending, setPending] = useState<Pending>();
  const [problem, setProblem] = useState<AnswerProblem>();
  const [refocus, setRefocus] = useState<{ back: HTMLElement | null; pressed: string }>();
  const count = useRef(0);
  const trigger = useRef<HTMLElement | null>(null);
  const toastId = useRef<number>(undefined);
  const latest = useRef(pending);
  latest.current = pending;

  // Undo (in the panel, in the toast, or Esc) and a send that didn't arrive put you back on what you pressed, with the
  // text as you left it. Someone who has moved on to something else keeps their place.
  const focusBack = useCallback((choice?: Choice) => {
    const active = document.activeElement;
    const ours = !active || active === document.body || !!active.closest(`[role="status"], [${HOLD_ROW}]`);
    if (ours && choice) setRefocus({ back: trigger.current, pressed: choice.pressed });
  }, []);

  const cancel = useCallback(() => {
    const choice = latest.current;
    if (!undo()) return;
    setPending(undefined);
    toast.show({ text: "Undone. Nothing was sent, and it's still waiting for an answer." });
    focusBack(choice);
  }, [undo, toast, focusBack]);

  // The pressed control is back once the panel shows its buttons again.
  useEffect(() => {
    if (!refocus) return;
    const { back, pressed } = refocus;
    const target = back?.isConnected ? back : document.querySelector<HTMLElement>(`[${CONTROL}="${CSS.escape(pressed)}"]`);
    target?.focus({ preventScroll: true });
  }, [refocus]);

  const send = useCallback((choice: Choice) => {
    const { input, kind } = choice;
    const text = choice.text?.trim();
    const answer = kind === "answer" ? text : kind === "form" ? choice.fields ?? {} : undefined;
    const body = {
      approved: kind !== "deny" && kind !== "decline", ...(answer !== undefined && { answer }),
      ...(kind === "deny" && text && { message: text }), actor: input.actor,
    };
    return async (keepalive: boolean) => { await answerInput(sessionId, input.id, body, { keepalive }); };
  }, [sessionId]);

  const decide = useCallback((choice: Choice) => {
    const key = `${choice.input.id}:${++count.current}`;
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setProblem(undefined);
    setPending({ ...choice, key });
    hold({ key, send: send(choice) });
    const said = words(choice, agent);
    const endsAt = Date.now() + 5_000;
    toastId.current = toast.show({
      text: <Countdown endsAt={endsAt} text={said.hold} />,
      label: said.hold(5),
      sticky: true,
      action: { label: "Undo", onClick: cancel },
    });
  }, [agent, hold, send, toast, cancel]);

  /** Try a send that didn't arrive again, at once: it was already held once. */
  const retry = useCallback(() => {
    const choice = problem?.retry;
    if (!choice || latest.current) return;
    const key = `${choice.input.id}:${++count.current}`;
    setProblem(undefined);
    setPending({ ...choice, key });
    void sendNow({ key, send: send(choice) });
  }, [problem, sendNow, send]);

  // A settled answer keeps only its own input's controls off: another input the panel shows next is ready to answer.
  const phase: AnswerPhase = !pending ? "ready"
    : pending.outcome ? pending.input.id === current ? "sent" : "ready"
    : held?.key === pending.key ? "holding" : "sending";

  // Once the hold is over, Undo can't take it back: the toast says it's on its way.
  useEffect(() => {
    if (phase !== "sending" || !pending) return;
    toastId.current = toast.show({ text: words(pending, agent).sending, sticky: true });
  }, [phase === "sending"]);

  useEffect(() => {
    if (!result || !pending || result.key !== pending.key) return;
    const { key } = pending;
    // The controls stay off until the session is read again, so the panel goes straight to what's next.
    const settled = () => void onSettled().finally(() => setPending(old => old?.key === key ? undefined : old));
    if (result.ok) {
      toast.show({ text: words(pending, agent).sent });
      setPending({ ...pending, outcome: "sent" });
      settled();
      return;
    }
    const { error } = result;
    if (error.code === "input_already_resolved" || error.status === 409) {
      toast.show({ text: "Someone already answered this." });
      // It's no longer this page's to answer: the panel stops offering it now, while the page reads what happened.
      onGone(pending.input.id);
      setPending({ ...pending, outcome: "gone" });
      settled();
    } else if (error.code === "input_expired" || error.status === 410) {
      toast.dismiss(toastId.current);
      setProblem({ inputId: pending.input.id, text: "This expired before your answer arrived.", expired: true });
      // An expired input can't take an answer: its controls stay off until the panel moves on.
      setPending(pending.input.id === current ? { ...pending, outcome: "expired" } : undefined);
    } else {
      toast.dismiss(toastId.current);
      // The server's own words are for the console log; the panel says what it means for you.
      console.error("The answer wasn't sent:", error);
      const { kind, input, text, fields, pressed } = pending;
      const retry: Choice = { kind, input, text, fields, pressed };
      setProblem({ inputId: pending.input.id, text: words(pending, agent).failed, retry });
      setPending(undefined);
      focusBack(pending);
    }
  }, [result]);

  // The panel moved on (answered, expired, or a newer read): what was sent or went wrong belongs to the old input.
  useEffect(() => {
    setPending(old => old?.outcome && old.input.id !== current ? undefined : old);
    setProblem(old => old && old.inputId !== current ? undefined : old);
  }, [current]);

  // Esc undoes while the answer is held, unless it's meant for a text field or for something on top (a dialog, a
  // menu). Nothing else undoes it, and nothing else hides the toast while the answer is still on its way.
  useEffect(() => {
    if (!held) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (isTextField(event.target) || isTextField(document.activeElement)) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]')) return;
      event.preventDefault();
      cancel();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [held, cancel]);

  return {
    decide, phase, chosen: pending, problem: problem?.inputId === current ? problem : undefined,
    /** When the hold ends, while it lasts. */
    endsAt: phase === "holding" ? held?.endsAt : undefined,
    undo: cancel, retry,
    /** Send what's held now, or wait for what's on its way: whether it arrived. */
    settle,
  };
}
export type Answering = ReturnType<typeof useAnswer>;
