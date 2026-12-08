import { useEffect, useState } from "react";
import { ApiError } from "@/lib/api";

/**
 * Email verification and forgot password for password accounts (docs/design/account-email.md §4). The pages are
 * `/console/verify-email/<token>`, `/console/reset-password/<token>` (both from emails) and `/console/forgot-password`.
 */

/** `GET /console/auth/email` (signed in). */
export interface EmailStatus {
  email: string;
  method: "password" | "google" | "github";
  verified: boolean;
  /** False where email can't be sent (not configured, or the account's data is on older code): no prompt then. */
  canSend: boolean;
  /** When the newest verification link was sent (ms); null when none was. Missing from older servers. */
  sentAt?: number | null;
}

/** How long a verification link works (the server's 24 hours). */
export const VERIFY_LINK_MS = 24 * 3_600_000;

/** Whether the newest verification link may still work: sent, and less than 24 hours ago. */
export function verifyLinkOut(sentAt: number | null | undefined, now = Date.now()): boolean {
  return typeof sentAt === "number" && sentAt > 0 && now - sentAt < VERIFY_LINK_MS;
}

/** Seconds until another link can be sent (one a minute per address), from when the last one was. */
export function resendWaitFrom(sentAt: number | null | undefined, now = Date.now()): number {
  if (typeof sentAt !== "number" || sentAt <= 0) return 0;
  const left = Math.ceil((sentAt + RESEND_COOLDOWN_SECONDS * 1000 - now) / 1000);
  return Math.min(RESEND_COOLDOWN_SECONDS, Math.max(0, left));
}

/**
 * `sign_in_required`: a signup through a team invite, opened in a browser that didn't sign up. Nothing happened yet:
 * the account's password (or a reset) has to come with the link before the email counts and the team is joined.
 */
export type VerifyStatus = "verified" | "already_verified" | "expired" | "replaced" | "invalid" | "sign_in_required";

/**
 * Why a team invite didn't go through when its signup verified (the email is verified all the same): the invite ended,
 * the team or the account is at its limit, or the team service is updating (`unavailable`: the invite still waits).
 */
export type InviteError = "expired" | "revoked" | "accepted" | "not_found" | "team_full" | "team_membership_limit" | "unavailable";

/** `POST /console/auth/email/verify` `{ token }`. */
export interface VerifyAnswer {
  status: VerifyStatus;
  email?: string;
  signedIn: boolean;
  /** Signed in as the account the link was for. */
  sameAccount: boolean;
  /** A signup through a team invite, now in the team: the answer signed them in, and `next` opens it. */
  joined?: { teamId: string; teamName: string };
  /** A signup through a team invite whose invite no longer works: verified, but in no team. */
  inviteError?: InviteError | (string & {});
  /**
   * A signup through a team invite (any status, when the server says): the team and who invited them, so the page can
   * name them ("Ask Ana for a new invite", "The new link also adds you to Northwind Labs").
   */
  invite?: { teamName?: string | null; inviterName?: string | null };
  /** Where to go after a join: `/console/?joined=<teamId>`, where the console says welcome. */
  next?: string;
}

/** The longest team name a page or email shows (the team invite email's 60), and the longest inviter name (its 80). */
export const TEAM_NAME_MAX = 60;
export const INVITER_NAME_MAX = 80;

/** A name on one line, cut at a word past `max` ("Northwind Labs Platform…"), as the verification email cuts it. */
export function shortName(value: string | null | undefined, max = TEAM_NAME_MAX): string {
  const line = String(value ?? "").replace(/\s+/g, " ").trim();
  if (line.length <= max) return line;
  const head = line.slice(0, max - 1);
  const space = head.lastIndexOf(" ");
  return `${(space >= max / 2 ? head.slice(0, space) : head).replace(/[\s,;:.–-]+$/, "")}…`;
}

export type ResetLinkStatus = "expired" | "used" | "replaced" | "invalid";

/** `POST /console/auth/password/reset/check` `{ token }`. */
export type ResetCheck =
  | { status: "valid"; email: string; expiresAt: number }
  | { status: ResetLinkStatus };

export const RESET_LINK_STATUSES: readonly ResetLinkStatus[] = ["expired", "used", "replaced", "invalid"];
export const VERIFY_STATUSES: readonly VerifyStatus[] = ["verified", "already_verified", "expired", "replaced", "invalid", "sign_in_required"];

/**
 * `POST /console/auth/password/reset`: signed in (the cookie came with it, `next` says where), or, for a signup through
 * a team invite the team couldn't take yet, the password is changed but nobody is signed in (`signedIn: false`).
 */
export interface ResetAnswer {
  ok: true;
  next?: string;
  signedIn?: boolean;
  inviteError?: InviteError | (string & {});
  invite?: { teamName?: string | null; inviterName?: string | null };
}

/** The longest password the server takes (the shortest is `MIN_PASSWORD`, 8, beside the sign-up form). */
export const MAX_PASSWORD = 256;

/** How long the server sends nothing new after a send (1 a minute per account or address). */
export const RESEND_COOLDOWN_SECONDS = 60;

export type AccountEmailPage =
  | { page: "verify"; token: string }
  | { page: "reset"; token: string }
  | { page: "forgot" };

/** The account-email page a console path (relative to /console/, as `usePath` gives it) opens, if any. */
export function accountEmailPage(path: string): AccountEmailPage | undefined {
  if (path === "forgot-password") return { page: "forgot" };
  const match = /^(verify-email|reset-password)(?:\/(.*))?$/.exec(path);
  if (!match) return undefined;
  let token = match[2] ?? "";
  try {
    token = decodeURIComponent(token);
  } catch {
    // A mangled link is still a link: the server calls it invalid.
  }
  return { page: match[1] === "verify-email" ? "verify" : "reset", token };
}

/**
 * Where to go once signed in by a reset: a console page, or an MCP/OAuth consent the server resumed. Anything else
 * (another site, a protocol-relative URL) goes to the console.
 */
export function safeNext(next: string | undefined): string {
  if (!next || /[\s\\]/.test(next) || next.startsWith("//")) return "/console/";
  if (next === "/console" || next.startsWith("/console/") || next.startsWith("/oauth/authorize?")) return next;
  return "/console/";
}

/** The page's own `?next=`, if any (the server checks it again). */
export function nextParam(): string | undefined {
  return new URLSearchParams(location.search).get("next") || undefined;
}

/** Whether `next` stays in the console (so the console can say what happened) or leaves it (an app's consent). */
export const staysInConsole = (next: string) => next === "/console" || next.startsWith("/console/");

/** Seconds until a rate limit lifts, when the server said; otherwise undefined. */
export function retryAfterOf(error: unknown): number | undefined {
  return error instanceof ApiError && error.status === 429 ? error.retryAfter : undefined;
}

/** "45 seconds", "a minute", "4 minutes", "2 hours": how long to wait, rounded up the way people say it. */
export function waitWords(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return "a few minutes";
  if (seconds < 60) return `${Math.ceil(seconds)} second${Math.ceil(seconds) === 1 ? "" : "s"}`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes === 1) return "a minute";
  if (minutes < 90) return `${minutes} minutes`;
  const hours = Math.ceil(minutes / 60);
  return `${hours} hours`;
}

/** A button that waits: "Send again in 42s", "Try again in 4 min"; the verb alone once the wait is over. */
export function countdownLabel(verb: string, seconds: number): string {
  if (seconds <= 0) return verb;
  return seconds <= 60 ? `${verb} in ${seconds}s` : `${verb} in ${Math.ceil(seconds / 60)} min`;
}

/**
 * A countdown in whole seconds: `start(60)` counts down to 0 once a second. Used for "Send again in 42 seconds" after a
 * send or a 429, so the button waits as long as the server will.
 */
export function useCountdown() {
  const [until, setUntil] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (until <= Date.now()) return;
    const timer = setInterval(() => {
      const at = Date.now();
      setNow(at);
      if (at >= until) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [until]);
  const left = Math.max(0, Math.ceil((until - now) / 1000));
  return {
    left,
    start: (seconds: number) => {
      const at = Date.now();
      setNow(at);
      setUntil(at + seconds * 1000);
    },
  };
}

/** The reset page tells the console, once, that the person was just signed in by a new password. */
const PASSWORD_CHANGED = "camelrun:password-changed";

export function rememberPasswordChanged() {
  try {
    sessionStorage.setItem(PASSWORD_CHANGED, String(Date.now()));
  } catch {
    // Blocked storage: the console just doesn't say it.
  }
}

/** True once per reset (within 10 minutes of it), then never again. */
export function takePasswordChanged(now = Date.now()): boolean {
  try {
    const at = Number(sessionStorage.getItem(PASSWORD_CHANGED));
    sessionStorage.removeItem(PASSWORD_CHANGED);
    return Number.isFinite(at) && at > 0 && now - at < 10 * 60_000;
  } catch {
    return false;
  }
}

/** The address someone typed on sign-in, carried to Forgot password in memory (never in the URL). */
let carriedEmail = "";

export function carryEmail(email: string) {
  carriedEmail = email.trim();
}

export function takeCarriedEmail(): string {
  const email = carriedEmail;
  carriedEmail = "";
  return email;
}
