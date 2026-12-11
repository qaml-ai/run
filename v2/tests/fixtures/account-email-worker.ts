// Faults and clock control stay in the test Worker. The production routes and directory use real workerd RPC.
import signupFixture, { AgentDO, SignupGuardDO, TenantDO as BaseTenant } from "./signup-policy-worker.ts";
import type { Env } from "../../worker/src/types.ts";
import type { Tenant } from "../../worker/src/tenant/context.ts";
import { issueAccountEmailToken } from "../../worker/src/tenant/account-email.ts";
import { sendWelcomeEmail } from "../../worker/src/account-email/send.ts";
import { END_SESSIONS_JOB, scheduleAccountSessionsEnd } from "../../worker/src/tenant/account-sessions.ts";
import { apiError } from "../../worker/src/lib/error-codes.ts";

type JoinFailure = "team_full" | "team_membership_limit" | "do_update_pending";

// Keep diagnostics inside the test isolate. Return only counts and a redaction verdict.
const diagnostics: string[] = [];
for (const level of ["log", "warn", "error"] as const) {
  console[level] = (...values: unknown[]) => diagnostics.push(values.map(v => typeof v === "string" ? v : JSON.stringify(v)).join(" "));
}

export { AgentDO, SignupGuardDO };
export class TenantDO extends BaseTenant {
  private old = false;
  private failRotation = false;
  private failWelcomeClaim = false;
  private joinFailure?: JoinFailure;
  failNextJoin(code: JoinFailure) { this.joinFailure = code; }
  failNextWelcomeClaim() { this.failWelcomeClaim = true; }
  override async acceptPendingInviteOnVerified(accountId: string) {
    if (this.joinFailure) {
      const code = this.joinFailure;
      this.joinFailure = undefined;
      throw apiError(code, code);
    }
    return super.acceptPendingInviteOnVerified(accountId);
  }
  setSkew(old: boolean) { this.old = old; }
  failNextRotation() { this.failRotation = true; }
  private available(method: string) {
    if (this.old) throw new Error(`RPC receiver does not implement the method "${method}"`);
  }
  override async rotateConsoleSessionKey(tenantId: string, through: number) {
    if (this.failRotation) {
      this.failRotation = false;
      throw new Error('RPC receiver does not implement the method "rotateConsoleSessionKey"');
    }
    return super.rotateConsoleSessionKey(tenantId, through);
  }
  override async accountEmailStatus(input: Parameters<BaseTenant["accountEmailStatus"]>[0]) {
    this.available("accountEmailStatus");
    return super.accountEmailStatus(input);
  }
  override async passwordChangeAccount(input: Parameters<BaseTenant["passwordChangeAccount"]>[0]) {
    this.available("passwordChangeAccount");
    return super.passwordChangeAccount(input);
  }
  override async lookupAccountEmail(email: string) {
    this.available("lookupAccountEmail");
    return super.lookupAccountEmail(email);
  }
  override async issueAccountEmailToken(input: Parameters<BaseTenant["issueAccountEmailToken"]>[0]) {
    this.available("issueAccountEmailToken");
    return super.issueAccountEmailToken(input);
  }
  override async redeemAccountVerifyToken(hash: string, binding?: Parameters<BaseTenant["redeemAccountVerifyToken"]>[1]) {
    this.available("redeemAccountVerifyToken");
    return super.redeemAccountVerifyToken(hash, binding);
  }
  override async verifyTokenAccount(hash: string) {
    this.available("verifyTokenAccount");
    return super.verifyTokenAccount(hash);
  }
  queueRotationThenDelete(accountId: string, tenantId: string) {
    scheduleAccountSessionsEnd(this as unknown as Tenant, accountId, tenantId, Date.now());
    this.ctx.storage.sql.exec("DELETE FROM console_accounts WHERE id=?", accountId);
  }
  override async checkAccountResetToken(hash: string) {
    this.available("checkAccountResetToken");
    return super.checkAccountResetToken(hash);
  }
  override async redeemAccountResetToken(input: Parameters<BaseTenant["redeemAccountResetToken"]>[0]) {
    this.available("redeemAccountResetToken");
    return super.redeemAccountResetToken(input);
  }
  override async claimWelcomeEmail(accountId: string) {
    this.available("claimWelcomeEmail");
    if (this.failWelcomeClaim) {
      this.failWelcomeClaim = false;
      throw new Error("welcome_claim_boom");
    }
    return super.claimWelcomeEmail(accountId);
  }
  markLegacyWelcome(id: string) {
    this.ctx.storage.sql.exec("UPDATE console_accounts SET welcome_email_at = 0 WHERE id = ?", id);
  }
  issueAt(input: Parameters<typeof issueAccountEmailToken>[1], now: number) {
    return issueAccountEmailToken(this as unknown as Tenant, input, now);
  }
  changeAddress(id: string, email: string) {
    this.ctx.storage.sql.exec("UPDATE console_accounts SET email = ? WHERE id = ?", email, id);
  }
  async runSessionJobs() {
    const jobs = this.alarmJobs.list().filter(job => job.fn === END_SESSIONS_JOB);
    for (const job of jobs) await this.alarmJobs.push({ ...job, time: Date.now() });
    await this.alarm();
    return { count: jobs.length, remaining: this.alarmJobs.list().filter(job => job.fn === END_SESSIONS_JOB).length };
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const path = new URL(request.url).pathname;
    const stub = (name: string) => env.TENANT_DO.getByName(name) as unknown as TenantDO;
    const directory = stub("__console_accounts__");
    if (path === "/_test/log-check") {
      const needles: string[] = await request.json();
      return Response.json({
        leaked: diagnostics.some(line => needles.some(value => line.includes(value))),
        recordedSend: diagnostics.some(line => line.includes('"event":"account_email"') && line.includes('"result":"sent"') && line.includes('"attempts":1')),
        recordedFailure: diagnostics.some(line => line.includes('"event":"account_email"') && line.includes('"result":"failed"') && line.includes('"attempts":1')),
      });
    }
    if (path === "/_test/diagnostics" && request.headers.get("x-admin-key") === env.ADMIN_SECRET) {
      return Response.json({ lines: diagnostics });
    }
    if (path === "/_test/skew") {
      await directory.setSkew(await request.json());
      return new Response(null, { status: 204 });
    }
    if (path === "/_test/fail-rotation") {
      await stub(`__console_session_key__:${await request.json<string>()}`).failNextRotation();
      return new Response(null, { status: 204 });
    }
    if (path === "/_test/session-jobs") return Response.json(await directory.runSessionJobs());
    if (path === "/_test/delete-before-rotation" && request.headers.get("x-admin-key") === env.ADMIN_SECRET) {
      const { accountId, tenantId } = await request.json<{ accountId: string; tenantId: string }>();
      await directory.queueRotationThenDelete(accountId, tenantId);
      return new Response(null, { status: 204 });
    }
    if (path === "/_test/issue-at") {
      const { input, now } = await request.json<{ input: Parameters<TenantDO["issueAt"]>[0]; now: number }>();
      return Response.json(await directory.issueAt(input, now));
    }
    if (path === "/_test/change-address") {
      const { id, email } = await request.json<{ id: string; email: string }>();
      await directory.changeAddress(id, email);
      return new Response(null, { status: 204 });
    }
    if (path === "/_test/r2" && request.method === "PUT" && request.headers.get("x-admin-key") === env.ADMIN_SECRET) {
      await env.MEDIA_BUCKET!.put(new URL(request.url).searchParams.get("key")!, await request.text());
      return new Response(null, { status: 204 });
    }
    const vars = { ...env };
    if (request.headers.has("x-test-signin-limits")) {
      Object.assign(vars, { AUTH_RATE_LIMIT_ENABLED: "true", SIGNIN_IP_LIMIT: "2", SIGNIN_ACCOUNT_LIMIT: "2" });
    }
    if (request.headers.get("x-test-teams") === "1") vars.TEAMS_ENABLED = "true";
    if (request.headers.get("x-test-welcome") === "1") vars.WELCOME_EMAIL_ENABLED = "true";
    else if (request.headers.get("x-test-welcome") === "0") delete vars.WELCOME_EMAIL_ENABLED;
    if (request.headers.get("x-test-v1-migration") === "claim") vars.V1_MIGRATION = "claim";
    if (request.headers.get("x-test-v1-index-fail") === "1") {
      vars.MEDIA_BUCKET = { get: async () => { throw new Error("v1_index_boom"); } } as unknown as Env["MEDIA_BUCKET"];
    }
    if (path === "/_test/fail-join" && request.headers.get("x-admin-key") === env.ADMIN_SECRET) {
      await directory.failNextJoin(await request.json<JoinFailure>());
      return new Response(null, { status: 204 });
    }
    if (path === "/_test/fail-welcome-claim" && request.headers.get("x-admin-key") === env.ADMIN_SECRET) {
      await directory.failNextWelcomeClaim();
      return new Response(null, { status: 204 });
    }
    if (path === "/_test/mark-legacy-welcome" && request.headers.get("x-admin-key") === env.ADMIN_SECRET) {
      const { id } = await request.json<{ id: string }>();
      await directory.markLegacyWelcome(id);
      return new Response(null, { status: 204 });
    }
    if (request.headers.has("x-test-fail-send")) vars.EMAIL_FROM = "invalid";
    if (request.headers.has("x-test-no-email")) delete vars.EMAIL_OUTBOX;
    if (path === "/_test/trigger-welcome" && request.headers.get("x-admin-key") === env.ADMIN_SECRET) {
      const { accountId, count = 1 } = await request.json<{ accountId: string; count?: number }>();
      await Promise.all(Array.from({ length: count }, () => sendWelcomeEmail(vars, accountId)));
      return new Response(null, { status: 204 });
    }

    const release = Promise.withResolvers<void>();
    const attempts: number[] = [];
    const delivery = request.headers.get("x-test-mail-delivery");
    if (delivery === "held" || delivery === "transient" || delivery === "timeout") {
      delete vars.EMAIL_OUTBOX;
      vars.EMAIL = { async send() {
        attempts.push(Date.now());
        if (delivery === "held") await release.promise;
        else if (delivery === "timeout") throw new Error("provider ack timed out");
        else if (attempts.length < 3) throw new Error("E_DELIVERY_FAILED");
        return { messageId: "test-only" };
      } };
    }
    // Drain background work after the handler answers so negative outbox assertions are deterministic.
    const pending: Promise<unknown>[] = [];
    const testCtx = Object.create(ctx) as ExecutionContext;
    testCtx.waitUntil = promise => { ctx.waitUntil(promise); pending.push(promise); };
    const response = await signupFixture.fetch(request, vars, testCtx);
    release.resolve();
    await Promise.all(pending);
    if (delivery) {
      const result = new Response(response.body, response);
      result.headers.set("x-test-attempts", JSON.stringify(attempts));
      return result;
    }
    return response;
  },
};
