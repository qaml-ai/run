import { TenantDO } from "../../worker/src/tenant-do.ts";
import { UNASSIGNED } from "../../worker/src/v3/model.ts";

export class LegacyTenant extends TenantDO {
  async migrate() {
    await this.initTenant({ tenantId: "legacy", name: "Legacy", keyId: "test", keyHash: "test", keyPrefix: "test" });
    const sql = this.ctx.storage.sql;
    // Insert as the old code did, including a session older than its slug's current definition.
    sql.exec(`INSERT INTO definitions(slug, config_json, created_at, updated_at)
      VALUES ('support', '{}', 10, 12), ('other', '{}', 10, 10)`);
    for (const [key, at, slug, features] of [
      ["legacy", 11, "support", "[]"], ["older", 9, "support", "[]"], ["tied", 10, "support", "[]"],
      ["inline", 11, null, null], ["swm_123", 11, null, null],
      // OAuth, channel and custom-key fork creates all used the same v2 upsertAgentIndex.
      ["oauth", 14, "support", null], ["ch_slack_thread_1234567890", 14, "support", null],
      ["older-fork-a1b2c3", 14, "support", "[]"], ["custom-copy", 14, "support", null],
      ["manual-fork-z1b2c3", 14, "support", null],
    ] as const) {
      sql.exec(`INSERT INTO agents_index(id, agent_key, token_hash, sealed_token, model, created_at, updated_at, definition_slug, features_json)
        VALUES (?1, ?1, ?1, '', 'mock/default', ?2, ?2, ?3, ?4)`, key, at, slug, features);
    }
    const restart = () => { (this as unknown as { schemaReady: boolean }).schemaReady = false; };
    restart();
    const agents = await this.listV3Agents();
    const snapshot = await this.getDefinition("support", true);
    const entry = (key: string) => ({
      id: key, key, tokenHash: key, sealedToken: "", model: "mock/default", repoId: null,
      branch: "refs/heads/main", definitionSlug: "support",
    });
    // A binding read with the config is independent proof and survives deletion and restart.
    await this.upsertAgentIndex({ ...entry("bound"), system: false, binding: snapshot?.binding });
    // Simulate old code during rollback. The fork inherits its source slug after reuse.
    // A PUT changing tools populates the feature list but leaves the slug untouched.
    sql.exec(`INSERT INTO agents_index(id, agent_key, token_hash, sealed_token, model, created_at, updated_at, definition_slug)
      SELECT 'edited-copy', 'edited-copy', 'edited-copy', '', model, 14, 14, definition_slug FROM agents_index WHERE id='older'`);
    sql.exec(`UPDATE agents_index SET features_json='["app_tools"]', updated_at=15 WHERE id='edited-copy'`);
    restart();
    const before = (await this.listV3Sessions({ agent: "support", includeSystem: true })).sessions.map(s => s.id);
    await this.deleteDefinition("support");
    await this.createDefinition("support", {});
    restart();
    const after = await this.listV3Agents();
    // v2 accepts any slug, including an old id. Only the new id may address that row in v3.
    const old = agents.find(a => a.slug === "support")!.id;
    await this.createDefinition(old, {});
    const alias = (await this.listV3Agents()).find(a => a.slug === old)!;
    const saved = await this.saveV3Agent(old, {}, { id: alias.id, name: "Edited" });
    const retained = (await this.listV3Sessions({ agent: old })).sessions.map(s => s.id);
    // An old AgentDO can fork with a custom key while the upgraded tenant is live.
    await this.upsertAgentIndex(entry("old-client-copy"));
    // OAuth and channel creation may yield between reading the config and indexing the session.
    await this.upsertAgentIndex({ ...entry("snapshot"), system: false, binding: snapshot?.binding });
    await this.upsertAgentIndex({ ...entry("mismatch"), system: false, binding: snapshot?.binding, definitionSlug: "other" });
    await this.upsertAgentIndex({ ...entry("missing-proof"), system: false });
    // Reapplying the replacement definition to an existing session must not change ownership.
    const current = await this.getDefinition("support", true);
    await this.upsertAgentIndex({ ...entry("bound"), system: false, binding: current?.binding });
    await this.upsertAgentIndex({ ...entry("snapshot"), system: false, binding: current?.binding });
    restart();
    return {
      agents, after, ...await this.listV3Sessions({ includeSystem: true }),
      stale: await this.getV3Agent(old), staleDeleted: await this.deleteV3Agent(old),
      alias: await this.getV3Agent(saved.id), original: await this.getDefinition(old),
      before, retained,
      unassigned: (await this.listV3Sessions({ agent: UNASSIGNED })).sessions.map(s => s.id).sort(),
      visible: (await this.listV3Sessions({})).sessions.map(s => s.id).sort(),
      adopted: (await this.listV3Sessions({ agent: "support", includeSystem: true })).sessions.map(s => s.id),
    };
  }
}

export default {
  async fetch(_: Request, env: { TEST_TENANT: DurableObjectNamespace<LegacyTenant> }) {
    return Response.json(await env.TEST_TENANT.getByName("legacy").migrate());
  },
};
