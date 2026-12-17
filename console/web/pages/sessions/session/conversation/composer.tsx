import { ArrowRight, Loader2 } from "lucide-react";
import { useContext, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { sendMessage } from "@/lib/client/sessions";
import { cn } from "@/lib/utils";
import { rememberSentRun, SentRunScope } from "../sent-runs";

/** A message the composer sent: its run, its words, and when the run started. */
export type SentMessage = { runId: string; text: string; at: number };

/**
 * Talk to the agent from the console. Enter sends, Shift+Enter makes a new line. The message shows at once above the
 * box, and its run live at the top of the page; this box only says when sending failed. This browser remembers the
 * run, so the message reads as yours.
 */
export function Composer({ sessionId, intro, onSent }: {
  sessionId: string;
  intro: string;
  onSent: (sent: SentMessage) => void;
}) {
  const scope = useContext(SentRunScope);
  const id = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();

  async function send() {
    const text = draft.trim();
    if (sending) return;
    if (!text) {
      field.current?.focus();
      return;
    }
    setSending(true);
    setError(undefined);
    try {
      const run = await sendMessage(sessionId, text);
      rememberSentRun(scope, sessionId, run.id);
      setDraft("");
      onSent({ runId: run.id, text, at: run.startedAt });
    } catch (caught) {
      setError(`Your message wasn't sent: ${caught instanceof Error ? caught.message : String(caught)}`);
    } finally {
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
