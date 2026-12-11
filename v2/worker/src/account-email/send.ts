import { publicHostnames } from "../../../shared/public-hosts.ts";
import { emailConfigured, sendEmail, type EmailMessage } from "../email/index.ts";
import { renderPasswordResetOAuthEmail } from "../email/templates/password-reset-oauth.ts";
import { renderPasswordResetEmail } from "../email/templates/password-reset.ts";
import { renderVerifyEmail } from "../email/templates/verify-email.ts";
import { welcomeEmailMessage } from "../email/templates/welcome.ts";
import { apiError, logEvent, retry, withTimeout } from "../lib/reliable.ts";
import { getTenantStub, isMissingRpcMethod } from "../tenant-rpc.ts";
import { CONSOLE_ACCOUNTS_DO_NAME } from "../tenant/shared.ts";
import type { Env } from "../types.ts";
import { limitEmailRequest, takeEmailCapacity, takeWelcomeEmailCapacity } from "./limits.ts";
import { pendingInviteFor } from "./teams.ts";
import { newEmailToken, type EmailPurpose } from "./tokens.ts";

export function directory(env: Env) {
  return getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME);
}

type Purpose = EmailPurpose | "reset_oauth" | "welcome";

function linkOrigin(env: Env, hostname: string) {
  const hosts = publicHostnames(env);
  const host = hosts.includes(hostname.toLowerCase()) ? hostname.toLowerCase() : hosts[0];
  if (!host) throw apiError("account_email_unavailable", "missing_public_hostname");
  return `https://${host}`;
}

type LinkRequest = { email: string } & (
  { purpose: "verify"; accountId?: string; teamName?: string } | { purpose: "reset"; accountId: string; next?: string }
);

export async function prepareEmailLink(env: Env, hostname: string, request: LinkRequest) {
  const { email, purpose } = request;
  if (!emailConfigured(env)) return null;
  const origin = linkOrigin(env, hostname);
  const { token, hash } = await newEmailToken();
  const issued = await directory(env).issueAccountEmailToken({
    accountId: request.accountId, purpose, email, hash, includeAccountId: !request.accountId,
  });
  if (issued === null) return null;
  const expiresAt = typeof issued === "number" ? issued : issued.expiresAt;
  const accountId = typeof issued === "number" ? request.accountId : issued.accountId;
  const verify = purpose === "verify";
  const query = request.purpose === "reset" && request.next ? `?next=${encodeURIComponent(request.next)}` : "";
  const url = `${origin}/console/${verify ? "verify-email" : "reset-password"}/${token}${query}`;
  return async () => {
    const invite = verify && accountId ? await pendingInviteFor(env, accountId) : null;
    const content = request.purpose === "verify"
      ? renderVerifyEmail({ email, url, expiresAt, teamName: request.teamName, ...invite })
      : renderPasswordResetEmail({ email, url, expiresAt });
    return { to: email, tag: `account_${purpose}`, ...content };
  };
}

export async function deliverAccountEmail(env: Env, purpose: Purpose, message: EmailMessage) {
  const start = Date.now();
  let attempts = 0;
  let result = "failed";
  const welcome = purpose === "welcome";
  const transient = new Error("email_delivery_retryable");
  try {
    await withTimeout(signal => retry(async () => {
      if (!await (welcome ? takeWelcomeEmailCapacity(env) : takeEmailCapacity(env))) { result = "capped"; return; }
      signal.throwIfAborted();
      attempts++;
      const sent = await sendEmail(env, message, { signal });
      result = sent.status;
      if (!welcome && sent.status === "failed" && sent.retryable) throw transient;
    }, {
      attempts: welcome ? 1 : 3,
      baseMs: 1000, factor: 3, maxMs: 3000, jitter: false,
      retryOn: e => e === transient, signal, label: "account_email",
    }), 20_000, "account_email");
  } catch {
    result = "failed";
  } finally {
    logEvent("account_email", { purpose, result, attempts, latencyMs: Date.now() - start });
  }
}

// Background errors must never reach signup or disclose the address, token or provider diagnostic.
export function queueAccountEmail(ctx: Pick<ExecutionContext, "waitUntil">, purpose: Purpose, work: () => Promise<void>) {
  const start = Date.now();
  ctx.waitUntil(work().catch(error => {
    logEvent("account_email", { purpose, attempts: 0, result: isMissingRpcMethod(error) ? "upgrade_pending" : "failed", latencyMs: Date.now() - start });
  }));
}

export function queueSignupVerification(ctx: Pick<ExecutionContext, "waitUntil">, env: Env, hostname: string, accountId: string, email: string, teamName?: string) {
  if (!emailConfigured(env)) return;
  queueAccountEmail(ctx, "verify", async () => {
    await limitEmailRequest(env, "verify", email);
    const render = await prepareEmailLink(env, hostname, { accountId, email, purpose: "verify", teamName });
    if (render) await deliverAccountEmail(env, "verify", await render());
  });
}

export function welcomeEmailEnabled(env: Pick<Env, "WELCOME_EMAIL_ENABLED">): boolean {
  return env.WELCOME_EMAIL_ENABLED === "true";
}

export async function sendWelcomeEmail(env: Env, accountId: string) {
  if (!welcomeEmailEnabled(env) || !emailConfigured(env)) return;
  const claim = await withTimeout(() => directory(env).claimWelcomeEmail(accountId), 5_000, "claim_welcome_email");
  if (!claim.claimed || !claim.email) return;
  await deliverAccountEmail(env, "welcome", welcomeEmailMessage(claim.email));
}

export function queueWelcomeEmail(
  ctx: Pick<ExecutionContext, "waitUntil">,
  env: Env,
  accountId: string,
  shouldSend?: () => Promise<boolean>,
) {
  if (!welcomeEmailEnabled(env) || !emailConfigured(env)) return;
  queueAccountEmail(ctx, "welcome", async () => {
    if (shouldSend && !await shouldSend()) return;
    await sendWelcomeEmail(env, accountId);
  });
}

export async function sendForgotEmail(env: Env, hostname: string, email: string, next?: string) {
  if (!emailConfigured(env)) return;
  const lookup = await directory(env).lookupAccountEmail(email);
  if (lookup.kind === "password") {
    const render = await prepareEmailLink(env, hostname, { accountId: lookup.accountId, email, purpose: "reset", next });
    if (render) await deliverAccountEmail(env, "reset", await render());
  } else if (lookup.kind === "oauth") {
    const signInUrl = `${linkOrigin(env, hostname)}/console/sign-in`;
    const content = renderPasswordResetOAuthEmail({ email, signInUrl, providers: lookup.providers });
    await deliverAccountEmail(env, "reset_oauth", { to: email, tag: "account_reset_oauth", ...content });
  }
}
