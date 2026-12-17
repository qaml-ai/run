import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api, ApiError } from "@/lib/api";
import { usePreview } from "@/lib/preview";
import { navigate } from "@/lib/router";

/**
 * A confirmation that waits for its action: the button spins while it runs, the dialog closes when it's done, and a
 * failure is said inside the dialog so the reader can try again.
 */
export function ConfirmDialog({ open, onOpenChange, title, description, confirm, destructive = false, onConfirm }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  confirm: string;
  destructive?: boolean;
  onConfirm: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (open) setError(undefined);
  }, [open]);

  async function run() {
    setBusy(true);
    setError(undefined);
    try {
      await onConfirm();
      onOpenChange(false);
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <AlertDialog open={open} onOpenChange={next => { if (!busy) onOpenChange(next); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        {error && <p role="alert" className="text-destructive text-[13px]/5">{error}</p>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <Button variant={destructive ? "destructive" : "default"} disabled={busy} onClick={() => void run()}>
            {busy && <Loader2 className="animate-spin" data-icon="inline-start" />}
            {confirm}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Under the new console preview these are sessions; with the preview off every word stays as it was. */
const useNoun = () => (usePreview() ? { noun: "session", named: "A session named", path: "sessions" } : { noun: "agent", named: "An agent named", path: "agents" });

/** Delete an agent, after saying what goes with it. */
export function DeleteAgentDialog({ agent, open, onOpenChange, onDeleted }: {
  agent: { id: string; key: string };
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDeleted: () => void;
}) {
  const { noun } = useNoun();
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Delete ${agent.key}?`}
      description="Its conversation, runs and schedules are deleted for good, and a run in progress stops. Its repository stays under Repositories."
      confirm={`Delete ${noun}`}
      destructive
      onConfirm={async () => {
        // The deletion finishes in the background (202): wait for it briefly, so the list it returns to no longer has it.
        let deletion = await api<{ status?: string; statusUrl?: string }>(`/v2/agents/${encodeURIComponent(agent.id)}`, { method: "DELETE" });
        for (const until = Date.now() + 15_000; deletion?.status === "deleting" && deletion.statusUrl && Date.now() < until;) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          deletion = await api<{ status?: string; statusUrl?: string }>(deletion.statusUrl);
        }
        if (deletion?.status === "failed") throw new Error(`The ${noun} could not be deleted. Try again.`);
        onDeleted();
      }}
    />
  );
}

/**
 * Duplicate an agent under a new name: the copy starts with the same conversation, files and settings, then goes its
 * own way. On success it opens the copy's chat.
 */
export function DuplicateAgentDialog({ agent, open, onOpenChange }: {
  agent: { id: string; key: string };
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { noun, named, path } = useNoun();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!open) return;
    setName(`${agent.key}-copy`);
    setError(undefined);
  }, [open, agent.key]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const key = name.trim();
    if (!key) {
      setError("Give the copy a name.");
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const copy = await api<{ id: string }>(`/v2/agents/${encodeURIComponent(agent.id)}/fork`, { method: "POST", body: { key } });
      onOpenChange(false);
      navigate(`${path}/${copy.id}`);
    } catch (caught) {
      setError(caught instanceof ApiError && caught.status === 409 ? `${named} ${key} already exists. Pick another name.` : (caught as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={next => { if (!busy) onOpenChange(next); }}>
      <DialogContent mobile="sheet" className="sm:max-w-md">
        <form onSubmit={submit} className="grid gap-5">
          <DialogHeader>
            <DialogTitle>Duplicate {agent.key}</DialogTitle>
            <DialogDescription>
              The copy starts with this {noun}'s conversation, files and settings. After that, the two change separately.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor="duplicate-name">Name</Label>
            <Input
              id="duplicate-name"
              className="font-mono"
              value={name}
              autoFocus
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? "duplicate-error" : undefined}
              onChange={event => setName(event.target.value)}
            />
            {error && <p id="duplicate-error" role="alert" className="text-destructive text-[13px]/5">{error}</p>}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" disabled={busy}>
              {busy && <Loader2 className="animate-spin" data-icon="inline-start" />}
              Duplicate
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
