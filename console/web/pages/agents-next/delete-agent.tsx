import { useState } from "react";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { deleteAgent } from "@/lib/client/agents";
import { ApiError } from "@/lib/client/request";

/**
 * Deleting an agent removes the saved setup and nothing else: its sessions stay, each with the setup it already has
 * (`DELETE /v3/agents/{agent}`). New sessions can't start from it, and a channel that names it falls back to the
 * account's default model with no tools. The name is free to use again, for a different agent.
 */
export function DeleteAgentDialog({ slug, open, onClose, onDeleted }: {
  slug: string;
  open: boolean;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function remove() {
    setBusy(true);
    setError(undefined);
    try {
      await deleteAgent(slug);
    } catch (caught) {
      // Already gone (deleted in another tab): the result is the one asked for.
      if (!(caught instanceof ApiError && caught.status === 404)) {
        setError(caught instanceof Error ? caught.message : String(caught));
        setBusy(false);
        return;
      }
    }
    setBusy(false);
    onClose();
    onDeleted();
  }

  return (
    <AlertDialog open={open} onOpenChange={next => { if (!next && !busy) { setError(undefined); onClose(); } }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete <span className="font-mono">{slug}</span>?</AlertDialogTitle>
          <AlertDialogDescription>
            Its sessions stay and keep their setup, and scheduled jobs in them keep running. Channels that use it reply with
            the default model, no instructions and no tools. Anything that starts work from it by name will fail.
            This can't be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {error && <p role="alert" className="text-destructive text-[13px]/5">Couldn't delete it: {error}</p>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <Button variant="destructive" disabled={busy} onClick={() => void remove()}>
            {busy ? "Deleting…" : "Delete agent"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
