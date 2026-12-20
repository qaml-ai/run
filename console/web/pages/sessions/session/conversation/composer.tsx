import { ArrowRight, Loader2, Paperclip, X } from "lucide-react";
import { useContext, useId, useRef, useState } from "react";
import { InlineLink } from "@/components/obs/inline-link";
import { Button } from "@/components/ui/button";
import { sendMessage } from "@/lib/client/sessions";
import { cn } from "@/lib/utils";
import { uploadAttachments } from "./attach";
import { rememberSentRun, SentRunScope } from "../sent-runs";

/** A message the composer sent: its run, its words, and when the run started. */
export type SentMessage = { runId: string; text: string; at: number };

/**
 * Talk to the agent from the console. Enter sends, Shift+Enter makes a new line. The message shows at once above the
 * box, and its run live at the top of the page; this box only says when sending failed. This browser remembers the
 * run, so the message reads as yours.
 *
 * While a run is working (`working` is its id), Enter queues the message for after it, and Alt+Enter, or the link under
 * the box, sends it into the run now (`whileRunning: "steer"`). That message joins the run that's already live, so it
 * isn't a run of its own to remember.
 */
export function Composer({ sessionId, intro, working, onSent }: {
  sessionId: string;
  intro: string;
  working?: string;
  onSent: (sent: SentMessage) => void;
}) {
  const scope = useContext(SentRunScope);
  const id = useId();
  const hintId = `${id}-while-working`;
  const field = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState("");
  const picker = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<globalThis.File[]>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();

  async function send(interrupt = false) {
    const text = draft.trim();
    if (sending) return;
    if (!text) {
      field.current?.focus();
      return;
    }
    setSending(true);
    setError(undefined);
    try {
      const attached = files.length ? await uploadAttachments(sessionId, files) : undefined;
      // The server turns away attachments sent into a running run, so with files Enter and Alt+Enter both queue.
      const steer = interrupt && !attached;
      const run = working
        ? await sendMessage(sessionId, text, attached, { whileRunning: steer ? "steer" : "queue" })
        : attached ? await sendMessage(sessionId, text, attached) : await sendMessage(sessionId, text);
      // A message sent into the live run is part of that run, not a run of its own to remember.
      if (!steer) rememberSentRun(scope, sessionId, run.id);
      setDraft("");
      setFiles([]);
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
      <div className="focus-within:border-ring focus-within:ring-ring hover:border-strong mt-1.5 flex flex-col gap-2 border p-2.5 transition-[border-color,box-shadow] focus-within:ring-1">
        {files.length > 0 && (
          <ul aria-label="Attached files" className="flex flex-wrap gap-1.5">
            {files.map((file, index) => (
              <li key={`${index}:${file.name}`} className="bg-muted flex max-w-full items-center gap-1 border py-0.5 pr-0.5 pl-2 text-xs/5">
                <span className="truncate font-mono">{file.name}</span>
                <button
                  type="button"
                  aria-label={`Remove ${file.name}`}
                  disabled={sending}
                  className="text-muted-foreground hover:text-foreground focus-visible:ring-ring grid size-5 shrink-0 place-items-center outline-none focus-visible:ring-1"
                  onClick={() => setFiles(current => current.filter((_, i) => i !== index))}
                >
                  <X className="size-3.5" aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="flex items-end gap-3">
          <textarea
            ref={field}
            id={id}
            rows={2}
            readOnly={sending}
            aria-describedby={working ? hintId : undefined}
            aria-keyshortcuts={working ? "Alt+Enter" : undefined}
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
                void send(event.altKey && !!working);
              }
            }}
          />
          <input
            ref={picker}
            type="file"
            multiple
            hidden
            onChange={event => {
              const chosen = [...(event.target.files ?? [])];
              event.target.value = "";
              if (chosen.length) setFiles(current => [...current, ...chosen]);
              setError(undefined);
            }}
          />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Attach files"
            className="text-muted-foreground hover:text-foreground"
            disabled={sending}
            onClick={() => picker.current?.click()}
          >
            <Paperclip />
          </Button>
          <Button type="submit" size="icon" aria-label="Send to the agent" className={cn(sending && "cursor-progress")}>
            {sending ? <Loader2 className="animate-spin" /> : <ArrowRight />}
          </Button>
        </div>
      </div>
      {working && (
        <p id={hintId} className="text-muted-foreground mt-2">
          {files.length
            ? "A run is working now. Enter queues this, with its files, until it finishes."
            : (
              <>
                A run is working now. Enter queues this until it finishes.{" "}
                <span className="text-foreground whitespace-nowrap">
                  <InlineLink disabled={sending} onClick={() => void send(true)}>Interrupt and send now</InlineLink>
                </span>{" "}
                <kbd aria-hidden="true" className="border px-1.5 font-sans text-xs/[18px]">Alt+Enter</kbd>
              </>
            )}
        </p>
      )}
      {error && <p role="alert" className="text-destructive mt-2">{error}</p>}
    </form>
  );
}
