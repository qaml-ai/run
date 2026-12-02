import type { AutoTopUp, AutoTopUpPause, Billing, SavedCard } from "@/lib/api";
import { formatDay } from "@/lib/format";

/**
 * Auto top-up and monthly cap arithmetic, computed the way the API computes it (v2 `tenant-billing.ts`), so what a
 * dialog says before the click matches what the API then does. The API's 409 `effect` stays the check.
 */

const cents = (usd: number) => Math.round(usd * 100);
/** Money the API keeps to the micro-dollar: rounding there keeps float noise out of the ceilings below. */
const micros = (usd: number) => Math.round(usd * 1e6) / 1e6;

/** The processing fee on credit bought by card: 5.5%, rounded to the cent ($50 → $2.75, $25 → $1.38). */
export const feeUsd = (amountUsd: number) => Math.round(cents(amountUsd) * 550 / 10_000) / 100;

/** What the card is charged to add `amountUsd` of credit: the amount plus the fee ($50 → $52.75). */
export const chargeUsd = (amountUsd: number) => (cents(amountUsd) + Math.round(cents(amountUsd) * 550 / 10_000)) / 100;

/** What the cap still lets the account spend that its credit doesn't already cover: cap − this month's spend − credit. */
export const capRoom = (capUsd: number, spendUsd: number, creditUsd: number) =>
  capUsd > spendUsd ? Math.max(0, micros(capUsd - spendUsd - creditUsd)) : 0;

/** A last top-up may cross spend headroom, but its full credit must fit within this month's automatic credit budget. */
export function remainingTopUps(cap: number, spend: number, balance: number, purchased: number | undefined, amount: number) {
  const room = capRoom(cap, spend, balance);
  return Math.max(0, Math.min(Math.ceil(room / amount), Math.floor((cap - (purchased ?? 0)) / amount)));
}

/** Money for a number of charges of one size, to the cent. */
export const timesUsd = (count: number, eachUsd: number) => (count * cents(eachUsd)) / 100;

export interface ChargeNow {
  topUps: number;
  /** One top-up's charge: the amount plus the fee. */
  eachUsd: number;
  totalUsd: number;
  creditAddedUsd: number;
}

/**
 * What saving these settings charges at once, if anything. Call it only for a state that would be on, not paused,
 * with a card saved: then it charges when the cap is above $0, credit is under the "below" amount and the cap still
 * has room. Top-ups chain until credit clears the "below" amount or the cap's room runs out, so it can be more than one.
 */
export function chargeNow({ creditUsd, capUsd, spendUsd, monthCreditUsd, belowUsd, amountUsd }: {
  creditUsd: number; capUsd: number; spendUsd: number; monthCreditUsd?: number; belowUsd: number; amountUsd: number;
}): ChargeNow | undefined {
  if (!(capUsd > 0) || !(amountUsd > 0)) return undefined;
  const needed = Math.ceil((belowUsd * 1e6 - Math.round(creditUsd * 1e6)) / (amountUsd * 1e6));
  const topUps = Math.min(needed, remainingTopUps(capUsd, spendUsd, creditUsd, monthCreditUsd, amountUsd));
  if (topUps <= 0) return undefined;
  const eachUsd = chargeUsd(amountUsd);
  return { topUps, eachUsd, totalUsd: timesUsd(topUps, eachUsd), creditAddedUsd: timesUsd(topUps, amountUsd) };
}

/**
 * The settings to suggest when turning auto top-up on: "below" is about a day of recent spend, rounded up to $5 and at
 * least $10 (a day to fix a declined card); "add" is the smallest of the usual amounts that covers three days, so a
 * busy account gets few, large charges. With no recent spend to go by, $10 and $25.
 */
export function suggestedSettings(perDayUsd: number | undefined) {
  if (!perDayUsd || !(perDayUsd > 0)) return { belowUsd: 10, amountUsd: 25 };
  const belowUsd = Math.min(1000, Math.max(10, Math.ceil(perDayUsd / 5) * 5));
  const amountUsd = [25, 50, 100, 250, 500, 1000].find(amount => amount >= perDayUsd * 3) ?? 1000;
  return { belowUsd, amountUsd };
}

/** Whole dollars typed into a field, or undefined: "50" is 50; "", "5.5", "-1" and "1e3" are not. */
export function wholeDollars(text: string): number | undefined {
  const trimmed = text.replace(/[ ,]/g, "");
  return /^\d+(?:\.0*)?$/.test(trimmed) ? Number(trimmed) : undefined;
}

const BRANDS: Record<string, string> = {
  visa: "Visa",
  mastercard: "Mastercard",
  amex: "American Express",
  american_express: "American Express",
  discover: "Discover",
  diners: "Diners Club",
  jcb: "JCB",
  unionpay: "UnionPay",
  cartes_bancaires: "Cartes Bancaires",
  eftpos_au: "eftpos",
  interac: "Interac",
};

/** A saved card as the console names it: "Visa •• 4242". */
export function cardName(card: SavedCard) {
  const brand = BRANDS[card.brand.toLowerCase()]
    ?? card.brand.replace(/_/g, " ").replace(/^\w/, letter => letter.toUpperCase());
  return `${brand} •• ${card.last4}`;
}

/** "08/27". */
export const cardExpiry = (card: SavedCard) => `${String(card.expMonth).padStart(2, "0")}/${String(card.expYear).slice(-2)}`;

/** A card's identity, to tell a newly saved one from the one before it. */
export const cardKey = (card: SavedCard | null | undefined) =>
  card ? `${card.brand}:${card.last4}:${card.expMonth}:${card.expYear}` : null;

/** The 1st of next month (UTC), when the monthly cap starts over: "Jan 1". */
export function nextMonthStart(now = Date.now()) {
  const date = new Date(now);
  const first = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
  return formatDay(first.toISOString().slice(0, 10));
}

/** Auto top-up when the server reports it and Stripe is switched on for the account; otherwise nothing shows. */
export const autoTopUpOf = (billing: Billing | undefined): AutoTopUp | undefined =>
  billing?.autoTopUp?.available ? billing.autoTopUp : undefined;

/** This month's spend has reached a self-serve account's cap: new runs cannot start until the 1st. */
export const capReached = (billing: Billing, spendUsd = billing.monthSpendUsd) =>
  !!billing.monthlyCapControl?.selfServe && billing.monthlyCapUsd > 0 && spendUsd !== undefined && spendUsd >= billing.monthlyCapUsd;

/** How the shell explains a pause while credit remains or after it runs out. */
export const PAUSES: Record<AutoTopUpPause, {
  /** The shell banner's sentence start, before ", and your credit is down to $8.40." */
  banner: string;
  /** After "Auto top-up is paused: " in the out-of-credit banner. */
  clause: string;
}> = {
  card_declined: { banner: "Your card was declined", clause: "your card was declined" },
  insufficient_funds: {
    banner: "Your card was declined for insufficient funds",
    clause: "your card was declined for insufficient funds",
  },
  authentication_required: {
    banner: "Your bank wants you to approve your card",
    clause: "your bank wants you to approve your card",
  },
  card_expired: { banner: "Your card has expired", clause: "your card has expired" },
  card_missing: { banner: "There's no card saved", clause: "there's no card saved" },
  needs_review: {
    banner: "camelRun support is checking your last auto top-up charge",
    clause: "camelRun support is checking your last charge",
  },
  no_cap: { banner: "There's no monthly cap", clause: "there's no monthly cap" },
};

/** Pauses that saving a card resumes (`needs_review` and `no_cap` don't). */
export const CARD_PAUSES = new Set<AutoTopUpPause>(["card_declined", "insufficient_funds", "authentication_required", "card_expired", "card_missing"]);
