import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { AgentCoreWorld, ADMIN_SECRET, createTenant } from "./helpers/agentcore-harness.ts";
import type { TenantDO } from "../worker/src/tenant-do.ts";
import { CONSOLE_ACCOUNTS_DO_NAME } from "../worker/src/tenant/shared.ts";

type Invite = { id: string; email: string; role: string; url?: string; emailStatus: string; createdAt: string; expiresAt: string };
type Batch = { invites: Invite[]; skipped: { email: string; reason: string }[] };

test("POST /v2/admin/tenants/:tenantId/team/invites invites people to a tenant with no members", async t => {
  const world = new AgentCoreWorld();
  t.after(() => world.dispose());
  const h = await world.start({ TEAMS_ENABLED: "true", PUBLIC_HOSTNAMES: "primary.example", EMAIL_OUTBOX: "memory",
    DURABLE_TASK_ENGINE: "durable_object" });
  const operator = await createTenant(h, "Operator");
  const ns = await h.mf.getDurableObjectNamespace("TENANT_DO");
  const stub = (id: string) => ns.get(ns.idFromName(id)) as unknown as TenantDO;
  const dir = stub(CONSOLE_ACCOUNTS_DO_NAME);
  const invite = (tenantId: string, body: unknown, key: string | null = ADMIN_SECRET) => h.fetch(`/v2/admin/tenants/${tenantId}/team/invites`, {
    method: "POST", body: JSON.stringify(body), headers: key ? { "X-Admin-Key": key } : {},
  });
  const code = async (r: Response) => (await r.json<{ error: { code: string } }>()).error.code;

  assert.equal((await invite(operator.tenantId, { emails: ["a@example.org"] }, null)).status, 401);
  assert.equal((await invite(operator.tenantId, { emails: ["a@example.org"] }, "wrong")).status, 401);
  const tenantKey = await h.fetch(`/v2/admin/tenants/${operator.tenantId}/team/invites`, {
    method: "POST", bearer: operator.apiKey, body: JSON.stringify({ emails: ["a@example.org"] }),
  });
  assert.equal(tenantKey.status, 401);
  const unknown = await invite("tnt_does_not_exist", { emails: ["a@example.org"] });
  assert.equal(unknown.status, 404);
  assert.equal(await code(unknown), "tenant_not_found");
  const badRole = await invite(operator.tenantId, { emails: ["a@example.org"], role: "owner" });
  assert.equal(badRole.status, 400);
  assert.equal((await invite(operator.tenantId, { emails: "a@example.org" })).status, 400);

  const roster = await (await h.fetch("/v2/team", { bearer: operator.apiKey })).json<{ members: unknown[] }>();
  assert.equal(roster.members.length, 0);
  const created = await invite(operator.tenantId, { emails: ["Guest@Example.org", "bad"], role: "admin" });
  assert.equal(created.status, 200);
  const batch = await created.json<Batch>();
  assert.deepEqual(batch.skipped, [{ email: "bad", reason: "invalid_email" }]);
  assert.equal(batch.invites.length, 1);
  const [inv] = batch.invites;
  assert.equal(inv!.role, "admin");
  assert.match(inv!.url!, /^https:\/\/primary\.example\/console\/invite\/[\w-]{43}$/);
  assert.equal(Date.parse(inv!.expiresAt) - Date.parse(inv!.createdAt), 7 * 24 * 3_600_000);

  const due = Date.now() + 10_000;
  let mail: { to: string; text?: string } | undefined;
  while (Date.now() < due && !mail) {
    const out = await (await h.fetch("/v2/admin/email/outbox", { headers: { "X-Admin-Key": ADMIN_SECRET } })).json<{ messages: { to: string; text?: string }[] }>();
    mail = out.messages.find(m => m.to === "Guest@Example.org" || m.to === "guest@example.org");
    if (!mail) await delay(25);
  }
  assert.ok(mail, "invite email landed in the outbox");

  // A verified account with its own personal tenant accepts by verified email and becomes admin, keeping its tenant.
  const personal = await createTenant(h, "Personal");
  const guest = "usr_admin_invite_guest";
  await dir.saveConsoleAccount({ accountId: guest, tenantId: personal.tenantId, name: "Guest", email: "primary@example.org",
    identityKeys: ["github:admin-invite-guest"], verifiedEmails: ["primary@example.org", "guest@example.org"] });
  const personalBefore = await dir.getMembership(personal.tenantId, guest);
  assert.ok(personalBefore, "the guest keeps a membership of their personal tenant");
  const token = new URL(inv!.url!).pathname.split("/").at(-1)!;
  const accepted = await dir.acceptVerifiedInvite(token, guest);
  await stub(operator.tenantId).applyMember(accepted);
  assert.equal((await dir.getMembership(operator.tenantId, guest))?.role, "admin");
  const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
  assert.deepEqual(plain(await dir.getMembership(personal.tenantId, guest)), plain(personalBefore));
  const teams = (await dir.listAccountTeams(guest)).map((m) => m.id).sort();
  assert.deepEqual(teams, [operator.tenantId, personal.tenantId].sort());
});
