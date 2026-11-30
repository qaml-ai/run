import runtime, { AgentDO } from "../../worker/src/index.ts";
import { CONSOLE_ACCOUNTS_DO_NAME, TenantDO as RuntimeTenantDO } from "../../worker/src/tenant-do.ts";
import type { Env } from "../../worker/src/types.ts";

export { AgentDO };

export class TenantDO extends RuntimeTenantDO {
  async scanLoginTestState() {
    const sql = this.ctx.storage.sql;
    return {
      keys: sql.exec("SELECT id, name FROM api_keys").toArray(),
      tokens: sql.exec("SELECT * FROM scan_login_tokens").toArray(),
      audit: sql.exec("SELECT account_id, ip, token_hash_prefix FROM scan_login_audit ORDER BY id").toArray(),
    };
  }

  async expireScanLoginTestToken(id: string) {
    this.ctx.storage.sql.exec("UPDATE scan_login_tokens SET expires_at = 0 WHERE id = ?1", id);
  }

  async failScanLoginTestAudit(fail: boolean) {
    this.ctx.storage.sql.exec(fail
      ? "CREATE TRIGGER fail_scan_audit BEFORE INSERT ON scan_login_audit BEGIN SELECT RAISE(ABORT, 'test'); END"
      : "DROP TRIGGER fail_scan_audit");
  }

  async addScanLoginTestOperator(tenantId: string) {
    this.ctx.storage.sql.exec(
      "INSERT INTO ops_tenants (tenant_id, kind, created_at, updated_at) VALUES (?1, 'operator', 0, 0)", tenantId,
    );
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    // Wrangler forwards to its dev listener; a service binding passes the public URL.
    url.protocol = "https:";
    url.hostname = "run.camelai.com";
    url.port = "";
    const tenantId = env.SCAN_LOGIN_USER!;
    if (url.pathname === "/_test/disabled") {
      url.pathname = "/__scan/login";
      return runtime.fetch(new Request(url, request), { ...env, SCAN_LOGIN_SECRET: undefined }, ctx);
    }
    if (url.pathname === "/_test/reserved") {
      url.pathname = "/__scan/login";
      return runtime.fetch(new Request(url, request), { ...env, APP_RUNTIME_CREDIT_TENANT_IDS: tenantId }, ctx);
    }
    // Wrangler binds the fixture's subclass under the production binding name.
    const tenants = env.TENANT_DO as unknown as DurableObjectNamespace<TenantDO>;
    const tenant = tenants.getByName(tenantId);
    if (url.pathname === "/_test/state") return Response.json(await tenant.scanLoginTestState());
    if (url.pathname === "/_test/abuse") return Response.json(await tenant.getAbuseStatus());
    if (url.pathname === "/_test/expire") {
      await tenant.expireScanLoginTestToken(url.searchParams.get("id")!);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/_test/audit") {
      await tenant.failScanLoginTestAudit(url.searchParams.get("fail") === "true");
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/_test/operator") {
      await tenants.getByName(CONSOLE_ACCOUNTS_DO_NAME).addScanLoginTestOperator(tenantId);
      return new Response(null, { status: 204 });
    }
    return runtime.fetch(new Request(url, request), env, ctx);
  },
};
