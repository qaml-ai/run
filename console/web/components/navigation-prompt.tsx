import { useRef } from "react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { usePendingNavigation } from "@/lib/router";

/**
 * Asks before an in-app move would drop unsaved edits (a page registers them with `useNavigationGuard`). Rendered once,
 * by the console shell. Keep editing stays; Discard leaves and the edits go.
 */
export function NavigationPrompt() {
  const pending = usePendingNavigation();
  // While it closes, the dialog keeps its words instead of emptying mid-fade.
  const shown = useRef(pending);
  if (pending) shown.current = pending;
  return (
    <AlertDialog open={!!pending} onOpenChange={open => { if (!open) pending?.stay(); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{shown.current?.title}</AlertDialogTitle>
          <AlertDialogDescription>{shown.current?.description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep editing</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => pending?.discard()}>Discard</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
