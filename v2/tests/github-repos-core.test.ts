/**
 * Native `/v2` agents' `githubRepos` (lib/github-repos.ts, the core under the Managed Agents `github_repository`
 * resources too): input validation, the upsert merge (ids and placeholders kept, tokens re-sealed, detached ids
 * reported), the bindings in the exact format older objects accept, the read-back view without tokens, and the egress
 * gateway substituting a native agent's sealed token on github.com.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  agentInstructionsWithRepos,
  PUSH_DISABLED_URL,
  REUSED_CLONE_MARKER,
  assertAgentSupportsGitHubRepos,
  agentRepoMount,
  cloneScript,
  githubBinding,
  githubReadOnlyRequestDenied,
  githubUnreachable,
  refuseGitHubRepos,
  normalizeGitHubReposInput,
  planAgentGitHubRepos,
  resolveGitHubTokens,
  storeGitHubToken,
  withGitHubRepoBindings,
} from "../worker/src/lib/github-repos.ts";
import { resolveEgressCredentials } from "../worker/src/compat/vaults.ts";
import { redactAgentConfigFields } from "../worker/src/lib/redact.ts";
import { normalizeEgressSecrets, substituteEgressSecrets, type EgressCredentialState, type EgressSecretBinding } from "../worker/src/lib/egress-secrets.ts";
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
    // token: null on the ghEnv repo strips ghEnv (repo and binding); another kept repo with a token takes it.
    const two = planAgentGitHubRepos(normalizeGitHubReposInput([{ url: "https://github.com/acme/app", token: TOKEN }, { url: "https://github.com/acme/lib", token: TOKEN2 }]), undefined, undefined);
    const twoSecrets = withGitHubRepoBindings([], [], two.bindings);
    const nulledGh = planAgentGitHubRepos(normalizeGitHubReposInput([{ url: "https://github.com/acme/app", token: null }, { url: "https://github.com/acme/lib" }]), two.repos, twoSecrets);
    assert.equal(nulledGh.repos[0]!.ghEnv, undefined);
    assert.equal(nulledGh.bindings[0]!.ghEnv, undefined);
    assert.equal(nulledGh.bindings[0]!.placeholder, two.bindings[0]!.placeholder, "same placeholder, only ghEnv moves");
    assert.deepEqual([nulledGh.repos[1]!.ghEnv, nulledGh.bindings[1]!.ghEnv], [true, true]);
    // Detaching the ghEnv repo: the remaining kept repo with a token gets it.
    const detachedGh = planAgentGitHubRepos(normalizeGitHubReposInput([{ url: "https://github.com/acme/lib" }]), two.repos, twoSecrets);
    assert.equal(detachedGh.bindings[0]!.ghEnv, true);
    // A repo attached without a token gets ghEnv once a token is added.
    const pub = planAgentGitHubRepos(normalizeGitHubReposInput([{ url: "https://github.com/acme/pub" }]), undefined, undefined);
    assert.equal(pub.bindings[0]!.ghEnv, undefined);
    const late = planAgentGitHubRepos(normalizeGitHubReposInput([{ url: "https://github.com/acme/pub", token: TOKEN }]), pub.repos, withGitHubRepoBindings([], [], pub.bindings));
    assert.deepEqual([late.repos[0]!.ghEnv, late.bindings[0]!.ghEnv], [true, true]);
    // Never more than one, and the merge is capped at MAX_EGRESS_SECRETS.
    for (const p of [nulledGh, detachedGh, late]) assert.ok(p.bindings.filter((b) => b.ghEnv).length <= 1);
    const vaults: EgressSecretBinding[] = Array.from({ length: 63 }, (_, i) => ({ name: `V${i}`, placeholder: githubBinding(`sesrsc_v${i}`).placeholder, facade: "cma", credentialId: `vcrd_${i}` }));
    assert.throws(() => normalizeEgressSecrets(withGitHubRepoBindings(vaults, [], two.bindings)), /at most 64/);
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
    // A clone reused without its requested checkout: the note does not claim the checkout.
    const pinned = planAgentGitHubRepos(normalizeGitHubReposInput([{ url: "https://github.com/acme/rel", checkout: { type: "branch", name: "release" } }]), undefined, undefined).repos;
    assert.match(agentInstructionsWithRepos("", pinned), /\/workspace\/rel \(branch release\)/);
    const reusedNote = agentInstructionsWithRepos("", pinned, new Set([pinned[0]!.id]));
    assert.doesNotMatch(reusedNote, /\(branch release\)/);
    assert.match(reusedNote, /existing clone, reused as it was: it may not be on the requested branch release/);
    assert.ok(cloneScript(agentRepoMount(pinned[0]!)).includes(`echo "${REUSED_CLONE_MARKER} $dest"`), "the marker prepareGitHubRepos looks for");
    // The clone never holds the token; it names the variable.
    const script = cloneScript(agentRepoMount(repos[0]!));
    assert.ok(!script.includes(TOKEN));
    assert.ok(script.includes(`$${agentRepoMount(repos[0]!).envName}`));
    // An existing clone is reused only if it is this repository, and its helper is pointed at this attachment.
    const reuse = script.slice(script.indexOf('if [ -d "$dest/.git" ]'), script.indexOf("\nfi", script.indexOf('if [ -d "$dest/.git" ]')));
    assert.match(reuse, /remote\.origin\.url/);
    assert.match(reuse, /credential\.https:\/\/github\.com\.helper/);
    // Several values for a helper key (git config --add) are rewritten, not refused (exit 5).
    assert.equal((script.match(/--replace-all credential\./g) ?? []).length, 4);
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
    // Only the Authorization header: GitHub reflects others (X-GitHub-Api-Version) in its responses.
    const reflected = await substituteEgressSecrets(new Request("https://api.github.com/user", { headers: { "x-github-api-version": b.placeholder } }), bindings, (bs) => resolveEgressCredentials(env, tenant as never, "tenant-1", bs));
    assert.equal((reflected as Request).headers.get("x-github-api-version"), b.placeholder);
    const elsewhere = await substituteEgressSecrets(new Request("https://evil.test/x", { headers: { authorization: `token ${b.placeholder}` } }), bindings, (bs) => resolveEgressCredentials(env, tenant as never, "tenant-1", bs));
    assert.equal((elsewhere as Request).headers.get("authorization"), `token ${b.placeholder}`);
  });
});

describe("githubRepos rollout guard", () => {
  it("refuses an agent object on code from before githubRepos with 503 github_repos_unavailable, and passes current code", async () => {
    await assertAgentSupportsGitHubRepos({ githubReposVersion: async () => 1 });
    await assertAgentSupportsGitHubRepos({ githubReposVersion: async () => 1, githubRepoReadOnlyVersion: async () => 1 }, false, true);
    for (const stub of [
      { githubReposVersion: async (): Promise<number> => { throw new Error("The RPC receiver does not implement the method \"githubReposVersion\"."); } },
      { githubReposVersion: async () => 2 },
    ]) {
      await assert.rejects(assertAgentSupportsGitHubRepos(stub), (e: Error & { status?: number; code?: string }) => e.status === 503 && e.code === "github_repos_unavailable");
    }
    await assert.rejects(
      assertAgentSupportsGitHubRepos({ githubReposVersion: async () => 1 }, false, true),
      (e: Error & { status?: number; code?: string }) => e.status === 503 && e.code === "github_repos_unavailable" && /read-only/.test(e.message),
    );
    // Any other failure is not mistaken for old code.
    await assert.rejects(assertAgentSupportsGitHubRepos({ githubReposVersion: async (): Promise<number> => { throw new Error("network down"); } }), /network down/);
  });
});

describe("readOnly githubRepos: no push credentials, disabled pushurl, and clone-only egress", () => {
  it("validates readOnly, omits egress bindings when tokenless, never sets ghEnv, and swaps ids when toggling readOnly", () => {
    assert.throws(() => normalizeGitHubReposInput([{ url: "https://github.com/acme/app", readOnly: "yes" }]), /readOnly: must be a boolean/);

    const pub = normalizeGitHubReposInput([{ url: "https://github.com/acme/public", readOnly: true }])!;
    assert.equal(pub[0]!.readOnly, true);
    const pubPlan = planAgentGitHubRepos(pub, undefined, undefined);
    assert.equal(pubPlan.repos[0]!.readOnly, true);
    assert.equal(pubPlan.repos[0]!.hasToken, false);
    assert.equal(pubPlan.bindings.length, 0, "tokenless readOnly emits no egress bindings");
    assert.equal(pubPlan.tokens.length, 0);

    // Re-upserting the same tokenless readOnly repo keeps its id without creating bindings.
    const pubAgain = planAgentGitHubRepos(pub, pubPlan.repos, []);
    assert.equal(pubAgain.repos[0]!.id, pubPlan.repos[0]!.id);
    assert.deepEqual(pubAgain.removed, []);
    assert.equal(pubAgain.bindings.length, 0);

    // Credentialed readOnly repo emits a binding without ghEnv (never sets GH_TOKEN/GITHUB_TOKEN) and marks token readOnly.
    const priv = normalizeGitHubReposInput([{ url: "https://github.com/acme/private", token: TOKEN, readOnly: true }])!;
    const privPlan = planAgentGitHubRepos(priv, undefined, undefined);
    assert.equal(privPlan.repos[0]!.readOnly, true);
    assert.equal(privPlan.repos[0]!.ghEnv, undefined);
    assert.equal(privPlan.bindings.length, 1);
    assert.equal(privPlan.bindings[0]!.ghEnv, undefined);
    assert.equal(privPlan.tokens[0]!.readOnly, true);
    assert.equal(privPlan.tokens[0]!.repoUrl, "https://github.com/acme/private");

    // Switching from readOnly to writable replaces the repo id so cloneScript re-runs and restores push.
    const rw = normalizeGitHubReposInput([{ url: "https://github.com/acme/private", token: TOKEN }])!;
    const rwPlan = planAgentGitHubRepos(rw, privPlan.repos, privPlan.bindings);
    assert.notEqual(rwPlan.repos[0]!.id, privPlan.repos[0]!.id);
    assert.deepEqual(rwPlan.removed, [privPlan.repos[0]!.id]);
    assert.equal(rwPlan.bindings[0]!.ghEnv, true);
  });

  it("blocks git-receive-pack, api.github.com, other repos, and path smuggling on read_only token bindings", async () => {
    const tenant = memoryTenant();
    const { repos, bindings, tokens } = planAgentGitHubRepos(
      normalizeGitHubReposInput([{ url: "https://github.com/acme/private", token: TOKEN, readOnly: true }])!,
      undefined,
      undefined,
    );
    for (const t of tokens) await storeGitHubToken(env, tenant as never, "tenant-1", "agent_ro", t.id, t.token, undefined, { readOnly: t.readOnly, repoUrl: t.repoUrl });
    const out = new Map<string, EgressCredentialState>();
    await resolveGitHubTokens(env, tenant as never, "tenant-1", bindings, out);
    const st = out.get(bindings[0]!.placeholder)!;
    assert.equal(st.ok, true);
    assert.deepEqual((st as { networking: { allowed_hosts: string[] } }).networking.allowed_hosts, ["github.com", "api.github.com"]);

    const send = (url: string, method = "GET") =>
      substituteEgressSecrets(new Request(url, { method, headers: { authorization: `token ${bindings[0]!.placeholder}` } }), bindings, async () => out);

    // Clone / fetch allowed
    for (const okUrl of [
      "https://github.com/acme/private.git/info/refs?service=git-upload-pack",
      "https://github.com/Acme/Private.git/info/refs",
      "https://github.com/acme/private.git/HEAD",
      "https://github.com/acme/private/objects/info/packs",
    ]) {
      const r = await send(okUrl, "GET");
      assert.ok(r instanceof Request, okUrl);
      assert.equal(r.headers.get("authorization"), `token ${TOKEN}`);
    }
    assert.ok((await send("https://github.com/acme/private.git/git-upload-pack", "POST")) instanceof Request);

    // Push, API calls, wrong repo, duplicate/case service smuggling, extra params, traversal, missing repoUrl refused
    for (const [badUrl, method] of [
      ["https://github.com/acme/private.git/info/refs?service=git-receive-pack", "GET"],
      ["https://github.com/acme/private.git/info/refs?SERVICE=git-receive-pack", "GET"],
      ["https://github.com/acme/private.git/info/refs?service=git-upload-pack&foo=1", "GET"],
      ["https://github.com/acme/private.git/info/refs?service=git-upload-pack&service=git-receive-pack", "GET"],
      ["https://github.com/acme/private.git/git-receive-pack", "POST"],
      ["https://api.github.com/repos/acme/private/pulls", "POST"],
      ["https://github.com/acme/other.git/info/refs?service=git-upload-pack", "GET"],
      ["https://github.com/acme/private.git//info/refs?service=git-upload-pack", "GET"],
      ["https://github.com/acme//private.git/info/refs?service=git-upload-pack", "GET"],
      ["https://github.com/acme/private.git/../other/info/refs?service=git-upload-pack", "GET"],
      ["https://github.com/acme/private.git/%2e%2e/other/info/refs", "GET"],
    ] as const) {
      const r = await send(badUrl, method);
      assert.ok(r instanceof Response && r.status === 502, `${method} ${badUrl}`);
    }
    assert.equal(githubReadOnlyRequestDenied(new Request("https://github.com/acme/private.git/git-receive-pack", { method: "POST" }), new URL("https://github.com/acme/private.git/git-receive-pack"), repos[0]!.url) !== null, true);
    assert.match(githubReadOnlyRequestDenied(new Request("https://github.com/acme/private.git/info/refs"), new URL("https://github.com/acme/private.git/info/refs"), undefined)!, /missing/);
  });

  it("cloneScript for readOnly sets remote.origin.pushurl to disabled://push-disabled and blocks git push locally", () => {
    const hasGit = spawnSync("git", ["--version"]).status === 0 && spawnSync("bash", ["--version"]).status === 0;
    if (!hasGit) return;
    const dir = mkdtempSync(join(tmpdir(), "ro-clone-"));
    try {
      const bare = join(dir, "upstream.git");
      const seed = join(dir, "seed");
      const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...args], { cwd, stdio: "pipe" }).toString();
      git(dir, "init", "--bare", "-q", bare);
      git(dir, "clone", "-q", bare, seed);
      writeFileSync(join(seed, "README.md"), "hi\n");
      git(seed, "add", ".");
      git(seed, "commit", "-qm", "init");
      git(seed, "push", "-q", "origin", "HEAD:main");

      const dest = join(dir, "workspace", "app");
      const mount = { url: "https://github.com/acme/app", mountPath: dest, checkout: null, envName: "CMA_GITHUB_TOKEN_x", hasToken: false, readOnly: true };
      const script = cloneScript(mount)
        .replaceAll("'https://github.com/acme/app.git'", `'${bare}'`)
        .replaceAll("'https://github.com/acme/app'", `'${bare}'`);
      const res = spawnSync("bash", ["-ec", script], { encoding: "utf8" });
      assert.equal(res.status, 0, res.stderr);
      assert.equal(git(dest, "config", "--get", "remote.origin.pushurl").trim(), PUSH_DISABLED_URL);
      assert.equal(git(dest, "config", "--get", "credential.https://github.com.helper").trim(), "");

      // Local commit + fetch work, while push fails locally on disabled://push-disabled.
      writeFileSync(join(dest, "README.md"), "edited\n");
      git(dest, "commit", "-qam", "local");
      assert.equal(spawnSync("git", ["-C", dest, "fetch", "origin"], { encoding: "utf8" }).status, 0);
      const pushed = spawnSync("git", ["-C", dest, "push", "origin", "HEAD"], { encoding: "utf8" });
      assert.notEqual(pushed.status, 0);

      // Reusing the clone preserves disabled pushurl.
      const reused = spawnSync("bash", ["-ec", script], { encoding: "utf8" });
      assert.equal(reused.status, 0, reused.stderr);
      assert.match(reused.stdout, /already cloned at/);
      assert.equal(git(dest, "config", "--get", "remote.origin.pushurl").trim(), PUSH_DISABLED_URL);

      // Reusing as non-readOnly unsets our disabled://push-disabled marker, while preserving any custom pushurl.
      const rwScript = cloneScript({ ...mount, readOnly: false })
        .replaceAll("'https://github.com/acme/app.git'", `'${bare}'`)
        .replaceAll("'https://github.com/acme/app'", `'${bare}'`);
      const cleared = spawnSync("bash", ["-ec", rwScript], { encoding: "utf8" });
      assert.equal(cleared.status, 0, cleared.stderr);
      assert.equal(spawnSync("git", ["-C", dest, "config", "--get", "remote.origin.pushurl"], { encoding: "utf8" }).status, 1);

      const customPushUrl = "https://github.com/fork/app.git";
      git(dest, "config", "--local", "remote.origin.pushurl", customPushUrl);
      const keptCustom = spawnSync("bash", ["-ec", rwScript], { encoding: "utf8" });
      assert.equal(keptCustom.status, 0, keptCustom.stderr);
      assert.equal(git(dest, "config", "--get", "remote.origin.pushurl").trim(), customPushUrl);

      // Note omits GH_TOKEN and explicitly says push is disabled.
      const note = agentInstructionsWithRepos("Work locally.", [{ id: "sesrsc_1", url: mount.url, mountPath: "/workspace/app", checkout: null, hasToken: false, readOnly: true }]);
      assert.doesNotMatch(note, /GH_TOKEN/);
      assert.match(note, /read-only/i);
      assert.match(note, /push.*disabled/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
