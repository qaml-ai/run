import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from "react";
import { DISCARD_TITLE, DiscardPrompt } from "@/components/navigation-prompt";
import { useNavigationGuard } from "@/lib/router";

/** How a sheet was asked to close (Base UI's `onOpenChange` details). */
type CloseDetails = { reason?: string } | undefined;

/** Escape, a click outside, or the sheet's close button: the ways a sheet closes without a button that says what it does. */
export const isDismissal = (details: CloseDetails) =>
  details?.reason === "escape-key" || details?.reason === "outside-press" || details?.reason === "close-press";

type Report = (id: string, description: string | undefined) => void;
const SheetEdits = createContext<Report | null>(null);

/**
 * Unsaved edits in a sheet. While `dirty`, Escape, a click outside and the close button ask first, with the question a
 * page asks before you leave it ("Discard unsaved changes?" · Keep editing · Discard). Leaving the page and closing the
 * tab ask too (`useNavigationGuard`). Cancel and a save close the sheet without asking; while `busy` (a save on its
 * way) the sheet stays open. Render `prompt` inside the sheet, so it opens on top of it.
 *
 *   const guard = useSheetGuard(dirty, onClose, "Your new agent hasn't been created.");
 *   <Sheet open onOpenChange={guard.onOpenChange}>
 *     <SheetContent>{guard.prompt}…</SheetContent>
 *   </Sheet>
 *
 * - A save that moves to another page calls `release()` first, so leaving doesn't ask.
 * - Anything else that would drop the edits (an "Edit it" link) goes through `confirm(then)`.
 * - A part of the sheet that keeps its own fields (a step inside a channel's view) reports them with `useSheetEdits`,
 *   under `<SheetEditsProvider value={guard.report}>`.
 */
export function useSheetGuard(dirty: boolean, close: () => void, description: string, { busy = false } = {}) {
  const [asking, setAsking] = useState<() => void>();
  // Edits reported from inside the sheet, each with its own sentence.
  const [inner, setInner] = useState<ReadonlyMap<string, string>>(new Map());
  const report = useCallback<Report>((id, said) => {
    setInner(current => {
      if (current.get(id) === said) return current;
      const next = new Map(current);
      if (said === undefined) next.delete(id);
      else next.set(id, said);
      return next;
    });
  }, []);
  const unsaved = dirty || inner.size > 0;
  const sentence = dirty ? description : [...inner.values()][0] ?? description;

  const released = useRef(false);
  useEffect(() => {
    if (!unsaved) released.current = false;
  }, [unsaved]);
  useNavigationGuard(unsaved, { title: DISCARD_TITLE, description: sentence, allows: () => released.current });

  function confirm(then: () => void) {
    if (unsaved && !released.current) setAsking(() => then);
    else then();
  }

  return {
    onOpenChange(open: boolean, details?: CloseDetails) {
      if (open) return;
      if (busy && isDismissal(details)) return;
      if (isDismissal(details)) confirm(close);
      else close();
    },
    confirm,
    release() {
      released.current = true;
    },
    report,
    prompt: (
      <DiscardPrompt
        open={!!asking}
        title={DISCARD_TITLE}
        description={sentence}
        onKeep={() => setAsking(undefined)}
        onDiscard={() => {
          const then = asking;
          setAsking(undefined);
          released.current = true;
          then?.();
        }}
      />
    ),
  };
}

/** Where `useSheetEdits` reports to: the guarded sheet's `guard.report`. */
export const SheetEditsProvider = SheetEdits.Provider;

/** Fields inside a guarded sheet that aren't the sheet's own form: while `dirty`, closing the sheet asks with `description`. */
export function useSheetEdits(dirty: boolean, description: string) {
  const report = useContext(SheetEdits);
  const id = useId();
  useEffect(() => {
    report?.(id, dirty ? description : undefined);
  }, [report, id, dirty, description]);
  useEffect(() => () => report?.(id, undefined), [report, id]);
}
