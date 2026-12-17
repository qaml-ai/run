import { TenantDO } from "../../worker/src/tenant-do.ts";

export class LegacyTenant extends TenantDO {
  async migrate() {
    await this.initTenant({ tenantId: "legacy", name: "Legacy", keyId: "test", keyHash: "test", keyPrefix: "test" });
    const sql = this.ctx.storage.sql;
    // Insert as the old code did, including a session older than its slug's current definition.
    sql.exec(`INSERT INTO definitions(slug, config_json, created_at, updated_at)
      VALUES ('support', '{}', 10, 12), ('other', '{}', 10, 10)`);
    for (const [key, at, slug] of [
      ["bound", 11, "support"], ["older", 9, "support"], ["inline", 11, null], ["swm_123", 11, null],
    ] as const) {
      sql.exec(`INSERT INTO agents_index(id, agent_key, token_hash, sealed_token, model, created_at, updated_at, definition_slug)
        VALUES (?1, ?1, ?1, '', 'mock/default', ?2, ?2, ?3)`, key, at, slug);
    }
    const restart = () => { (this as unknown as { schemaReady: boolean }).schemaReady = false; };
    restart();
    const agents = await this.listV3Agents();
    await this.deleteDefinition("support");
    await this.createDefinition("support", {});
    restart();
    const after = await this.listV3Agents();
    // v2 accepts any slug, including an old id. Only the new id may address that row in v3.
    const old = agents.find(a => a.slug === "support")!.id;
    await this.createDefinition(old, {});
    const alias = (await this.listV3Agents()).find(a => a.slug === old)!;
    const saved = await this.saveV3Agent(old, {}, { id: alias.id, name: "Edited" });
    return {
      agents, after, ...await this.listV3Sessions({ includeSystem: true }),
      stale: await this.getV3Agent(old), staleDeleted: await this.deleteV3Agent(old),
      alias: await this.getV3Agent(saved.id), original: await this.getDefinition(old),
      retained: (await this.listV3Sessions({ agent: old })).sessions.map(s => s.id),
    };
  }
}

export default {
  async fetch(_: Request, env: { TEST_TENANT: DurableObjectNamespace<LegacyTenant> }) {
    return Response.json(await env.TEST_TENANT.getByName("legacy").migrate());
  },
};
