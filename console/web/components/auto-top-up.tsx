import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { CircleCheck, TriangleAlert } from "lucide-react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button, buttonVariants } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { ErrorAlert } from "@/components/common";
import { InfoTip } from "@/components/info-tip";
import { SettingsRow, SettingsRows, SettingsSection } from "@/components/settings-section";
import { api, type AutoTopUp, type AutoTopUpOffReason, type Billing } from "@/lib/api";
import { revealFirstInvalid } from "@/lib/focus";
import { formatUsd } from "@/lib/format";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";

const SUPPORT = "support@camelai.com";
const LINK = "text-foreground decoration-foreground/30 hover:decoration-foreground underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

/** Why it's off, finishing "Off: …". Turned off by hand says nothing more than "Off". */
const REASONS: Record<Exclude<AutoTopUpOffReason, "turned_off">, string> = {
  declined: "your card was declined",
  authentication_required: "your bank wants to approve each charge itself, so this card can't be charged automatically",
  expired_card: "your card has expired",
  charge_failed: "the charge didn't go through",
  unconfirmed: "we couldn't confirm the last charge",
  card_removed: "the card was removed",
  cap_removed: "it needs a monthly cap",
  refunded: "a top-up was refunded",
  suspended: "the account was suspended",
  disputed: "a charge was disputed",
};

/** What to do next, after the reason. A card that can't be charged again needs replacing, so there's no retry. */
const NEXT: Partial<Record<AutoTopUpOffReason, { text: string; retry: boolean }>> = {
  declined: { text: "Try again, or replace the card.", retry: true },
  authentication_required: { text: "Replace the card to turn it back on.", retry: false },
  expired_card: { text: "Replace it to turn it back on.", retry: false },
  charge_failed: { text: "", retry: true },
  refunded: { text: "", retry: true },
  suspended: { text: "", retry: true },
  disputed: { text: "", retry: true },
};

/** The reasons that need someone to look: these show the shell's notice until it's turned on again or kept off. */
const FAILURES: AutoTopUpOffReason[] = ["declined", "authentication_required", "expired_card", "charge_failed", "unconfirmed", "disputed"];

export const offForFailure = (state?: AutoTopUp) =>
  !!state && !state.enabled && !!state.offReason && FAILURES.includes(state.offReason);

const reasonText = (reason: AutoTopUpOffReason | null) =>
  reason && reason !== "turned_off" ? REASONS[reason] : undefined;

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** What a top-up charges: the credit plus the 5.5% processing fee, as when you add credit by hand. */
export function topUpCharge(amountUsd: number) {
  const cents = Math.round(amountUsd * 100);
  const fee = Math.round(cents * 550 / 10_000) / 100;
  return { fee, total: Math.round(cents + fee * 100) / 100 };
}

const BRANDS: Record<string, string> = {
  visa: "Visa", mastercard: "Mastercard", amex: "American Express", discover: "Discover", diners: "Diners Club",
  jcb: "JCB", unionpay: "UnionPay", cartes_bancaires: "Cartes Bancaires", eftpos_au: "eftpos", link: "Link",
};

function CardName({ card }: { card: NonNullable<AutoTopUp["card"]> }) {
  const brand = BRANDS[card.brand] ?? (card.brand && card.brand !== "unknown" ? capitalized(card.brand) : "Card");
  return <>{brand} ending in <span className="font-mono tabular-nums">{card.last4}</span></>;
}

/** Dollars and cents from a field, or NaN. */
const dollars = (value: string) => (/^\d+(\.\d{1,2})?$/.test(value.trim()) ? Number(value.trim()) : Number.NaN);
const fieldValue = (usd: number) => (Number.isInteger(usd) ? String(usd) : usd.toFixed(2));

function TopUpDialog({ state, balanceUsd, onClose, onSaved }: {
  state: AutoTopUp;
  balanceUsd: number;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [threshold, setThreshold] = useState(fieldValue(state.thresholdUsd));
  const [amount, setAmount] = useState(fieldValue(state.amountUsd));
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const below = dollars(threshold);
  const add = dollars(amount);
  const thresholdError = !(below >= 1 && below <= 1000) ? "Enter an amount from $1 to $1,000." : undefined;
  const amountError = !(add >= 5 && add <= 1000)
    ? "Enter an amount from $5 to $1,000."
    : !thresholdError && add < below ? "Add at least as much as the amount above." : undefined;
  const valid = !thresholdError && !amountError;
  const charge = valid ? topUpCharge(add) : undefined;
  // A higher line while it's on, with credit already under it, charges at the agents' next use: say so before Save.
  const chargesSoon = valid && state.enabled && !state.locked && !state.capReached && !!state.card && balanceUsd < below;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setChecked(true);
    if (!valid) {
      revealFirstInvalid(event.currentTarget);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      await api("/v2/billing/auto-top-up", { method: "PATCH", body: { thresholdUsd: below, amountUsd: add } });
      onSaved();
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent mobile="sheet">
        <form onSubmit={submit} noValidate className="grid gap-5">
          <DialogHeader>
            <DialogTitle>Change top-up</DialogTitle>
            <DialogDescription>When to add credit, and how much each time.</DialogDescription>
          </DialogHeader>
          <ErrorAlert error={error} title="Not saved" className="mb-0" />
          <div className="grid gap-2">
            <Label htmlFor="top-up-threshold">When credit falls below (USD)</Label>
            <Input id="top-up-threshold" className="font-mono" inputMode="decimal" autoComplete="off" disabled={busy} value={threshold}
              aria-invalid={checked && thresholdError ? true : undefined}
              onChange={event => setThreshold(event.target.value.replace(/[^0-9.]/g, ""))} />
            {checked && thresholdError
              ? <p role="alert" className="text-destructive text-xs/4">{thresholdError}</p>
              : <p className="text-muted-foreground text-xs/4">From $1 to $1,000.</p>}
          </div>
          <div className="grid gap-2">
            <Label htmlFor="top-up-amount">Add (USD)</Label>
            <Input id="top-up-amount" className="font-mono" inputMode="decimal" autoComplete="off" disabled={busy} value={amount}
              aria-invalid={checked && amountError ? true : undefined}
              onChange={event => setAmount(event.target.value.replace(/[^0-9.]/g, ""))} />
            {checked && amountError
              ? <p role="alert" className="text-destructive text-xs/4">{amountError}</p>
              : <p className="text-muted-foreground text-xs/4">From $5 to $1,000, and at least the first amount.</p>}
          </div>
          {charge && (
            <dl className="bg-muted grid grid-cols-[1fr_auto] gap-y-1 border p-3 text-[13px]/5 tabular-nums">
              <dt>Credit</dt><dd className="pl-4 text-right font-mono">{formatUsd(add)}</dd>
              <dt className="text-muted-foreground">Processing fee (5.5%)</dt><dd className="text-muted-foreground pl-4 text-right font-mono">{formatUsd(charge.fee)}</dd>
              <dt className="mt-1 border-t pt-2 font-medium">Each top-up charges</dt><dd className="mt-1 border-t pt-2 pl-4 text-right font-mono font-medium">{formatUsd(charge.total)}</dd>
            </dl>
          )}
          {chargesSoon && charge && (
            <p role="status" className="text-[13px]/5">
              Your credit, <span className="font-mono tabular-nums">{formatUsd(balanceUsd)}</span>, is already below{" "}
              <span className="font-mono tabular-nums">{formatUsd(below)}</span>, so your card is charged{" "}
              <span className="font-mono tabular-nums">{formatUsd(charge.total)}</span> the next time your agents use credit.
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={busy}>Save</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Asked only when turning on charges at once: credit is already under the line. */
function TurnOnDialog({ state, balanceUsd, open, onOpenChange, onConfirm }: {
  state: AutoTopUp;
  balanceUsd: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}) {
  const charge = topUpCharge(state.amountUsd);
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Turn on and charge {formatUsd(charge.total)} now?</AlertDialogTitle>
          <AlertDialogDescription>
            Your credit, <span className="font-mono tabular-nums">{formatUsd(balanceUsd)}</span>, is already below{" "}
            <span className="font-mono tabular-nums">{formatUsd(state.thresholdUsd)}</span>. Turning it on charges{" "}
            {state.card ? <CardName card={state.card} /> : "your card"} right away:{" "}
            <span className="font-mono tabular-nums">{formatUsd(state.amountUsd)}</span> of credit and the{" "}
            <span className="font-mono tabular-nums">{formatUsd(charge.fee)}</span> processing fee.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>Turn on and charge {formatUsd(charge.total)}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function RemoveCardDialog({ card, open, onOpenChange, onConfirm }: {
  card: NonNullable<AutoTopUp["card"]>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove this card?</AlertDialogTitle>
          <AlertDialogDescription>
            <CardName card={card} /> won't be charged again, and auto top-up turns off. Your credit stays as it is.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={onConfirm}>Remove card</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/**
 * The one card return in flight, kept outside the component: a remount (StrictMode, leaving and coming back) still shows
 * its result, and the session is never sent twice. The mount that shows the result clears it.
 */
let cardReturn: { sessionId: string; result: Promise<AutoTopUp> } | undefined;
/** Sessions already sent: Stripe's page can send the browser back to the same return URL. */
const sent = new Set<string>();

/** Back from Stripe's card page: `?card=saved&session_id=…` saves the card; `?card=cancelled` just goes away. */
function useCardReturn(onDone: () => void) {
  const [saved, setSaved] = useState<AutoTopUp["card"]>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    const url = new URL(window.location.href);
    const result = url.searchParams.get("card");
    if (result) {
      const sessionId = url.searchParams.get("session_id");
      url.searchParams.delete("card");
      url.searchParams.delete("session_id");
      window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
      if (result === "saved" && sessionId && !sent.has(sessionId)) {
        sent.add(sessionId);
        cardReturn = { sessionId, result: api<AutoTopUp>("/v2/billing/auto-top-up/card/complete", { body: { sessionId } }) };
      }
    }
    const current = cardReturn;
    if (!current) return;
    let live = true;
    current.result.then(
      state => { if (!live) return; cardReturn = undefined; setSaved(state.card); onDone(); },
      (caught: unknown) => { if (!live) return; cardReturn = undefined; setError(caught instanceof Error ? caught.message : String(caught)); },
    );
    return () => { live = false; };
  }, [onDone]);
  return { saved, error, dismiss: () => { setSaved(undefined); setError(undefined); } };
}

/** Settings › Billing's Auto top-up section. The caller renders it only when `/v2/billing` reports `autoTopUp`. */
export function AutoTopUpSection({ state, billing, reload, canChange = true }: {
  state: AutoTopUp;
  billing: Billing;
  reload: () => void;
  /** False for a team's members: they see how auto top-up is set, and admins change it. */
  canChange?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [editing, setEditing] = useState(false);
  const [confirmingOn, setConfirmingOn] = useState(false);
  const [removing, setRemoving] = useState(false);
  const back = useCardReturn(reload);
  const balance = billing.balanceUsd;
  const noCap = billing.monthlyCapUsd <= 0;
  const unconfirmed = state.pending === "unconfirmed";
  // Turning on needs a card, no lock, a cap, and the last charge settled; the API says the same with a 409.
  const canTurnOn = !!state.card && !state.locked && !noCap && !unconfirmed;
  const failed = offForFailure(state);

  async function run(work: () => Promise<unknown>) {
    setBusy(true);
    setError(undefined);
    try {
      await work();
      reload();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  const patch = (body: Record<string, unknown>) => run(() => api("/v2/billing/auto-top-up", { method: "PATCH", body }));
  // At the cap it waits, so turning on charges nothing yet.
  const capHit = !noCap && (billing.monthSpendUsd ?? 0) >= billing.monthlyCapUsd;
  const turnOn = () => {
    if (balance < state.thresholdUsd && !capHit) setConfirmingOn(true);
    // The revision on screen goes with it: if anything changed since (another tab, a turn-off), the API refuses.
    else void patch({ enabled: true, revision: state.revision });
  };
  const addCard = () => run(async () => {
    const { url } = await api<{ url: string }>("/v2/billing/auto-top-up/card", { body: {} });
    window.location.assign(url);
  });

  const reason = reasonText(state.offReason);
  let status: ReactNode;
  let control: ReactNode = (
    <Switch
      aria-label="Auto top-up"
      checked={state.enabled}
      disabled={busy || (!state.enabled && !canTurnOn)}
      onCheckedChange={checked => { if (checked) turnOn(); else void patch({ enabled: false }); }}
    />
  );
  if (state.enabled && state.capReached) {
    status = (
      <span className="inline-flex items-center gap-1">
        Not charging: monthly cap reached
        <InfoTip label="About the monthly cap">
          This month's spend reached your monthly cap, so auto top-up waits. It charges again from the 1st of next month.
        </InfoTip>
      </span>
    );
  } else if (state.enabled) {
    status = "On";
  } else if (state.locked) {
    status = <>Off: {REASONS.disputed}. To turn it back on, email <a href={`mailto:${SUPPORT}`} className={LINK}>{SUPPORT}</a>.</>;
    control = null;
  } else if (unconfirmed) {
    status = "Off: we're checking with Stripe whether the last charge went through. If it did, its credit is added automatically.";
    control = null;
  } else if (noCap) {
    status = billing.monthlyCapControl?.selfServe
      ? <>Off: {REASONS.cap_removed}. Set one under Spending above.</>
      : <>Off: {REASONS.cap_removed}. To set one, email <a href={`mailto:${SUPPORT}`} className={LINK}>{SUPPORT}</a>.</>;
    control = null;
  } else if (!state.card) {
    status = reason ? `Off: ${reason}. Add a card to turn it on.` : "Off. Add a card to turn it on.";
  } else if (reason) {
    const next = state.offReason ? NEXT[state.offReason] : undefined;
    status = `Off: ${reason}.${next?.text ? ` ${next.text}` : ""}`;
    control = next?.retry === false ? null : <Button variant="outline" disabled={busy} onClick={turnOn}>Turn on again</Button>;
  } else {
    status = "Off";
  }
  // A member sees whether it's on and what it does; the card and the fee are the admins' business.
  if (!canChange) {
    return (
      <SettingsSection title="Auto top-up" description="When credit runs low, the team's saved card can add more. Admins set it up.">
        <SettingsRows>
          <SettingsRow label="Status">
            <span className="text-foreground">
              {state.enabled ? (
                <>
                  On: adds <span className="font-mono tabular-nums">{formatUsd(state.amountUsd)}</span> when credit falls below{" "}
                  <span className="font-mono tabular-nums">{formatUsd(state.thresholdUsd)}</span>
                </>
              ) : "Off"}
            </span>
          </SettingsRow>
        </SettingsRows>
      </SettingsSection>
    );
  }

  return (
    <SettingsSection
      title="Auto top-up"
      description="When your credit falls below an amount you choose, we charge your saved card to add more."
    >
      {back.saved && (
        <Alert role="status" className="mb-0">
          <CircleCheck />
          <AlertTitle>Card saved</AlertTitle>
          <AlertDescription>
            <span><CardName card={back.saved} /> is the card for auto top-up.{!state.enabled && " Turn it on when you're ready."}</span>
          </AlertDescription>
          <AlertAction><Button size="sm" variant="ghost" onClick={back.dismiss}>Dismiss</Button></AlertAction>
        </Alert>
      )}
      <ErrorAlert error={back.error} title="Card not saved" className="mb-0" />
      <ErrorAlert error={error} title="That didn't work" className="mb-0" />
      <SettingsRows>
        <SettingsRow label="Status" action={!!control}>
          {/* Values read in ink; a row action would otherwise mute its sentence. */}
          <span>
            <span className="text-foreground">
              {failed && <TriangleAlert aria-hidden="true" className="text-destructive mr-1.5 inline size-4 -translate-y-px" />}
              {status}
            </span>
          </span>
          {control}
        </SettingsRow>
        <SettingsRow label="Card" action={canChange}>
          <span>{state.card ? <span className="text-foreground"><CardName card={state.card} /></span> : "No card saved"}</span>
          {!canChange ? null : state.card ? (
            <div className="flex gap-2">
              <Button variant="outline" disabled={busy} onClick={() => void addCard()}>Replace</Button>
              <Button variant="outline" disabled={busy} onClick={() => setRemoving(true)}>Remove</Button>
            </div>
          ) : (
            <Button variant="outline" disabled={busy} onClick={() => void addCard()}>Add card</Button>
          )}
        </SettingsRow>
        <SettingsRow
          label={<>
            Top-up
            <InfoTip label="About top-ups">
              Each top-up adds this much credit and charges it with the 5.5% processing fee, as when you add credit
              yourself. It stops for the month once your spend reaches your{" "}
              <span className="font-mono tabular-nums">{formatUsd(billing.monthlyCapUsd)}</span> monthly cap.
            </InfoTip>
          </>}
          action={canChange}
        >
          <span>
            <span className="text-foreground block">
              Add <span className="font-mono tabular-nums">{formatUsd(state.amountUsd)}</span> when credit falls below{" "}
              <span className="font-mono tabular-nums">{formatUsd(state.thresholdUsd)}</span>
            </span>
            <span className="text-muted-foreground block">
              Charges <span className="font-mono tabular-nums">{formatUsd(topUpCharge(state.amountUsd).total)}</span> each time,
              with the processing fee
            </span>
          </span>
          {canChange && <Button variant="outline" disabled={busy} onClick={() => setEditing(true)}>Change</Button>}
        </SettingsRow>
      </SettingsRows>
      {editing && <TopUpDialog state={state} balanceUsd={balance} onClose={() => setEditing(false)} onSaved={reload} />}
      <TurnOnDialog state={state} balanceUsd={balance} open={confirmingOn} onOpenChange={setConfirmingOn}
        onConfirm={() => void patch({ enabled: true, revision: state.revision })} />
      {state.card && (
        <RemoveCardDialog card={state.card} open={removing} onOpenChange={setRemoving}
          onConfirm={() => void run(() => api("/v2/billing/auto-top-up/card", { method: "DELETE" }))} />
      )}
    </SettingsSection>
  );
}

/**
 * The shell's notice while auto top-up is off for a failure (a decline, a charge it couldn't confirm, a dispute), at the
 * top of the page's column like the credit notice. Billing hides it: its Auto top-up section says the same. "Keep it
 * off" turns it off on purpose, which ends the notice.
 */
export function AutoTopUpAlert({ billing, hide, onChanged }: { billing?: Billing; hide?: boolean; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const state = billing?.autoTopUp;
  if (hide || !state || !offForFailure(state) || !state.offReason) return null;
  const reason = capitalized(REASONS[state.offReason as keyof typeof REASONS]);
  // Locked or still being checked, there's nothing to do in Billing: the notice only says so, and Dismiss ends it.
  const waiting = state.locked || state.pending === "unconfirmed";
  const text = state.locked
    ? <>{capitalized(REASONS.disputed)}. To turn it back on, email <a href={`mailto:${SUPPORT}`} className={LINK}>{SUPPORT}</a>.</>
    : state.pending === "unconfirmed"
      ? "We're checking with Stripe whether the last charge went through. If it did, its credit is added automatically."
      : state.offReason === "authentication_required"
        ? `${reason}. Replace the card in Billing.`
        : `${reason}. Credit won't be added automatically until it's back on.`;

  async function keepOff() {
    setBusy(true);
    setError(undefined);
    try {
      await api("/v2/billing/auto-top-up", { method: "PATCH", body: { enabled: false } });
      onChanged();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Alert variant="warning" className="mb-6">
      <TriangleAlert />
      <AlertTitle>Auto top-up is off</AlertTitle>
      <AlertDescription>
        <span>{text}</span>
        {error && <span className="text-destructive block">{error}</span>}
      </AlertDescription>
      <AlertAction>
        {!waiting && <Link to="settings/billing" className={cn(buttonVariants({ size: "sm" }))}>Open Billing</Link>}
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void keepOff()}>{waiting ? "Dismiss" : "Keep it off"}</Button>
      </AlertAction>
    </Alert>
  );
}
