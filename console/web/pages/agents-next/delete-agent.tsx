import { useState } from "react";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { deleteAgent } from "@/lib/client/agents";
import { useApi, type Channel } from "@/lib/api";
import { ApiError } from "@/lib/client/request";

const listed = (names: string[]) => names.length <= 3 ? names.join(", ").replace(/, ([^,]*)$/, " and $1")
  : `${names.slice(0, 3).join(", ")} and ${names.length - 3} more`;

/** Which channels answer with this agent: the consequence that reaches customers, so it is named. */
function ChannelsNote({ slug }: { slug: string }) {
  const channels = useApi<{ channels: Channel[] }>("/v2/channels");
  const general = "Channels that use it reply with the default model, no instructions and no tools.";
  if (channels.error) return <> {general}</>;
  if (!channels.data) return <span className="sr-only"> Checking which channels use it.</span>;
  const names = channels.data.channels.filter(channel => channel.definition === slug).map(channel => channel.name);
  if (!names.length) return null;
  return <> {names.length} {names.length === 1 ? "channel uses" : "channels use"} it: {listed(names)}. {names.length === 1 ? "It'll" : "They'll"} reply with the default model, no instructions and no tools.</>;
}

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
            Its sessions stay and keep their setup, and scheduled jobs in them keep running.<ChannelsNote slug={slug} /> Anything that starts work from it by name will fail.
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
