/**
 * Native `/v2` agents' `githubRepos` (lib/github-repos.ts, the core under the Managed Agents `github_repository`
 * resources too): input validation, the upsert merge (ids and placeholders kept, tokens re-sealed, detached ids
 * reported), the bindings in the exact format older objects accept, the read-back view without tokens, and the egress
 * gateway substituting a native agent's sealed token on github.com.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  agentInstructionsWithRepos,
  agentRepoMount,
  cloneScript,
  githubBinding,
  githubUnreachable,
  refuseGitHubRepos,
  normalizeGitHubReposInput,
  planAgentGitHubRepos,
  storeGitHubToken,
  withGitHubRepoBindings,
} from "../worker/src/lib/github-repos.ts";
import { resolveEgressCredentials } from "../worker/src/compat/vaults.ts";
import { redactAgentConfigFields } from "../worker/src/lib/redact.ts";
import { normalizeEgressSecrets, substituteEgressSecrets, type EgressSecretBinding } from "../worker/src/lib/egress-secrets.ts";
import type { Env } from "../worker/src/types.ts";

const TOKEN = "ghp_NATIVEtokenValue0123456789abcdefABCD";
const TOKEN2 = "github_pat_NATIVE_rotated_0987654321";
const env = { VAULT_SECRET: "unit-vault-secret-for-native-github" } as unknown as Env;

function memoryTenant() {
  const docs = new Map<string, Record<string, unknown>>();
  return {
    docs,
    async compatPut(ns: string, id: string, doc: Record<string, unknown>, parent?: string) {
      docs.set(`${ns}/${id}`, structuredClone({ ...doc, parent }));
      return { createdAt: 0, updatedAt: 0, written: true };
    },
    async compatGetMany(ns: string, ids: string[]) {
      return ids.map((id) => docs.get(`${ns}/${id}`) ?? null);
    },
  };
}

describe("githubRepos input", () => {
  it("validates with the v2 field names, defaults mountPath, and refuses overlaps and bad shapes", () => {
    const out = normalizeGitHubReposInput([{ url: "https://github.com/acme/app", token: TOKEN }, { url: "https://github.com/acme/lib", mountPath: "/workspace/vendor/lib", checkout: { type: "branch", name: "main" } }]);
    assert.deepEqual(out, [
      { url: "https://github.com/acme/app", repo: "app", token: TOKEN, mountPath: "/workspace/app", checkout: null, keepToken: false },
      { url: "https://github.com/acme/lib", repo: "lib", token: null, mountPath: "/workspace/vendor/lib", checkout: { type: "branch", name: "main" }, keepToken: true },
    ]);
    assert.equal(normalizeGitHubReposInput(null), null);
    assert.equal(normalizeGitHubReposInput([]), null);
    assert.throws(() => normalizeGitHubReposInput({}), /githubRepos: must be an array/);
    assert.throws(() => normalizeGitHubReposInput([{ url: "git@github.com:a/b.git" }]), (e: Error & { status?: number; code?: string }) => e.status === 400 && e.code === "invalid_request" && /githubRepos\[0\]\.url/.test(e.message));
    assert.throws(() => normalizeGitHubReposInput([{ url: "https://github.com/a/b", token: "has space" }]), /githubRepos\[0\]\.token/);
    assert.throws(() => normalizeGitHubReposInput([{ url: "https://github.com/a/b", mountPath: "/tmp/b" }]), /githubRepos\[0\]\.mountPath/);
    assert.throws(() => normalizeGitHubReposInput([{ url: "https://github.com/a/b" }, { url: "https://github.com/c/b" }]), /overlaps/);
    // A URL with credentials in it is never echoed back.
    assert.throws(() => normalizeGitHubReposInput([{ url: `https://${TOKEN}@github.com/a/b` }]), (e: Error) => !e.message.includes(TOKEN) && /credentials, not shown/.test(e.message));
    assert.throws(() => normalizeGitHubReposInput(Array.from({ length: 17 }, (_, i) => ({ url: `https://github.com/a/r${i}` }))), /at most 16/);
  });
});

describe("githubRepos upsert merge", () => {
  const first = normalizeGitHubReposInput([{ url: "https://github.com/acme/app", token: TOKEN }, { url: "https://github.com/acme/docs" }])!;

  it("gives new repos ids and bindings in the format older objects accept, and seals every given token", () => {
    const plan = planAgentGitHubRepos(first, undefined, undefined);
    assert.equal(plan.repos.length, 2);
    assert.deepEqual(plan.removed, []);
    assert.deepEqual(plan.tokens.map((t) => t.token), [TOKEN, null]);
    for (const [i, r] of plan.repos.entries()) {
      assert.match(r.id, /^sesrsc_[A-Za-z0-9]{24}$/);
      assert.equal(plan.bindings[i]!.credentialId, r.id);
      assert.equal(plan.bindings[i]!.name, agentRepoMount(r).envName);
    }
    assert.deepEqual(plan.repos.map((r) => r.hasToken), [true, false]);
    // The first repo with a token is the ghEnv one (GH_TOKEN/GITHUB_TOKEN), on the repo and its binding.
    assert.deepEqual(plan.bindings.map((b) => b.ghEnv), [true, undefined]);
    assert.equal(plan.repos[0]!.ghEnv, true);
    // What LineageDO and an AgentDO on older code validate: unchanged by native agents.
    assert.equal(normalizeEgressSecrets(plan.bindings)!.length, 2);
  });

  it("keeps a repo's id and placeholder across upserts, re-seals a new token, keeps the stored one otherwise, and reports detached ids", () => {
    const one = planAgentGitHubRepos(first, undefined, undefined);
    const secrets = withGitHubRepoBindings([], [], one.bindings);
    const again = planAgentGitHubRepos(normalizeGitHubReposInput([{ url: "https://github.com/acme/app" }, { url: "https://github.com/acme/new", token: TOKEN2 }]), one.repos, secrets);
    assert.equal(again.repos[0]!.id, one.repos[0]!.id);
    assert.equal(again.bindings[0]!.placeholder, one.bindings[0]!.placeholder);
    assert.equal(again.repos[0]!.hasToken, true, "no token given: the stored one stays");
    assert.deepEqual(again.tokens.map((t) => t.id), [again.repos[1]!.id], "only the new repo's token is sealed");
    assert.deepEqual(again.removed, [one.repos[1]!.id]);
    const rotated = planAgentGitHubRepos(normalizeGitHubReposInput([{ url: "https://github.com/acme/app", token: TOKEN2 }]), one.repos, secrets);
    assert.deepEqual(rotated.tokens, [{ id: one.repos[0]!.id, token: TOKEN2 }]);
    // `token: null` clears the stored token (sealed as none); a changed checkout is refused.
    const nulled = planAgentGitHubRepos(normalizeGitHubReposInput([{ url: "https://github.com/acme/app", token: null }]), one.repos, secrets);
    assert.deepEqual(nulled.tokens, [{ id: one.repos[0]!.id, token: null }]);
    assert.equal(nulled.repos[0]!.hasToken, false);
    assert.throws(() => planAgentGitHubRepos(normalizeGitHubReposInput([{ url: "https://github.com/acme/app", checkout: { type: "branch", name: "dev" } }]), one.repos, secrets), /checkout .* cannot change/);
    // ghEnv stays on the kept binding (no new VM) even when a repo with a token is added before it; once it is
    // detached, the next new repo with a token gets it.
    const added = planAgentGitHubRepos(normalizeGitHubReposInput([{ url: "https://github.com/acme/first", token: TOKEN2 }, { url: "https://github.com/acme/app" }]), one.repos, secrets);
    assert.deepEqual(added.bindings.map((b) => b.ghEnv ?? false), [false, true]);
    assert.equal(normalizeEgressSecrets(added.bindings)!.filter((b) => b.ghEnv).length, 1);
    const moved = planAgentGitHubRepos(normalizeGitHubReposInput([{ url: "https://github.com/acme/new", token: TOKEN2 }]), one.repos, secrets);
    assert.equal(moved.bindings[0]!.ghEnv, true);
    const cleared = planAgentGitHubRepos(null, one.repos, secrets);
    assert.deepEqual(cleared.repos, []);
    assert.deepEqual(cleared.removed.sort(), one.repos.map((r) => r.id).sort());
  });

  it("swaps only the repos' bindings, keeping vault variables", () => {
    const vault: EgressSecretBinding = { name: "API_KEY", placeholder: githubBinding("sesrsc_x").placeholder, facade: "cma", credentialId: "vcrd_1" };
    const old = githubBinding("sesrsc_old");
    const fresh = githubBinding("sesrsc_new");
    const out = withGitHubRepoBindings([vault, old], ["sesrsc_old"], [fresh]);
    assert.deepEqual(out.map((b) => b.credentialId).sort(), ["sesrsc_new", "vcrd_1"]);
  });

  it("keeps no token in the config, and notes the repos in the instructions", () => {
    const { repos } = planAgentGitHubRepos(first, undefined, undefined);
    assert.deepEqual(Object.keys(repos[0]!).sort(), ["checkout", "ghEnv", "hasToken", "id", "mountPath", "url"]);
    assert.ok(!JSON.stringify(repos).includes(TOKEN));
    const text = agentInstructionsWithRepos("Be concise.", repos);
    assert.match(text, /^Be concise\.\n\nGitHub repositories cloned into this workspace/);
    assert.match(text, /https:\/\/github\.com\/acme\/docs at \/workspace\/docs/);
    assert.equal(agentInstructionsWithRepos("Be concise.", undefined), "Be concise.");
    assert.match(text, /GH_TOKEN/);
    assert.doesNotMatch(agentInstructionsWithRepos("", repos.filter((r) => !r.hasToken)), /GH_TOKEN/, "no gh hint without a token");
    // The clone never holds the token; it names the variable.
    const script = cloneScript(agentRepoMount(repos[0]!));
    assert.ok(!script.includes(TOKEN));
    assert.ok(script.includes(`$${agentRepoMount(repos[0]!).envName}`));
    // An existing clone is reused only if it is this repository, and its helper is pointed at this attachment.
    const reuse = script.slice(script.indexOf('if [ -d "$dest/.git" ]'), script.indexOf("\nfi", script.indexOf('if [ -d "$dest/.git" ]')));
    assert.match(reuse, /remote\.origin\.url/);
    assert.match(reuse, /credential\.https:\/\/github\.com\.helper/);
  });

  it("names the v2 network fields when the agent cannot reach github.com, and keeps the CMA message", () => {
    assert.match(githubUnreachable({ allowedHosts: ["api.notion.com"] }, true)!, /network\.allowedHosts/);
    assert.match(githubUnreachable({ allowedHosts: [], blockedHosts: ["github.com"] }, true)!, /network\.blockedHosts/);
    assert.match(githubUnreachable({ allowedHosts: ["api.notion.com"] })!, /allowed_hosts/);
  });

  it("refuses githubRepos where a token cannot be sealed, and never reads one back", () => {
    assert.throws(() => refuseGitHubRepos({ githubRepos: [{ url: "https://github.com/a/b", token: TOKEN }] }, "definitions"), /not supported on definitions/);
    refuseGitHubRepos({ githubRepos: null }, "definitions");
    refuseGitHubRepos(undefined, "definitions");
    const red = redactAgentConfigFields({ githubRepos: [{ url: "https://github.com/a/b", token: TOKEN }] });
    assert.ok(!JSON.stringify(red).includes(TOKEN));
  });
});

describe("githubRepos tokens at the egress gateway", () => {
  it("substitutes a native agent's sealed token (parent: the agent) on github.com, and the rotated one next", async () => {
    const tenant = memoryTenant();
    const { repos, bindings, tokens } = planAgentGitHubRepos(normalizeGitHubReposInput([{ url: "https://github.com/acme/app", token: TOKEN }]), undefined, undefined);
    for (const t of tokens) await storeGitHubToken(env, tenant as never, "tenant-1", "agent_1", t.id, t.token);
    const doc = tenant.docs.get(`cma.github_token/${repos[0]!.id}`)!;
    assert.equal(doc.parent, "agent_1");
    assert.ok(!JSON.stringify(doc).includes(TOKEN));
    const b = bindings[0]!;
    const req = () => new Request("https://api.github.com/repos/acme/app/pulls", { method: "GET", headers: { authorization: `token ${b.placeholder}` } });
    const send = () => substituteEgressSecrets(req(), bindings, (bs) => resolveEgressCredentials(env, tenant as never, "tenant-1", bs));
    assert.equal(((await send()) as Request).headers.get("authorization"), `token ${TOKEN}`);
    await storeGitHubToken(env, tenant as never, "tenant-1", "agent_1", repos[0]!.id, TOKEN2);
    assert.equal(((await send()) as Request).headers.get("authorization"), `token ${TOKEN2}`);
    const elsewhere = await substituteEgressSecrets(new Request("https://evil.test/x", { headers: { authorization: `token ${b.placeholder}` } }), bindings, (bs) => resolveEgressCredentials(env, tenant as never, "tenant-1", bs));
    assert.equal((elsewhere as Request).headers.get("authorization"), `token ${b.placeholder}`);
  });
});
