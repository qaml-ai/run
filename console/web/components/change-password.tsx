import { useId, useRef, useState, type FormEvent } from "react";
import { Check, Hourglass, Loader2 } from "lucide-react";
import { ErrorAlert } from "@/components/common";
import { PasswordInput } from "@/components/password-input";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { api, ApiError, useApi } from "@/lib/api";
import { countdownLabel, MAX_PASSWORD, retryAfterOf, useCountdown } from "@/lib/account-email";
import { revealFirstInvalid } from "@/lib/focus";
import { ForgotPasswordLink, MIN_PASSWORD } from "@/pages/password-sign-in";
import { passwordProblem } from "@/pages/reset-password";

/**
 * Settings › Account › Sign-in, for a password sign-in: a quiet "Password" row whose button opens a two-field dialog.
 * Saving checks the current password (a wrong one counts like a failed sign-in), signs the person out in their other
 * browsers in every team, and keeps this one signed in: the answer carries this browser's new cookie.
 */

/** Signed out elsewhere, said so nobody fears for what's running (the reset page says the same). */
const WHAT_HAPPENS = "You'll stay signed in here and be signed out in other browsers. Your API keys and agents keep working.";

/** `POST /console/auth/password/change`. */
export function changePassword(currentPassword: string, password: string) {
  return api<{ ok: true }>("/console/auth/password/change", { method: "POST", body: { currentPassword, password } });
}

/** A refused save, in words: under the current field, under the new one, over the form, or a rate limit to wait out. */
export function changeProblem(error: unknown): { current?: string; next?: string; form?: string; limited?: number } {
  const status = error instanceof ApiError ? error.status : 0;
  const code = error instanceof ApiError ? error.code : undefined;
  if (code === "wrong_password") return { current: "That isn't your current password." };
  if (status === 429) return { limited: retryAfterOf(error) ?? 60 };
  if (code === "invalid_password" || status === 400) return { next: `Use ${MIN_PASSWORD} to ${MAX_PASSWORD} characters.` };
  if (status === 401) return { form: "You've been signed out in this browser. Sign in again to change your password." };
  if (code === "password_changed_elsewhere" || status === 409) {
    return { form: "Your password was changed somewhere else a moment ago, so this one wasn't saved. Sign in again with the newer one." };
  }
  if (status === 503) return { form: "Changing your password isn't available right now. Try again in a few minutes." };
  return { form: "Something went wrong on our side. Try again." };
}

export function ChangePassword({ email }: { email?: string | null }) {
  const [open, setOpen] = useState(false);
  const [changed, setChanged] = useState(false);
  return (
    <>
      <span aria-live="polite">
        {changed
          ? <span className="inline-flex items-center gap-1.5"><Check className="size-3.5 shrink-0" aria-hidden="true" />Password changed. Other browsers are signed out.</span>
          : "Changing it signs you out in other browsers."}
      </span>
      <Button variant="outline" onClick={() => setOpen(true)}>Change password</Button>
      {open && (
        <ChangePasswordDialog
          email={email}
          onClose={() => setOpen(false)}
          onChanged={() => {
            setChanged(true);
            setOpen(false);
          }}
        />
      )}
    </>
  );
}

interface Methods {
  passwordReset?: boolean;
}

function ChangePasswordDialog({ email, onClose, onChanged }: { email?: string | null; onClose: () => void; onChanged: () => void }) {
  const id = useId();
  // "Forgot password?" only where a reset email can be sent.
  const methods = useApi<Methods>("/console/auth/methods");
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [checked, setChecked] = useState(false);
  const [refused, setRefused] = useState<{ current?: string; next?: string }>({});
  const [error, setError] = useState<string>();
  const [limited, setLimited] = useState(false);
  const [busy, setBusy] = useState(false);
  const wait = useCountdown();
  const form = useRef<HTMLFormElement>(null);

  const currentProblem = refused.current ?? (checked && !current ? "Enter your current password." : undefined);
  const nextProblem = refused.next ?? (checked ? passwordProblem(next) : undefined);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setChecked(true);
    setRefused({});
    setError(undefined);
    setLimited(false);
    if (!current || passwordProblem(next)) {
      revealFirstInvalid(form.current);
      return;
    }
    setBusy(true);
    try {
      await changePassword(current, next);
      onChanged();
      return;
    } catch (caught) {
      const problem = changeProblem(caught);
      if (problem.limited) {
        setLimited(true);
        wait.start(problem.limited);
      } else if (problem.current || problem.next) {
        setRefused({ current: problem.current, next: problem.next });
        revealFirstInvalid(form.current);
      } else {
        setError(problem.form);
      }
    }
    setBusy(false);
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent mobile="sheet" initialFocus={() => form.current?.querySelector("input:not([hidden])") ?? true}>
        <form ref={form} onSubmit={submit} noValidate className="grid gap-5">
          <DialogHeader>
            <DialogTitle>Change password</DialogTitle>
            <DialogDescription>{WHAT_HAPPENS}</DialogDescription>
          </DialogHeader>
          <ErrorAlert error={error} title="Password not changed" className="mb-0" />
          {limited && (
            <Alert role="status">
              <Hourglass />
              <AlertTitle>Too many tries</AlertTitle>
              <AlertDescription>Your password hasn't changed. You can try again when the wait is over.</AlertDescription>
            </Alert>
          )}
          {/* Password managers save the new password under this address. */}
          {email && <input type="email" name="username" autoComplete="username" value={email} readOnly hidden />}
          <div className="grid gap-1.5">
            {methods.data?.passwordReset ? (
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor={`${id}-current`}>Current password</Label>
                <ForgotPasswordLink href="/console/forgot-password" email={email ?? ""} />
              </div>
            ) : (
              <Label htmlFor={`${id}-current`}>Current password</Label>
            )}
            <PasswordInput
              id={`${id}-current`}
              name="current-password"
              autoComplete="current-password"
              value={current}
              aria-invalid={currentProblem ? true : undefined}
              aria-describedby={currentProblem ? `${id}-current-help` : undefined}
              onChange={event => {
                setCurrent(event.target.value);
                if (refused.current) setRefused(value => ({ ...value, current: undefined }));
              }}
            />
            {currentProblem && <p id={`${id}-current-help`} role="alert" className="text-destructive text-xs/4">{currentProblem}</p>}
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={`${id}-new`}>New password</Label>
            <PasswordInput
              id={`${id}-new`}
              name="new-password"
              autoComplete="new-password"
              value={next}
              aria-invalid={nextProblem ? true : undefined}
              aria-describedby={`${id}-new-help`}
              onChange={event => {
                setNext(event.target.value);
                if (refused.next) setRefused(value => ({ ...value, next: undefined }));
              }}
            />
            {nextProblem
              ? <p id={`${id}-new-help`} role="alert" className="text-destructive text-xs/4">{nextProblem}</p>
              : <p id={`${id}-new-help`} className="text-muted-foreground text-xs/4">At least {MIN_PASSWORD} characters.</p>}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
            {/* Waiting out a limit reads like Try again elsewhere: outlined, counting down. */}
            <Button type="submit" variant={wait.left > 0 ? "outline" : "default"} disabled={busy || wait.left > 0}>
              {busy && <Loader2 data-icon="inline-start" className="animate-spin" />}
              {countdownLabel("Change password", wait.left)}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
