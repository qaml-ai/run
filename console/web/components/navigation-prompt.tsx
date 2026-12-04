import { useRef } from "react";
import { AlertDialog, AlertDialogConfirmation } from "@/components/ui/alert-dialog";
import { usePendingNavigation, type GuardCopy } from "@/lib/router";

/** The title every unsaved-edits question uses. */
export const DISCARD_TITLE = "Discard unsaved changes?";

/**
 * The unsaved-edits question: Keep editing stays, Discard drops the edits. Leaving a page (`NavigationPrompt`) and
 * closing a sheet (`useSheetGuard`) both ask with it.
 */
export function DiscardPrompt({ open, title, description, onKeep, onDiscard }: GuardCopy & {
  open: boolean;
  onKeep: () => void;
  onDiscard: () => void;
}) {
  // While it closes, the dialog keeps its words instead of emptying mid-fade.
  const shown = useRef({ title, description });
  if (open) shown.current = { title, description };
  return (
    <AlertDialog open={open} onOpenChange={next => { if (!next) onKeep(); }}>
      <AlertDialogConfirmation
        title={shown.current.title}
        description={shown.current.description}
        confirm="Discard"
        cancel="Keep editing"
        variant="destructive"
        onConfirm={onDiscard}
      />
    </AlertDialog>
  );
}

/**
 * Asks before an in-app move would drop unsaved edits (a page registers them with `useNavigationGuard`). Rendered once,
 * by the console shell. Keep editing stays; Discard leaves and the edits go.
 */
export function NavigationPrompt() {
  const pending = usePendingNavigation();
  return (
    <DiscardPrompt
      open={!!pending}
      title={pending?.title ?? ""}
      description={pending?.description ?? ""}
      onKeep={() => pending?.stay()}
      onDiscard={() => pending?.discard()}
    />
  );
}
