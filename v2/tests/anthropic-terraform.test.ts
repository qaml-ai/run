/**
 * Claude Managed Agents compatibility: Anthropic's official Terraform provider (`anthropics/anthropic` 0.1.0) against
 * the facade (`/anthropic`).
 *
 * - The contract test (always runs, CI included) replays the requests the real provider made in a recorded run
 *   (`fixtures/anthropic-terraform-requests.json`) against a fresh Worker, in order, and requires the same statuses and
 *   the same response bodies (ids, timestamps and request ids normalized). What the provider stores in state and
 *   compares for drift is in those bodies, so a facade change that would make a plan show drift fails here.
 * - The e2e (opt-in: `CAMELRUN_TERRAFORM_E2E=1`) runs the real Terraform 1.17.2 and provider binaries (downloaded once
 *   and checked by SHA-256, `terraform/harness.ts`) through plan, apply, refresh, a second apply, out-of-band drift,
 *   an update, data sources and destroy. With `CAMELRUN_TERRAFORM_RECORD=1` it rewrites the fixture.
 *
 *   CAMELRUN_TERRAFORM_E2E=1 scripts/sprite-test --dir v2 --env CAMELRUN_TERRAFORM_E2E=1 -- \
 *     node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/anthropic-terraform.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ADMIN_SECRET,
  managedAgentsConfig,
  PROVIDER_VERSION,
  recordingProxy,
  startWorker,
  TERRAFORM_VERSION,
  terraformDir,
  terraformTools,
  type Recorded,
} from "./terraform/harness.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/anthropic-terraform-requests.json", import.meta.url));
type Fixture = { provider: string; terraform: string; userAgents: string[]; requests: Recorded[] };

const auth = (key: string) => ({ authorization: `Bearer ${key}` });

async function identity(origin: string, key: string): Promise<{ org: string; workspace: string }> {
  const me = (await (await fetch(`${origin}/v2/me`, { headers: auth(key) })).json()) as Record<string, string>;
  return { org: me.anthropicOrganizationId!, workspace: me.anthropicWorkspaceId! };
}

// ---- Replay ----

/** Ids the facade mints (and organization UUIDs): mapped from the recording to the replay's. */
const ID_SRC = "(?:(?:agent|env|vlt|vcrd|skill|skver|memstore|mem|memver|depl|deplrun|sesn|wrkspc)_[A-Za-z0-9_]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})";
const ID = new RegExp(`^${ID_SRC}$`);
const IDS_IN_TEXT = new RegExp(ID_SRC, "g");
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Pairs every id in `recorded` with the id at the same place in `live`. */
function learnIds(recorded: unknown, live: unknown, ids: Map<string, string>): void {
  if (typeof recorded === "string" && typeof live === "string") {
    if (ID.test(recorded) && ID.test(live) && !ids.has(recorded)) ids.set(recorded, live);
    return;
  }
  if (Array.isArray(recorded) && Array.isArray(live)) {
    recorded.forEach((r, i) => learnIds(r, live[i], ids));
    return;
  }
  if (recorded && live && typeof recorded === "object" && typeof live === "object") {
    for (const [k, v] of Object.entries(recorded)) learnIds(v, (live as Record<string, unknown>)[k], ids);
  }
}

function mapIds(text: string, ids: Map<string, string>): string {
  let out = text;
  for (const [from, to] of ids) out = out.split(from).join(to);
  return out;
}

/** A body for comparison: ids mapped back to the recording's, times and request ids masked, `data` lists sorted by id. */
function normalize(value: unknown, back: Map<string, string>): unknown {
  if (typeof value === "string") {
    if (TIME.test(value)) return "<time>";
    if (/^req_/.test(value)) return "<request_id>";
    return value.replace(IDS_IN_TEXT, (id) => back.get(id) ?? id);
  }
  if (Array.isArray(value)) {
    const items = value.map((v) => normalize(v, back));
    if (items.every((v) => v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string")) {
      items.sort((a, b) => String((a as { id: string }).id).localeCompare(String((b as { id: string }).id)));
    }
    return items;
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalize(v, back)]));
  }
  return value;
}

/** The shape of a body: its keys and value types, for a read that ran concurrently with a write in the recording. */
function shape(value: unknown): unknown {
  if (Array.isArray(value)) return value.length ? [shape(value[0])] : [];
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v)]));
  return value === null ? null : typeof value;
}

/** Recorded requests that overlapped a write: Terraform runs independent resources in parallel. */
function concurrentWithWrite(requests: Recorded[]): Set<number> {
  const writes = requests.filter((r) => r.method !== "GET");
  return new Set(requests.flatMap((r, i) => (r.method === "GET" && writes.some((w) => w.started < r.ended && r.started < w.ended) ? [i] : [])));
}

function bodyFor(rec: Recorded, ids: Map<string, string>): { body?: BodyInit; contentType?: string } {
  if (rec.body === undefined) return {};
  const multipart = (rec.body as { multipart?: Array<{ name?: string; filename?: string; text?: string }> }).multipart;
  if (multipart) {
    const form = new FormData();
    for (const part of multipart) {
      if (part.filename) form.append(part.name ?? "files[]", new File([part.text ?? ""], part.filename));
      else form.append(part.name ?? "", mapIds(part.text ?? "", ids));
    }
    return { body: form };
  }
  return { body: mapIds(JSON.stringify(rec.body), ids), contentType: rec.headers["content-type"] ?? "application/json" };
}

describe("Terraform provider anthropics/anthropic: recorded-request contract", () => {
  let w: Awaited<ReturnType<typeof startWorker>>;
  const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as Fixture;

  before(async () => {
    w = await startWorker("camelrun-anthropic-terraform-contract");
  });
  after(async () => {
    await w?.dispose();
  });

  it(`replays the ${fixture.requests.length} requests provider ${fixture.provider} made, with the same statuses and bodies`, async () => {
    assert.equal(fixture.provider, PROVIDER_VERSION);
    const ids = new Map<string, string>();
    const me = await identity(w.origin, w.tenantKey);
    // The recording's organization and workspace are this tenant's.
    const probe = fixture.requests.find((r) => r.path.startsWith("/anthropic/v1/models?"));
    assert.ok(probe, "the recording has the provider's identity probe");
    const failures: string[] = [];
    const concurrent = concurrentWithWrite(fixture.requests);
    for (const [i, rec] of fixture.requests.entries()) {
      const { body, contentType } = bodyFor(rec, ids);
      const headers: Record<string, string> = { ...auth(w.tenantKey) };
      for (const h of ["anthropic-beta", "anthropic-version"] as const) if (rec.headers[h]) headers[h] = rec.headers[h]!;
      if (contentType) headers["content-type"] = contentType;
      const res = await fetch(`${w.origin}${mapIds(rec.path, ids)}`, { method: rec.method, headers, ...(body ? { body } : {}) });
      const text = await res.text();
      const live = text && (res.headers.get("content-type") ?? "").includes("json") ? JSON.parse(text) : text || undefined;
      const where = `#${i} ${rec.method} ${rec.path.split("?")[0]}`;
      if (res.status !== rec.status) {
        failures.push(`${where}: status ${res.status}, recorded ${rec.status}: ${text.slice(0, 300)}`);
        continue;
      }
      const identityHeaders = res.headers.get("anthropic-organization-id") === me.org && res.headers.get("anthropic-workspace-id") === me.workspace;
      if (identityHeaders !== rec.identityHeaders) failures.push(`${where}: identity headers ${identityHeaders}, recorded ${rec.identityHeaders}`);
      learnIds(rec.response, live, ids);
      const back = new Map([...ids].map(([a, b]) => [b, a]));
      try {
        const [a, b] = [normalize(live, back), normalize(rec.response, new Map())];
        // A read that overlapped a write saw it or not depending on timing: only its shape is fixed.
        if (concurrent.has(i)) assert.deepEqual(shape(a), shape(b));
        else assert.deepEqual(a, b);
      } catch (err) {
        failures.push(`${where}: body differs\n${(err as Error).message.slice(0, 1500)}`);
      }
    }
    assert.deepEqual(failures, []);
  });

  it("names the organization and workspace on the identity probe, and only after the key is verified", async () => {
    const me = await identity(w.origin, w.tenantKey);
    assert.match(me.org, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.match(me.workspace, /^wrkspc_[0-9A-Za-z_]+$/);
    const ok = await fetch(`${w.origin}/anthropic/v1/models?limit=1`, { headers: auth(w.tenantKey) });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("anthropic-organization-id"), me.org);
    assert.equal(ok.headers.get("anthropic-workspace-id"), me.workspace);
    const page = (await ok.json()) as { data: Array<{ type: string; id: string }>; has_more: boolean; first_id: string; last_id: string };
    assert.equal(page.data.length, 1);
    assert.equal(page.data[0]!.type, "model");
    assert.match(page.data[0]!.id, /^claude-/);
    assert.equal(page.first_id, page.data[0]!.id);
    assert.equal(page.has_more, true);
    const next = (await (await fetch(`${w.origin}/anthropic/v1/models?limit=1&after_id=${page.last_id}`, { headers: auth(w.tenantKey) })).json()) as { data: Array<{ id: string }> };
    assert.notEqual(next.data[0]!.id, page.data[0]!.id);
    const one = await fetch(`${w.origin}/anthropic/v1/models/${page.data[0]!.id}`, { headers: auth(w.tenantKey) });
    assert.equal(((await one.json()) as { id: string }).id, page.data[0]!.id);
    const missing = await fetch(`${w.origin}/anthropic/v1/models/claude-nope`, { headers: auth(w.tenantKey) });
    assert.equal(missing.status, 404);
    // The organization itself (the provider's `anthropic_organization` data source).
    const org = (await (await fetch(`${w.origin}/anthropic/v1/organizations/me`, { headers: auth(w.tenantKey) })).json()) as Record<string, string>;
    assert.deepEqual(org, { id: me.org, name: "terraform", type: "organization" });
    // A bad key gets no identity.
    const bad = await fetch(`${w.origin}/anthropic/v1/models?limit=1`, { headers: auth("cr_live_not_a_real_key") });
    assert.equal(bad.status, 401);
    assert.equal(bad.headers.get("anthropic-organization-id"), null);
    // The ids are stable: the same on every request, and from a second key of the same account.
    const again = await fetch(`${w.origin}/anthropic/v1/agents`, { headers: auth(w.tenantKey) });
    assert.equal(again.headers.get("anthropic-organization-id"), me.org);
    const other = await startOther();
    assert.notEqual(other.org, me.org);
    assert.notEqual(other.workspace, me.workspace);
  });

  it("refuses the Admin API and tunnels by name, in the vendor's error shape, never as a 404", async () => {
    for (const [method, path] of [
      ["POST", "/anthropic/v1/organizations/workspaces"],
      ["GET", "/anthropic/v1/organizations/workspaces/wrkspc_x"],
      ["POST", "/anthropic/v1/organizations/service_accounts"],
      ["POST", "/anthropic/v1/organizations/webhooks"],
      ["POST", "/anthropic/v1/tunnels"],
      ["GET", "/anthropic/v1/tunnels/tunl_x"],
    ] as const) {
      const res = await fetch(`${w.origin}${path}`, { method, headers: { ...auth(w.tenantKey), "content-type": "application/json" }, ...(method === "POST" ? { body: "{}" } : {}) });
      const body = (await res.json()) as { type: string; error: { type: string; message: string }; request_id: string };
      assert.equal(res.status, 400, path);
      assert.equal(body.type, "error");
      assert.equal(body.error.type, "invalid_request_error");
      assert.match(body.error.message, /^Not supported by the camelRun Managed Agents compatibility API: (the Admin API|tunnels)/);
      assert.equal(res.headers.get("request-id"), body.request_id);
    }
    // Unauthenticated: the key is checked first.
    const anon = await fetch(`${w.origin}/anthropic/v1/tunnels`, { method: "POST" });
    assert.equal(anon.status, 401);
  });

  async function startOther() {
    const res = await fetch(`${w.origin}/v2/tenants`, {
      method: "POST",
      headers: { "x-admin-key": ADMIN_SECRET, "content-type": "application/json" },
      body: JSON.stringify({ name: "terraform-other", initialCreditsUsd: 1 }),
    });
    const key = ((await res.json()) as { apiKey: string }).apiKey;
    return identity(w.origin, key);
  }
});

// ---- The real provider ----

describe("Terraform provider anthropics/anthropic: e2e with the real binaries", { skip: process.env.CAMELRUN_TERRAFORM_E2E !== "1" && "set CAMELRUN_TERRAFORM_E2E=1 (downloads Terraform and the provider)" }, () => {
  let w: Awaited<ReturnType<typeof startWorker>>;
  let proxy: Awaited<ReturnType<typeof recordingProxy>>;
  let tools: Awaited<ReturnType<typeof terraformTools>>;
  let me: { org: string; workspace: string };
  const dirs: Array<{ cleanup: () => void }> = [];

  before(async () => {
    tools = await terraformTools();
    w = await startWorker("camelrun-anthropic-terraform-e2e");
    proxy = await recordingProxy(w.origin);
    me = await identity(w.origin, w.tenantKey);
  });
  after(async () => {
    for (const d of dirs) d.cleanup();
    await proxy?.close();
    await w?.dispose();
  });

  const tfDir = () => {
    const d = terraformDir(tools, w.tenantKey);
    dirs.push(d);
    return d;
  };
  const ok = (r: { code: number; stdout: string; stderr: string }, what: string) => {
    assert.equal(r.code, 0, `${what} failed:\n${r.stdout.slice(-4000)}\n${r.stderr.slice(-4000)}`);
    return r.stdout;
  };
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${proxy.url}/anthropic${path}`, {
      method,
      headers: { ...auth(w.tenantKey), "anthropic-beta": "managed-agents-2026-04-01", ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  it("plans, applies, refreshes, shows no drift, detects out-of-band drift, updates, reads data sources and destroys", async () => {
    const d = tfDir();
    const base = { baseUrl: `${proxy.url}/anthropic`, organizationId: me.org, workspaceId: me.workspace };
    d.write(managedAgentsConfig({ ...base, v: 1 }));
    ok(await d.tf("init", "-no-color"), "init");
    const plan = ok(await d.tf("plan", "-no-color"), "plan");
    assert.match(plan, /Plan: 10 to add, 0 to change, 0 to destroy/);
    assert.match(plan.replace(/\s+/g, " "), new RegExp(`resources in workspace ${me.workspace} of organization ${me.org}`));
    assert.match(ok(await d.tf("apply", "-auto-approve", "-no-color"), "apply"), /Apply complete! Resources: 10 added, 0 changed, 0 destroyed/);

    const state = () => {
      const byAddr = new Map<string, Record<string, unknown>>();
      for (const r of d.state().resources) byAddr.set(`${r.mode === "data" ? "data." : ""}${r.type}.${r.name}`, r.instances[0]!.attributes);
      return byAddr;
    };
    let s = state();
    const agent = s.get("anthropic_beta_agent.agent")!;
    assert.match(String(agent.id), /^agent_/);
    assert.equal(agent.version, 1);
    assert.equal(agent.archived_at, null);
    // Write-only secrets never reach state.
    const raw = JSON.stringify(d.state());
    assert.doesNotMatch(raw, /tf-bearer-token-1|tf-secret-value-1/);

    ok(await d.tf("apply", "-refresh-only", "-auto-approve", "-no-color"), "refresh");
    assert.equal((await d.tf("plan", "-detailed-exitcode", "-no-color")).code, 0, "no drift after apply");
    assert.match(ok(await d.tf("apply", "-auto-approve", "-no-color"), "second apply"), /Resources: 0 added, 0 changed, 0 destroyed/);
    assert.equal((await d.tf("plan", "-detailed-exitcode", "-no-color")).code, 0, "no drift after a second apply");

    // A change made outside Terraform shows as drift, and the next apply puts the configuration back.
    const changed = await api("POST", `/v1/agents/${agent.id}`, { version: 1, system: "Changed outside Terraform." });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    const drift = await d.tf("plan", "-detailed-exitcode", "-no-color");
    assert.equal(drift.code, 2, drift.stdout + drift.stderr);
    assert.match(drift.stdout, /~ system += "Changed outside Terraform\." -> "You are revision 1\."/);
    assert.match(drift.stdout, /Plan: 0 to add, 1 to change, 0 to destroy/);
    ok(await d.tf("apply", "-auto-approve", "-no-color"), "apply after drift");
    assert.equal((await d.tf("plan", "-detailed-exitcode", "-no-color")).code, 0, "no drift once restored");
    assert.equal((await api("GET", `/v1/agents/${agent.id}`)).body.system, "You are revision 1.");

    // Revision 2: an in-place update of every resource (both write-only secrets rotate), plus every data source.
    d.write(managedAgentsConfig({ ...base, v: 2, dataSources: true }));
    assert.match(ok(await d.tf("apply", "-auto-approve", "-no-color"), "apply v2"), /Resources: 0 added, 10 changed, 0 destroyed/);
    assert.equal((await d.tf("plan", "-detailed-exitcode", "-no-color")).code, 0, "no drift after the update");
    s = state();
    assert.equal(s.get("anthropic_beta_agent.agent")!.id, agent.id, "updated in place");
    assert.equal(s.get("anthropic_beta_agent.agent")!.version, 4);
    assert.equal(s.get("anthropic_beta_agent.agent")!.system, "You are revision 2.");
    assert.equal(s.get("data.anthropic_organization.org")!.id, me.org);
    assert.equal(s.get("data.anthropic_beta_agent.agent")!.version, 4);
    assert.match(String(s.get("anthropic_skill.skill")!.latest_version_id), /^skver_/);
    const memoryStore = String(s.get("anthropic_beta_memory_store.store")!.id);
    const environment = String(s.get("anthropic_beta_environment.env")!.id);
    const vault = String(s.get("anthropic_beta_vault.vault")!.id);
    const skill = String(s.get("anthropic_skill.skill")!.id);
    const deployment = String(s.get("anthropic_beta_deployment.deployment")!.id);
    const memory = await api("GET", `/v1/memory_stores/${memoryStore}/memories/${s.get("anthropic_beta_memory.memory")!.id}`);
    assert.equal(memory.body.content, "Re-run a failed job once (revision 2).");

    // Destroy: agents and deployments are archived, the rest deleted.
    assert.match(ok(await d.tf("destroy", "-auto-approve", "-no-color"), "destroy"), /Destroy complete! Resources: 10 destroyed/);
    assert.ok((await api("GET", `/v1/agents/${agent.id}`)).body.archived_at, "agent archived");
    assert.ok((await api("GET", `/v1/deployments/${deployment}`)).body.archived_at, "deployment archived");
    assert.equal((await api("GET", `/v1/environments/${environment}`)).status, 404);
    assert.equal((await api("GET", `/v1/vaults/${vault}`)).status, 404);
    assert.equal((await api("GET", `/v1/memory_stores/${memoryStore}`)).status, 404);
    assert.equal((await api("GET", `/v1/skills/${skill}`)).status, 404);
  });

  it("fails an unsupported resource clearly, and refuses another organization's id", async () => {
    const u = tfDir();
    u.write(`terraform {
  required_providers {
    anthropic = { source = "anthropics/anthropic", version = "${PROVIDER_VERSION}" }
  }
}
provider "anthropic" {
  base_url        = "${proxy.url}/anthropic"
  organization_id = "${me.org}"
}
resource "anthropic_workspace" "w" { name = "x" }
resource "anthropic_beta_tunnel" "t" {}
`);
    ok(await u.tf("init", "-no-color"), "init");
    const r = await u.tf("apply", "-auto-approve", "-no-color");
    assert.notEqual(r.code, 0);
    const out = (r.stdout + r.stderr).replace(/\s+/g, " ");
    assert.match(out, /with anthropic_workspace\.w.*Not supported by the camelRun Managed Agents compatibility API: the Admin API/);
    assert.match(out, /with anthropic_beta_tunnel\.t.*Not supported by the camelRun Managed Agents compatibility API: tunnels/);

    const x = tfDir();
    x.write(managedAgentsConfig({ baseUrl: `${proxy.url}/anthropic`, organizationId: "00000000-0000-4000-8000-000000000000", v: 1 }));
    ok(await x.tf("init", "-no-color"), "init");
    const wrong = await x.tf("plan", "-no-color");
    assert.notEqual(wrong.code, 0);
    assert.match(wrong.stdout + wrong.stderr, /Organization check failed/);
    assert.match((wrong.stdout + wrong.stderr).replace(/\s+/g, " "), new RegExp(`belong to organization ${me.org}`));

    if (process.env.CAMELRUN_TERRAFORM_RECORD === "1") {
      const fixture: Fixture = { provider: PROVIDER_VERSION, terraform: TERRAFORM_VERSION, userAgents: [...proxy.userAgents].filter((a) => a.startsWith("terraform-provider-")).sort(), requests: proxy.log };
      writeFileSync(FIXTURE, `${JSON.stringify(fixture, null, 2)}\n`);
    }
  });
});
