import { useEffect, useRef, useState } from "react";
import { DISCARD_TITLE, DiscardPrompt } from "@/components/navigation-prompt";
import { useNavigationGuard } from "@/lib/router";

/** How a sheet was asked to close (Base UI's `onOpenChange` details). */
type CloseDetails = { reason?: string } | undefined;

/** Escape, a click outside, or the sheet's close button: the ways a sheet closes without a button that says what it does. */
export const isDismissal = (details: CloseDetails) =>
  details?.reason === "escape-key" || details?.reason === "outside-press" || details?.reason === "close-press";

/**
 * Unsaved edits in a sheet. While `dirty`, Escape, a click outside and the close button ask first, with the question a
 * page asks before you leave it ("Discard unsaved changes?" · Keep editing · Discard). Leaving the page and closing the
 * tab ask too (`useNavigationGuard`). Cancel and a save close the sheet without asking. Render `prompt` inside the
 * sheet, so it opens on top of it.
 *
 *   const guard = useSheetGuard(dirty, onClose, "Your new agent hasn't been created.");
 *   <Sheet open onOpenChange={guard.onOpenChange}>
 *     <SheetContent>…{guard.prompt}</SheetContent>
 *   </Sheet>
 *
 * A save that moves to another page calls `release()` first, so leaving doesn't ask.
 */
export function useSheetGuard(dirty: boolean, close: () => void, description: string) {
  const [asking, setAsking] = useState(false);
  const released = useRef(false);
  useEffect(() => {
    if (!dirty) released.current = false;
  }, [dirty]);
  useNavigationGuard(dirty, { title: DISCARD_TITLE, description, allows: () => released.current });

  return {
    onOpenChange(open: boolean, details?: CloseDetails) {
      if (open) return;
      if (dirty && !released.current && isDismissal(details)) setAsking(true);
      else close();
    },
    release() {
      released.current = true;
    },
    prompt: (
      <DiscardPrompt
        open={asking}
        title={DISCARD_TITLE}
        description={description}
        onKeep={() => setAsking(false)}
        onDiscard={() => {
          setAsking(false);
          released.current = true;
          close();
        }}
      />
    ),
  };
}
