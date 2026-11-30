import { useState, type FormEvent } from "react";
import type { AdminSignupInvite } from "../../../../shared/ops-types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { opsMutate, useOps, when } from "@/lib/ops";

export function SignupInvites() {
  const [open, setOpen] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [note, setNote] = useState("");
  const [hours, setHours] = useState("24");
  const [uses, setUses] = useState("1");
  const [code, setCode] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const list = useOps<{ invites: AdminSignupInvite[] }>(open ? "/api/invites" : undefined, refresh);

  const mint = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true); setError(""); setCode(null);
    try {
      const result = await opsMutate<{ invite: AdminSignupInvite & { code: string } }>("/api/invites", {
        expiresInHours: Number(hours), uses: Number(uses), ...(note.trim() ? { note: note.trim() } : {}),
      });
      setCode(result.invite.code);
      setRefresh(value => value + 1);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not mint invite."); }
    finally { setBusy(false); }
  };
  const revoke = async (id: string) => {
    setBusy(true); setError("");
    try {
      await opsMutate("/api/invites/revoke", { id });
      setRefresh(value => value + 1);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not revoke invite."); }
    finally { setBusy(false); }
  };
  return <>
    <Button variant="outline" size="sm" onClick={() => setOpen(true)}>Signup invites</Button>
    <Dialog open={open} onOpenChange={value => { setOpen(value); if (!value) setCode(null); }}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl">
        <DialogHeader><DialogTitle>Signup invites</DialogTitle><DialogDescription>Invite codes allow new accounts when signup mode is invite.</DialogDescription></DialogHeader>
        <form onSubmit={mint} className="grid gap-3 sm:grid-cols-2">
          <label className="grid gap-1">Valid for hours<Input type="number" min="0.01" step="any" value={hours} onChange={event => setHours(event.target.value)} required disabled={busy} /></label>
          <label className="grid gap-1">Number of accounts<Input type="number" min="1" step="1" value={uses} onChange={event => setUses(event.target.value)} required disabled={busy} /></label>
          <label className="grid gap-1 sm:col-span-2">Note<Input value={note} onChange={event => setNote(event.target.value)} disabled={busy} /></label>
          <Button type="submit" variant="outline" disabled={busy}>Mint invite</Button>
        </form>
        {code && <div role="status" className="grid gap-2 border p-3"><p>Copy this code now. It is shown once.</p><code className="break-all select-all">{code}</code></div>}
        {error && <p role="alert" className="text-destructive">{error}</p>}
        {list.error ? <p>Could not load invites.</p> : list.data && <ul className="grid divide-y border px-3">
          {list.data.invites.map(invite => <li key={invite.id} className="flex items-center justify-between gap-3 py-2">
            <span className="min-w-0 break-words">{invite.note || invite.id}<br /><span className="text-muted-foreground">{invite.remainingUses} uses left · expires {when(new Date(invite.expiresAt).toISOString())}{invite.revoked ? " · revoked" : ""}</span></span>
            <Button size="sm" variant="outline" disabled={busy || invite.revoked || !invite.remainingUses} onClick={() => void revoke(invite.id)}>Revoke</Button>
          </li>)}
          {!list.data.invites.length && <li className="py-2 text-muted-foreground">No invites.</li>}
        </ul>}
      </DialogContent>
    </Dialog>
  </>;
}
