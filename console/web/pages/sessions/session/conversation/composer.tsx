import { ArrowRight, Loader2 } from "lucide-react";
import { useContext, useId, useRef, useState } from "react";
import { creditRecovery, CreditRecoveryAlert } from "@/components/credit-recovery-alert";
import { Button } from "@/components/ui/button";
import type { BillingContextValue } from "@/lib/billing-context";
import { ApiError } from "@/lib/client/request";
import { getSession, sendMessage, setSessionModel } from "@/lib/client/sessions";
import type { SessionDetail, SessionRun } from "@/lib/client/types";
import { followsDefault } from "@/lib/default-model";
import { cn } from "@/lib/utils";
import { isCreditErrorCode, sanitizeErrorSummary } from "@/pages/agent/errors";
import { rememberSentRun, SentRunScope } from "../sent-runs";

/** A message the composer sent: its run, its words, and when the run started. */
export type SentMessage = { runId: string; text: string; at: number };

/**
 * Talk to the agent from the console. Enter sends, Shift+Enter makes a new line. The message shows at once above the
 * box, and its run live at the top of the page; this box only says when sending failed. This browser remembers the
 * run, so the message reads as yours.
 */
export function Composer({ session, billingContext, failed, failedPrompt, intro, onSent, onModelSwitched }: {
  session: SessionDetail;
  billingContext: BillingContextValue;
  failed?: SessionRun;
  failedPrompt?: string;
  onModelSwitched?: () => void;
  intro: string;
  onSent: (sent: SentMessage) => void;
}) {
  const { billing, canAddCredit, reloadBilling } = billingContext;
  const { id: sessionId, model, keyScope } = session;
  const scope = useContext(SentRunScope);
  const id = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const [rejected, setRejected] = useState<{ error: ApiError; text: string }>();
  const [switchError, setSwitchError] = useState<string>();
  const [retriedId, setRetriedId] = useState<string>();

  // One failure at a time. A rejected send is newer than the last run in the transcript.
  const failedRun = !error && !rejected && failed?.id !== retriedId ? failed : undefined;
  const failure = rejected?.error ?? failedRun?.error;
  const retryPrompt = rejected?.text ?? failedPrompt;
  const concreteModel = followsDefault(model) ? billing?.defaultModel : model;
  const recovery = creditRecovery(concreteModel, billing, failure?.starterCreditModel, keyScope);

  async function switchModel(starterModel: string) {
    try {
      await setSessionModel(sessionId, starterModel, model);
    } catch (caught) {
      if (!(caught instanceof ApiError && caught.status === 409)) throw caught;
      // Another tab may have made the same change. Never overwrite a different choice.
      const current = await getSession(sessionId);
      if (current.model !== starterModel) {
        onModelSwitched?.();
        throw new Error("The session changed. Check its model and try again.");
      }
    }
    onModelSwitched?.();
  }

  async function send(retry = false) {
    const text = retry ? retryPrompt : draft.trim();
    if (sending) return;
    if (!text?.trim()) {
      field.current?.focus();
      return;
    }
    setSending(true);
    setError(undefined);
    setSwitchError(undefined);
    let switched = false;
    try {
      if (retry && recovery.starterModel) {
        await switchModel(recovery.starterModel);
        switched = true;
      }
      const run = await sendMessage(sessionId, text);
      rememberSentRun(scope, sessionId, run.id);
      if (draft.trim() === text.trim()) setDraft("");
      setRejected(undefined);
      setRetriedId(failed?.id);
      onSent({ runId: run.id, text, at: run.startedAt });
    } catch (caught) {
      if (retry && !switched) {
        const message = caught instanceof Error ? sanitizeErrorSummary(caught.message) : undefined;
        setSwitchError(message ?? "Couldn't switch models. Try again.");
        return;
      }
      if (caught instanceof ApiError && (caught.status === 402 || isCreditErrorCode(caught.code))) {
        setRejected({ error: caught, text });
      } else {
        setRejected(undefined);
        setError(`Your message wasn't sent: ${caught instanceof Error ? caught.message : String(caught)}`);
      }
      if (retry && !draft) setDraft(text);
    } finally {
      if (switched) reloadBilling?.();
      setSending(false);
    }
  }

  return (
    <form
      aria-busy={sending || undefined}
      className="mt-7 text-[13px]/5"
      onSubmit={event => {
        event.preventDefault();
        void send();
      }}
    >
      {failure && (
        <CreditRecoveryAlert
          {...recovery}
          noun="session"
          canAddCredit={canAddCredit}
          switching={sending}
          switchError={switchError}
          fallbackMessage={failure.message}
          onSwitchAndRetry={retryPrompt?.trim() ? () => void send(true) : undefined}
          className="mb-3"
        />
      )}
      <label htmlFor={id}>{intro}</label>
      <div className="focus-within:border-ring focus-within:ring-ring hover:border-strong mt-1.5 flex items-end gap-3 border p-2.5 transition-[border-color,box-shadow] focus-within:ring-1">
        <textarea
          ref={field}
          id={id}
          rows={2}
          readOnly={sending}
          value={draft}
          placeholder="Ask why it did something, or tell it what to try next"
          className={cn(
            "placeholder:text-placeholder field-sizing-content max-h-60 min-h-10 flex-1 resize-none bg-transparent pl-0.5 text-base/5 outline-none md:text-sm/5",
            sending && "text-muted-foreground",
          )}
          onChange={event => {
            setDraft(event.target.value);
            setRejected(undefined);
            setSwitchError(undefined);
            setError(undefined);
          }}
          onKeyDown={event => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void send();
            }
          }}
        />
        <Button type="submit" size="icon" aria-label="Send to the agent" className={cn(sending && "cursor-progress")}>
          {sending ? <Loader2 className="animate-spin" /> : <ArrowRight />}
        </Button>
      </div>
      {error && <p role="alert" className="text-destructive mt-2">{error}</p>}
    </form>
  );
}
