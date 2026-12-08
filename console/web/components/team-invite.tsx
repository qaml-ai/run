import { useId, useRef, useState, type ClipboardEvent, type FormEvent, type KeyboardEvent } from "react";
import { Check, Link2, Loader2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupCard } from "@/components/ui/radio-group";
import { ErrorAlert } from "@/components/common";
import { revealFirstInvalid } from "@/lib/focus";
import {
  inviteExpired, inviteTeam, isEmail, namedAfter, plural, renameTeam, resendInvite, ROLE_DESCRIPTIONS, ROLE_LABELS, splitEmails,
  TEAM_NAME_MAX, teamErrorMessage, teamLabel, teamNameError,
  type Invite, type InviteResult, type Role, type SkipReason, type Team,
} from "@/lib/team";
import { cn } from "@/lib/utils";

// ---- Copying a link ------------------------------------------------------------------------------------------------

/** "Copy link", then "Copied" with a check for 1.5s. `compact` keeps only the icon on phones. */
export function CopyLinkButton({ url, label, variant = "ghost", compact = false, className }: {
  url: string;
  /** For screen readers: "Copy invite link for sam@northwind.dev". */
  label: string;
  variant?: "ghost" | "outline";
  compact?: boolean;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      size="sm"
      variant={variant}
      aria-label={label}
      className={cn(variant === "ghost" && "text-muted-foreground hover:text-foreground", className)}
      onClick={async event => {
        event.stopPropagation();
        await navigator.clipboard.writeText(url);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? <Check data-icon="inline-start" /> : <Link2 data-icon="inline-start" />}
      <span className={cn(compact && "max-sm:sr-only")}>{copied ? "Copied" : "Copy link"}</span>
      <span className="sr-only" aria-live="polite">{copied ? "Copied" : ""}</span>
    </Button>
  );
}

// ---- Email addresses as chips --------------------------------------------------------------------------------------

/**
 * A field of email addresses: each one becomes a chip when you type a comma, a space or Enter, or leave the field; a
 * pasted list becomes chips at once. Backspace in the empty field takes the last chip back to edit. An address that
 * doesn't look right keeps a red square and border until it's fixed or removed.
 */
function EmailChips({ id, emails, draft, onEmails, onDraft, invalid, describedBy }: {
  id: string;
  emails: string[];
  draft: string;
  onEmails: (emails: string[]) => void;
  onDraft: (draft: string) => void;
  invalid: boolean;
  describedBy?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const add = (text: string) => {
    const found = splitEmails(text).filter(email => !emails.includes(email));
    if (found.length) onEmails([...emails, ...found]);
  };
  const commit = () => {
    if (!draft.trim()) return;
    add(draft);
    onDraft("");
  };

  function keyDown(event: KeyboardEvent<HTMLInputElement>) {
    if ((event.key === "Enter" || event.key === "," || event.key === ";" || event.key === " ") && draft.trim()) {
      event.preventDefault();
      commit();
    } else if (event.key === "Enter") {
      // An empty field: Enter submits the form, as in any other field.
    } else if (event.key === "Backspace" && !draft && emails.length) {
      event.preventDefault();
      onDraft(emails.at(-1)!);
      onEmails(emails.slice(0, -1));
    }
  }

  function paste(event: ClipboardEvent<HTMLInputElement>) {
    const text = event.clipboardData.getData("text");
    if (!/[\s,;]/.test(text.trim())) return;
    event.preventDefault();
    add(`${draft} ${text}`);
    onDraft("");
  }

  return (
    <div
      onClick={() => input.current?.focus()}
      className={cn(
        "border-input bg-input/20 dark:bg-input/30 flex min-h-16 w-full cursor-text flex-wrap content-start items-start gap-1 border p-1 transition-[color,border-color,box-shadow]",
        "focus-within:border-ring focus-within:ring-ring focus-within:ring-1",
        invalid && "border-destructive ring-destructive/20 ring-2 focus-within:ring-destructive/20 focus-within:border-destructive",
      )}
    >
      {emails.map(email => {
        const bad = !isEmail(email);
        return (
          <span
            key={email}
            className={cn(
              "bg-background inline-flex h-6 max-w-full min-w-0 items-center gap-1.5 border pr-0.5 pl-2 text-[13px]/5",
              bad && "border-destructive",
            )}
          >
            {bad && <span aria-hidden="true" className="bg-destructive size-1.5 shrink-0" />}
            <span className="min-w-0 truncate">{email}</span>
            {bad && <span className="sr-only"> (doesn't look like an email address)</span>}
            <button
              type="button"
              aria-label={`Remove ${email}`}
              onClick={event => {
                event.stopPropagation();
                onEmails(emails.filter(entry => entry !== email));
                input.current?.focus();
              }}
              className="text-muted-foreground hover:text-foreground hover:bg-muted focus-visible:ring-ring flex size-5 shrink-0 cursor-pointer items-center justify-center outline-none focus-visible:ring-2"
            >
              <X className="size-3" aria-hidden="true" />
            </button>
          </span>
        );
      })}
      <input
        ref={input}
        id={id}
        type="text"
        inputMode="email"
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        value={draft}
        aria-invalid={invalid ? true : undefined}
        aria-describedby={describedBy}
        placeholder={emails.length ? "" : "name@company.com"}
        onChange={event => onDraft(event.target.value)}
        onKeyDown={keyDown}
        onPaste={paste}
        onBlur={commit}
        className="placeholder:text-placeholder h-6 min-w-40 flex-1 bg-transparent px-1.5 text-base/6 outline-none md:text-[13px]/6"
      />
    </div>
  );
}

// ---- The invite dialog ---------------------------------------------------------------------------------------------

const SKIPPED: Record<SkipReason, string> = {
  already_member: "Already on the team",
  already_invited: "Already invited",
  invalid_email: "Not an email address",
  limit: "Over the team's limit",
};

/**
 * Who can still be invited: the room left in the team (people plus open invites) and under the open-invite limit.
 * Expired invites don't hold a place.
 */
export function inviteRoom(team: Team, now = Date.now()) {
  const open = team.invites.filter(invite => !inviteExpired(invite, now)).length;
  const people = team.limits.maxMembers - team.members.length - open;
  const invites = team.limits.maxPendingInvites - open;
  return { left: Math.max(0, Math.min(people, invites)), full: people <= invites ? "people" as const : "invites" as const };
}

function roomSentence(team: Team, left: number, full: "people" | "invites") {
  if (left > 0) return `You can invite ${plural(left, "more person", "more people")} right now.`;
  return full === "people"
    ? `A team can have ${team.limits.maxMembers} people, counting open invites. Remove someone or revoke an invite to make room.`
    : `A team can have ${team.limits.maxPendingInvites} open invites at once. Revoke one, or wait for someone to join.`;
}

// Addresses at these say nothing about where someone works.
const PERSONAL_MAIL = /^(gmail|googlemail|outlook|hotmail|live|msn|yahoo|ymail|icloud|me|mac|aol|proton|protonmail|pm|gmx|yandex|mail|hey|fastmail|zoho|qq|163)$/;

/** A first guess at a team's name from your work address: maya@northwind.dev suggests "Northwind". */
function nameFromEmail(email: string | null | undefined): string {
  const label = email?.split("@")[1]?.split(".")[0] ?? "";
  if (!label || PERSONAL_MAIL.test(label)) return "";
  return label.charAt(0).toUpperCase() + label.slice(1);
}

/**
 * Invite people: their addresses (typed or pasted), and a role. The invite email shows the team's name, so a team
 * without a real one asks for it here: a team still named by its id must get one; a team named after its founder
 * ("Ana", as teams from before names were) is offered one, and keeps its name if the field stays empty.
 * When every invite goes out by email, the dialog closes and the new rows show their progress on the page; otherwise
 * it shows what happened to each address, with each new link to copy.
 */
export function InviteDialog({ team, onClose, onChanged }: {
  team: Team;
  /** `invited`: the invites that went out by email, when the dialog closed by itself. */
  onClose: (invited?: Invite[]) => void;
  /** Reloads the team. */
  onChanged: () => Promise<void> | void;
}) {
  const fieldId = useId();
  const named = teamLabel(team.team.name);
  const you = team.members.find(member => member.you);
  // "Ana", the founder's own name, is what teams from before names were called.
  const yours = !!named && (namedAfter(named, you?.name) || namedAfter(named, you?.email) || namedAfter(named, you?.login));
  const naming = !named || yours;
  const [name, setName] = useState("");
  const emailField = useRef<HTMLDivElement>(null);
  const [emails, setEmails] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const [role, setRole] = useState<Role>("member");
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [nameRefused, setNameRefused] = useState<string>();
  const [result, setResult] = useState<InviteResult>();

  const typed = [...emails, ...splitEmails(draft).filter(email => !emails.includes(email))];
  const bad = typed.filter(email => !isEmail(email));
  const good = typed.length - bad.length;
  const { left, full } = inviteRoom(team);
  const email = team.emailEnabled;

  // Named after its founder, an empty field keeps that name.
  const renaming = naming && !(yours && !name.trim());
  const nameError = nameRefused ?? (checked && renaming ? teamNameError(name) : undefined);
  const emailsError = !checked ? undefined
    : typed.length === 0 ? "Add at least one email address."
      : bad.length ? `${bad.length === 1 ? "One address doesn't" : `${bad.length} addresses don't`} look right. Fix or remove ${bad.length === 1 ? "it" : "them"}.`
        : good > left ? left > 0
            ? `There's room for ${plural(left, "more invite")} right now. Remove ${plural(good - left, "address", "addresses")}, or revoke an open invite.`
            : roomSentence(team, left, full)
          : undefined;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    // Whatever is still in the field counts, as if it were a chip.
    setEmails(typed);
    setDraft("");
    setChecked(true);
    setNameRefused(undefined);
    if ((renaming && teamNameError(name)) || typed.length === 0 || bad.length || good > left) {
      revealFirstInvalid(form);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      if (renaming && name.trim() !== named) {
        try {
          await renameTeam(name.trim());
        } catch (caught) {
          setNameRefused((caught as Error).message);
          revealFirstInvalid(form);
          return;
        }
      }
      const done = await inviteTeam(typed, role);
      await onChanged();
      const emailed = done.invites.every(invite => invite.emailStatus === "sending" || invite.emailStatus === "sent");
      if (done.invites.length && !done.skipped.length && emailed) {
        onClose(done.invites);
        return;
      }
      setResult(done);
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function again() {
    setResult(undefined);
    setEmails([]);
    setDraft("");
    setChecked(false);
  }

  const title = named && !naming ? `Invite people to ${named}` : "Invite people";
  // The count is of addresses that will go out; while one isn't right yet, no count to second-guess.
  const count = bad.length ? 0 : good;
  const submitLabel = email
    ? count > 1 ? `Send ${count} invites` : bad.length && typed.length > 1 ? "Send invites" : "Send invite"
    : count > 1 ? `Create ${count} links` : bad.length && typed.length > 1 ? "Create links" : "Create invite link";
  const nameHelp = !named
    ? "Your team doesn't have a name yet. People see it in their invite."
    : `Invites say "${you?.name?.trim() || named}'s team" until you name it.`;
  // A guess from a work address ("Fieldwork" from fieldwork.studio), unless it's just your own surname.
  const domainGuess = nameFromEmail(you?.email);
  const guess = domainGuess && !(you?.name ?? "").toLowerCase().split(/\s+/).includes(domainGuess.toLowerCase()) ? domainGuess : undefined;

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent mobile="sheet" className="sm:max-w-lg" initialFocus={() => emailField.current?.querySelector("input") ?? true}>
        {result ? (
          <InviteResults result={result} team={team} onChanged={onChanged} onDone={() => onClose()} onAgain={again} />
        ) : (
          <form onSubmit={submit} noValidate className="grid gap-5">
            <DialogHeader>
              <DialogTitle>{title}</DialogTitle>
              <DialogDescription>
                {email
                  ? "Each person gets an email with a link to join. Adding people is free; what they run uses the team's credit."
                  : "You'll get a link for each person to send yourself, since email isn't set up here. Adding people is free."}
              </DialogDescription>
            </DialogHeader>
            <ErrorAlert error={error} title="No one was invited" className="mb-0" />
            {naming && (
              <div className="grid gap-2">
                <Label htmlFor={`${fieldId}-name`}>Team name</Label>
                <Input
                  id={`${fieldId}-name`}
                  autoComplete="organization"
                  placeholder={guess ? `For example, ${guess}` : "Your company or group"}
                  maxLength={TEAM_NAME_MAX + 20}
                  value={name}
                  aria-invalid={nameError ? true : undefined}
                  aria-describedby={`${fieldId}-name-help`}
                  onChange={event => { setName(event.target.value); setNameRefused(undefined); }}
                />
                {nameError
                  ? <p id={`${fieldId}-name-help`} role="alert" className="text-destructive text-xs/4">{nameError}</p>
                  : <p id={`${fieldId}-name-help`} className="text-muted-foreground text-xs/4">{nameHelp}</p>}
              </div>
            )}
            <div className="grid gap-2" ref={emailField}>
              <Label htmlFor={fieldId}>Email addresses</Label>
              <EmailChips
                id={fieldId}
                emails={emails}
                draft={draft}
                onEmails={next => { setEmails(next); }}
                onDraft={setDraft}
                invalid={!!emailsError}
                describedBy={`${fieldId}-help`}
              />
              {emailsError
                ? <p id={`${fieldId}-help`} role="alert" className="text-destructive text-xs/4">{emailsError}</p>
                : <p id={`${fieldId}-help`} className="text-muted-foreground text-xs/4">
                  {left < 10 ? roomSentence(team, left, full) : "Paste a list, or press Enter after each address."}
                </p>}
            </div>
            <div className="grid gap-2">
              {/* One role for everyone in this invite: with several addresses, the label says so. */}
              <span id={`${fieldId}-role`} className="text-[13px]/5 font-medium">{typed.length > 1 ? "Role for everyone" : "Role"}</span>
              <RadioGroup
                aria-labelledby={`${fieldId}-role`}
                value={role}
                onValueChange={value => setRole(value as Role)}
                className="grid-cols-1 gap-2 sm:grid-cols-2"
              >
                {(["member", "admin"] as const).map(value => (
                  <RadioGroupCard key={value} value={value} title={ROLE_LABELS[value]} description={ROLE_DESCRIPTIONS[value]} />
                ))}
              </RadioGroup>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={() => onClose()}>Cancel</Button>
              <Button type="submit" disabled={busy}>
                {busy && <Loader2 className="animate-spin" />}{submitLabel}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** What happened to each address: the new invites with their links, then the ones skipped and why. */
function InviteResults({ result, team, onChanged, onDone, onAgain }: {
  result: InviteResult;
  team: Team;
  onChanged: () => Promise<void> | void;
  onDone: () => void;
  onAgain: () => void;
}) {
  const made = result.invites;
  const emailed = made.some(invite => invite.emailStatus === "sending" || invite.emailStatus === "sent");
  // With nothing sent: everyone was already in, or something stopped them (room, the team's email limit).
  const allIn = result.skipped.every(skip => skip.reason === "already_member" || skip.reason === "already_invited");
  const title = made.length === 0
    ? allIn ? "No one new to invite" : "No invites sent"
    : emailed ? `Invited ${plural(made.length, "person", "people")}` : made.length === 1 ? "Send this link" : "Send these links";
  const description = made.length === 0
    ? "Here's why each address was skipped."
    : emailed
      ? "They'll get an email with a link to join. You can also copy a link and send it yourself."
      : "Email isn't set up on this server, so send each person their link yourself. They join with a Google or GitHub account that uses the address you invited. Each link works once, for 7\u00a0days.";
  return (
    <>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      {made.length > 0 && (
        <ul className="grid border" aria-label="Invited">
          {made.map(invite => (
            <li key={invite.id} className="flex min-h-11 items-center gap-3 border-t px-3 py-2 first:border-t-0">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px]/5 font-medium">{invite.email}</span>
                <span className="text-muted-foreground block truncate text-xs/4">{ROLE_LABELS[invite.role]}</span>
              </span>
              {invite.url && <CopyLinkButton url={invite.url} label={`Copy invite link for ${invite.email}`} variant="outline" />}
            </li>
          ))}
        </ul>
      )}
      {result.skipped.length > 0 && (
        <div className="grid gap-2">
          {made.length > 0 && <p className="text-[13px]/5 font-medium">Not invited</p>}
          <ul className="grid border" aria-label="Not invited">
            {result.skipped.map(skip => (
              <SkippedRow key={skip.email} skip={skip} team={team} onChanged={onChanged} />
            ))}
          </ul>
        </div>
      )}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onAgain}>Invite more</Button>
        <Button type="button" onClick={onDone}>Done</Button>
      </DialogFooter>
    </>
  );
}

function SkippedRow({ skip, team, onChanged }: {
  skip: InviteResult["skipped"][number];
  team: Team;
  onChanged: () => Promise<void> | void;
}) {
  const [state, setState] = useState<"idle" | "busy" | "done">("idle");
  const [error, setError] = useState<string>();
  const open = skip.reason === "already_invited" ? team.invites.find(invite => invite.email === skip.email) : undefined;
  // Over a limit: the team's room (people and open invites), or, with room left, how many invite emails it may send.
  const room = inviteRoom(team);
  const reason = skip.reason !== "limit" ? SKIPPED[skip.reason]
    : room.left > 0
      ? "Too many invites sent recently: try again later"
      : room.full === "people"
        ? `No room: a team can have ${team.limits.maxMembers} people, counting open invites`
        : `No room: a team can have ${team.limits.maxPendingInvites} open invites at once`;
  async function resend() {
    if (!open) return;
    setState("busy");
    setError(undefined);
    try {
      await resendInvite(open.id);
      await onChanged();
      setState("done");
    } catch (caught) {
      setError(teamErrorMessage(caught));
      setState("idle");
    }
  }
  return (
    <li className="flex min-h-11 items-center gap-3 border-t px-3 py-2 first:border-t-0">
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px]/5 font-medium">{skip.email}</span>
        <span className={cn("block text-xs/4", error ? "text-destructive" : "text-muted-foreground")}>
          {error ?? (state === "done" ? (team.emailEnabled ? "Sent again with a new link" : "Made a new link") : reason)}
        </span>
      </span>
      {open && state !== "done" && (
        <Button type="button" size="sm" variant="outline" disabled={state === "busy"} onClick={() => void resend()}>
          {state === "busy" && <Loader2 className="animate-spin" />}Resend
        </Button>
      )}
      {open?.url && state === "done" && <CopyLinkButton url={open.url} label={`Copy invite link for ${skip.email}`} variant="outline" />}
    </li>
  );
}
