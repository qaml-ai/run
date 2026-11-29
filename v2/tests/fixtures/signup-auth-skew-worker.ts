import app, { AgentDO, SignupGuardDO, TenantDO as CurrentTenantDO } from "../../worker/src/index.ts";
import { getTenantStub } from "../../worker/src/tenant-do.ts";
import type { Env } from "../../worker/src/types.ts";
export { AgentDO, SignupGuardDO };

/** Reproduces the pre-upgrade directory: aliases are trusted and additional
 * verification metadata is ignored. The Worker must defend itself against it. */
export class LegacyTenantDO extends CurrentTenantDO {
  async lookupConsoleAccount(input: Parameters<CurrentTenantDO["lookupConsoleAccount"]>[0]): ReturnType<CurrentTenantDO["lookupConsoleAccount"]> {
    await super.lookupConsoleAccount({ identityKeys: [] }); // Initialize the real schema.
    type Row = { id: string; tenant_id: string; email: string | null; login: string | null; name: string | null; password_hash: string | null; password_salt: string | null; sealed_console_key: string | null };
    let row: Row | undefined;
    for (const key of input.identityKeys) {
      row = this.ctx.storage.sql.exec<Row>("SELECT a.* FROM console_accounts a JOIN console_identities i ON i.account_id = a.id WHERE i.identity_key = ? LIMIT 1", key).toArray()[0];
      if (row) break;
    }
    if (!row && input.email) row = this.ctx.storage.sql.exec<Row>("SELECT * FROM console_accounts WHERE email = ? LIMIT 1", input.email).toArray()[0];
    return row ? {
      id: row.id, tenantId: row.tenant_id, email: row.email, login: row.login, name: row.name,
      passwordHash: row.password_hash, passwordSalt: row.password_salt, sealedConsoleKey: row.sealed_console_key,
    } : null;
  }

  async saveConsoleAccount(input: Parameters<CurrentTenantDO["saveConsoleAccount"]>[0]): ReturnType<CurrentTenantDO["saveConsoleAccount"]> {
    if (input.identityKeys.some(key => key.startsWith("github_login:"))) throw new Error("OAuth must not write mutable aliases to an old directory");
    if (input.accountId) {
      for (const key of input.identityKeys.filter(key => key.startsWith("email:"))) {
        const owner = await this.lookupConsoleAccount({ identityKeys: [key] });
        if (owner && owner.id !== input.accountId) throw new Error("Worker must skip conflicting email keys before calling an old directory");
      }
    }
    return super.saveConsoleAccount(input);
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    if (new URL(request.url).pathname === "/_test/legacy-account") {
      const input = await request.json() as Parameters<CurrentTenantDO["lookupConsoleAccount"]>[0];
      return Response.json(await getTenantStub(env, "__console_accounts__").lookupConsoleAccount(input));
    }
    return app.fetch(request, env, ctx);
  },
};
