/**
 * Claude Managed Agents `github_repository` resources, without a Worker (compat/anthropic/github.ts and the egress
 * gateway's `github` bindings in lib/egress-secrets.ts): the token reaches only github.com and api.github.com, in
 * the Authorization header only, also inside git's `Authorization: Basic`; it is read on every request (rotation), and a deleted resource or
 * a missing token fails the request instead of sending it. The clone script never holds the token or the placeholder.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  classifyCloneFailure,
  cloneErrorObject,
  cloneScript,
  DEFAULT_COMMIT_EMAIL,
  DEFAULT_COMMIT_NAME,
  githubBinding,
  githubNote,
  githubEnvName,
  githubUnreachable,
  parseGitHubResource,
  resolveGitHubTokens,
  storeGitHubToken,
  type GitHubMount,
} from "../worker/src/compat/anthropic/github.ts";
import { resolveEgressCredentials } from "../worker/src/compat/vaults.ts";
import {
  egressSecretsUnconfirmed,
  egressSecretsKey,
  egressSecretsShellEnv,
  githubTokenAliasEnv,
  normalizeEgressSecrets,
  secretNameProblem,
  substituteEgressSecrets,
  type EgressCredentialState,
  type EgressSecretBinding,
} from "../worker/src/lib/egress-secrets.ts";
import type { Env } from "../worker/src/types.ts";

const TOKEN = "ghp_REALtokenValue0123456789abcdefABCDEF";
const TOKEN2 = "github_pat_ROTATED_9876543210zyx";
const env = { VAULT_SECRET: "unit-vault-secret-for-github-tokens" } as unknown as Env;

/** A tenant stub over an in-memory compat namespace (the parts github.ts uses). */
function memoryTenant() {
  const docs = new Map<string, Record<string, unknown>>();
  const reads: string[][] = [];
  return {
    docs,
    reads,
    async compatPut(ns: string, id: string, doc: Record<string, unknown>) {
      docs.set(`${ns}/${id}`, structuredClone(doc));
      return { createdAt: 0, updatedAt: 0, written: true };
    },
    async compatGetMany(ns: string, ids: string[]) {
      reads.push(ids);
      return ids.map((id) => docs.get(`${ns}/${id}`) ?? null);
    },
  };
}

const basic = (user: string, pass: string) => `Basic ${btoa(`${user}:${pass}`)}`;
const decodeBasic = (v: string | null) => atob(v!.replace(/^Basic\s+/i, ""));

describe("github_repository resources: input as Managed Agents documents it", () => {
  it("takes https://github.com/<owner>/<repo>, defaults mount_path to /workspace/<repo>, and refuses other forms", () => {
    const r = parseGitHubResource({ type: "github_repository", url: "https://github.com/org/repo", authorization_token: TOKEN });
    assert.deepEqual(r, { url: "https://github.com/org/repo", repo: "repo", token: TOKEN, mountPath: "/workspace/repo", checkout: null });
    assert.equal(parseGitHubResource({ type: "github_repository", url: "https://github.com/o/r", mount_path: "/workspace/a/b/" }).mountPath, "/workspace/a/b");
    assert.deepEqual(parseGitHubResource({ type: "github_repository", url: "https://github.com/o/r", checkout: { type: "branch", name: "feature/x" } }).checkout, { type: "branch", name: "feature/x" });
    assert.deepEqual(parseGitHubResource({ type: "github_repository", url: "https://github.com/o/r", checkout: { type: "commit", sha: "ABCDEF1234567" } }).checkout, { type: "commit", sha: "abcdef1234567" });
    for (const url of ["git@github.com:org/repo.git", "https://github.com/org/repo.git", "https://gitlab.com/org/repo", "http://github.com/org/repo", "https://github.com/org", "https://github.com/org/repo/tree/main", "https://user:pw@github.com/o/r", "https://github.com/o/r?x=1"]) {
      assert.throws(() => parseGitHubResource({ type: "github_repository", url }), /https:\/\/github\.com\/<owner>\/<repo>/, url);
    }
    for (const mount_path of ["/tmp/x", "/workspace", "/workspace/../etc", "/workspace/.git", "relative/x", "/workspace/a\\b"]) {
      assert.throws(() => parseGitHubResource({ type: "github_repository", url: "https://github.com/o/r", mount_path }), /mount_path/, mount_path);
    }
    for (const checkout of [{ type: "branch", name: "-x" }, { type: "branch", name: "a b" }, { type: "branch", name: "a..b" }, { type: "commit", sha: "xyz" }, { type: "tag", name: "v1" }]) {
      assert.throws(() => parseGitHubResource({ type: "github_repository", url: "https://github.com/o/r", checkout }), /checkout/, JSON.stringify(checkout));
    }
    for (const authorization_token of ["", "has space", "line\nbreak", 7]) {
      assert.throws(() => parseGitHubResource({ type: "github_repository", url: "https://github.com/o/r", authorization_token }), /authorization_token/);
    }
  });

  it("knows when the session's network cannot reach github.com", () => {
    assert.equal(githubUnreachable(null), undefined);
    assert.equal(githubUnreachable({ allowedHosts: ["github.com"] }), undefined);
    assert.equal(githubUnreachable({ allowedHosts: [], packageManagers: true }), undefined, "package managers include GitHub");
    assert.match(githubUnreachable({ allowedHosts: ["api.notion.com"] })!, /github\.com/);
    assert.equal(githubUnreachable({ allowedHosts: [], blockedHosts: ["example.org"] }), undefined);
    assert.match(githubUnreachable({ allowedHosts: [], blockedHosts: ["github.com"] })!, /github\.com/);
  });
});

describe("github_repository resources: bindings", () => {
  it("are their own kind: named after the resource, marked in the VM key, and not a vault variable name", () => {
    const b = githubBinding("sesrsc_01AbC");
    assert.equal(b.name, "CMA_GITHUB_TOKEN_01AbC");
    assert.equal(githubEnvName("sesrsc_01AbC"), b.name);
    assert.equal(b.kind, "github");
    assert.deepEqual(normalizeEgressSecrets([b]), [b]);
    assert.match(egressSecretsKey([b]), /^secrets:github:CMA_GITHUB_TOKEN_01AbC=camelrun_ph_/);
    // Code that drops the kind computes another key, so it never confirms a VM with this binding.
    const { kind: _kind, ...dropped } = b;
    assert.notEqual(egressSecretsKey([dropped]), egressSecretsKey([b]));
    // A vault credential cannot take a repository's variable.
    assert.notEqual(secretNameProblem("CMA_GITHUB_TOKEN_x"), null);
    assert.throws(() => normalizeEgressSecrets([{ ...b, kind: undefined }]), /reserved/);
    assert.throws(() => normalizeEgressSecrets([{ ...b, credentialId: "vcrd_x" }]), /session resources/);
    assert.throws(() => normalizeEgressSecrets([{ ...b, name: "GITHUB_TOKEN" }]), /github name/);
    assert.throws(() => normalizeEgressSecrets([{ ...b, kind: "gitlab" }]), /kind/);
  });

  it("put the ghEnv repository's placeholder in GH_TOKEN and GITHUB_TOKEN; a vault credential of either name wins", () => {
    const gh = githubBinding("sesrsc_01First", true);
    const other = githubBinding("sesrsc_01Second");
    assert.equal(gh.ghEnv, true);
    assert.equal(other.ghEnv, undefined);
    assert.deepEqual(normalizeEgressSecrets([other, gh]), [gh, other]);
    // Marked in the VM key, so code that drops the flag never confirms a VM without GH_TOKEN.
    const { ghEnv: _g, ...dropped } = gh;
    assert.notEqual(egressSecretsKey([dropped]), egressSecretsKey([gh]));
    assert.throws(() => normalizeEgressSecrets([gh, { ...other, ghEnv: true }]), /more than one ghEnv/);
    const vault: EgressSecretBinding = { name: "GH_TOKEN", placeholder: githubBinding("sesrsc_01v").placeholder, facade: "cma", credentialId: "vcrd_gh" };
    assert.throws(() => normalizeEgressSecrets([{ ...vault, ghEnv: true }]), /github bindings only/);

    assert.deepEqual(githubTokenAliasEnv([gh, other]), { GH_TOKEN: gh.placeholder, GITHUB_TOKEN: gh.placeholder });
    assert.deepEqual(githubTokenAliasEnv([dropped, other]), {}, "no ghEnv binding (no repository has a token): no alias");
    // A vault credential named GH_TOKEN keeps its own placeholder; GITHUB_TOKEN still gets the repository's.
    const shell = { ...githubTokenAliasEnv([gh, vault]), ...egressSecretsShellEnv([gh, vault]) };
    assert.equal(shell.GH_TOKEN, vault.placeholder);
    assert.equal(shell.GITHUB_TOKEN, gh.placeholder);
  });
});

describe("github_repository resources: the egress gateway", () => {
  const b = githubBinding("sesrsc_01Repo");
  const vaultB: EgressSecretBinding = { name: "OTHER_KEY", placeholder: githubBinding("sesrsc_01x").placeholder, facade: "cma", credentialId: "vcrd_other" };

  async function gateway(tenant: ReturnType<typeof memoryTenant>, req: Request, bindings: EgressSecretBinding[] = [b]) {
    return substituteEgressSecrets(req, bindings, (bs) => resolveEgressCredentials(env, tenant as never, "tenant-1", bs));
  }

  it("puts the sealed token into git's Basic credentials, only for github.com and api.github.com", async () => {
    const tenant = memoryTenant();
    await storeGitHubToken(env, tenant as never, "tenant-1", "sesn_1", "sesrsc_01Repo", TOKEN);
    const stored = JSON.stringify([...tenant.docs.values()]);
    assert.ok(!stored.includes(TOKEN), "the token is stored sealed");
    for (const host of ["github.com", "api.github.com"]) {
      const out = await gateway(tenant, new Request(`https://${host}/org/repo.git/info/refs?service=git-upload-pack`, { headers: { authorization: basic("x-access-token", b.placeholder) } }));
      assert.ok(out instanceof Request);
      assert.equal(decodeBasic(out.headers.get("authorization")), `x-access-token:${TOKEN}`, host);
    }
    // `gh` and curl send it as a token or bearer header: replaced as it is.
    const gh = await gateway(tenant, new Request("https://api.github.com/user", { headers: { authorization: `token ${b.placeholder}` } }));
    assert.equal((gh as Request).headers.get("authorization"), `token ${TOKEN}`);
    // Only the Authorization header: GitHub reflects others in responses (api.github.com echoes an invalid
    // X-GitHub-Api-Version in its 400 body), which would put the token in the sandbox.
    const reflected = await gateway(tenant, new Request("https://api.github.com/repos/octocat/Hello-World", {
      headers: {
        authorization: `token ${b.placeholder}`,
        "x-github-api-version": b.placeholder,
        "user-agent": `gh ${b.placeholder}`,
        "x-custom": basic("x-access-token", b.placeholder),
        cookie: `t=${b.placeholder}`,
      },
    }));
    const rh = (reflected as Request).headers;
    assert.equal(rh.get("authorization"), `token ${TOKEN}`);
    assert.equal(rh.get("x-github-api-version"), b.placeholder);
    assert.equal(rh.get("user-agent"), `gh ${b.placeholder}`);
    assert.equal(decodeBasic(rh.get("x-custom")), `x-access-token:${b.placeholder}`, "not decoded outside Authorization either");
    assert.equal(rh.get("cookie"), `t=${b.placeholder}`);
    for (const [, v] of rh) assert.ok(!v.includes(TOKEN) || v === `token ${TOKEN}`, "the token is only in Authorization");
    // Without Authorization, a request carrying the placeholder elsewhere is sent untouched (and its token never read).
    const noAuth = await gateway(tenant, new Request("https://api.github.com/x", { headers: { "x-github-api-version": b.placeholder } }));
    assert.equal((noAuth as Request).headers.get("x-github-api-version"), b.placeholder);
    // `gh pr create` with GH_TOKEN: POST /repos/{owner}/{repo}/pulls with `Authorization: token …` (Bearer for curl).
    for (const authorization of [`token ${b.placeholder}`, `Bearer ${b.placeholder}`]) {
      const pr = await gateway(tenant, new Request("https://api.github.com/repos/org/repo/pulls", {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ title: "fix", head: "fix", base: "main" }),
      }));
      assert.equal((pr as Request).headers.get("authorization"), authorization.replace(b.placeholder, TOKEN));
      const elsewhere = await gateway(tenant, new Request("https://uploads.github.com/x", { method: "POST", headers: { authorization } }));
      assert.equal((elsewhere as Request).headers.get("authorization"), authorization, "only github.com and api.github.com");
    }
    // Any other host gets the placeholder, encoded as git sent it.
    for (const host of ["gitlab.com", "github.com.evil.test", "raw.githubusercontent.com", "evil.github.com"]) {
      const out = await gateway(tenant, new Request(`https://${host}/x`, { headers: { authorization: basic("x-access-token", b.placeholder) } }));
      assert.equal(decodeBasic((out as Request).headers.get("authorization")), `x-access-token:${b.placeholder}`, host);
    }
    // Plain HTTP is never substituted; nor is a body (headers only).
    const http = await gateway(tenant, new Request("http://github.com/x", { headers: { authorization: basic("x", b.placeholder) } }));
    assert.equal(decodeBasic((http as Request).headers.get("authorization")), `x:${b.placeholder}`);
    const body = await gateway(tenant, new Request("https://github.com/x", { method: "POST", body: `t=${b.placeholder}`, headers: { "content-type": "text/plain" } }));
    assert.equal(await (body as Request).text(), `t=${b.placeholder}`);
  });

  it("decodes Basic only for repository bindings, as vault variables are never substituted inside an encoding", async () => {
    const tenant = memoryTenant();
    const states = new Map<string, EgressCredentialState>([[vaultB.placeholder, { ok: true, networking: { type: "unrestricted" }, injection: { header: true, body: false }, open: async () => "VAULTSECRET" }]]);
    const out = await substituteEgressSecrets(new Request("https://github.com/x", { headers: { authorization: basic("u", vaultB.placeholder) } }), [vaultB], async () => states);
    assert.equal(decodeBasic((out as Request).headers.get("authorization")), `u:${vaultB.placeholder}`);
    void tenant;
  });

  it("reads the token on every request: a rotation applies to the next request, a deletion fails it", async () => {
    const tenant = memoryTenant();
    await storeGitHubToken(env, tenant as never, "tenant-1", "sesn_1", "sesrsc_01Repo", TOKEN);
    const req = () => new Request("https://github.com/org/repo.git/git-receive-pack", { method: "GET", headers: { authorization: basic("x-access-token", b.placeholder) } });
    assert.equal(decodeBasic(((await gateway(tenant, req())) as Request).headers.get("authorization")), `x-access-token:${TOKEN}`);
    await storeGitHubToken(env, tenant as never, "tenant-1", "sesn_1", "sesrsc_01Repo", TOKEN2);
    assert.equal(decodeBasic(((await gateway(tenant, req())) as Request).headers.get("authorization")), `x-access-token:${TOKEN2}`);
    // No token (a resource created without one): refused, not sent with the placeholder.
    await storeGitHubToken(env, tenant as never, "tenant-1", "sesn_1", "sesrsc_01Repo", null);
    const none = await gateway(tenant, req());
    assert.ok(none instanceof Response);
    assert.equal(none.status, 502);
    assert.match(await none.text(), /CMA_GITHUB_TOKEN_01Repo.*no authorization_token.*not sent/s);
    // Deleted: refused too.
    tenant.docs.clear();
    const gone = await gateway(tenant, req());
    assert.equal((gone as Response).status, 502);
    assert.match(await (gone as Response).text(), /deleted/);
  });

  it("binds the sealed token to its tenant and resource", async () => {
    const tenant = memoryTenant();
    await storeGitHubToken(env, tenant as never, "tenant-1", "sesn_1", "sesrsc_01Repo", TOKEN);
    // The same sealed value under another resource id does not open.
    tenant.docs.set("cma.github_token/sesrsc_01Other", tenant.docs.get("cma.github_token/sesrsc_01Repo")!);
    const other = githubBinding("sesrsc_01Other");
    const out = new Map<string, EgressCredentialState>();
    await resolveGitHubTokens(env, tenant as never, "tenant-1", [other], out);
    const st = out.get(other.placeholder)!;
    assert.ok(st.ok);
    await assert.rejects(st.open());
    // Another tenant's read of the same resource does not open it either.
    const out2 = new Map<string, EgressCredentialState>();
    await resolveGitHubTokens(env, tenant as never, "tenant-2", [b], out2);
    await assert.rejects((out2.get(b.placeholder) as { open(): Promise<string> }).open());
  });
});

describe("github_repository resources: the clone", () => {
  const mount: GitHubMount = { url: "https://github.com/org/repo", mountPath: "/workspace/repo", checkout: null, envName: "CMA_GITHUB_TOKEN_01Repo", hasToken: true };

  it("configures a credential helper that names the variable, never a value", () => {
    const s = cloneScript(mount);
    assert.match(s, /\$CMA_GITHUB_TOKEN_01Repo/);
    assert.ok(!s.includes("camelrun_ph_"), "no placeholder in the script");
    assert.match(s, /clone --quiet -- 'https:\/\/github\.com\/org\/repo\.git' "\$dest"/);
    assert.match(s, /git config --local --replace-all credential\.https:\/\/github\.com\.helper "\$helper"/);
    assert.match(s, /GIT_TERMINAL_PROMPT=0/);
    // Without a token the clone asks for no credentials (a private repository fails as unauthenticated).
    const anon = cloneScript({ ...mount, hasToken: false });
    assert.ok(!/clone[^\n]*credential\.https/.test(anon));
    // Both reset github.com helpers set elsewhere (a native credential's GIT_CONFIG_* helper): `-c` outranks them.
    assert.match(s, /git -c credential\.helper= -c credential\.https:\/\/github\.com\.helper= -c credential\.https:\/\/github\.com\.helper="\$helper" clone/);
    assert.match(anon, /git -c credential\.helper= -c credential\.https:\/\/github\.com\.helper= clone/);
    assert.match(cloneScript({ ...mount, checkout: { type: "branch", name: "dev" } }), /--branch 'dev'/);
    assert.match(cloneScript({ ...mount, checkout: { type: "commit", sha: "abc1234" } }), /checkout --quiet 'abc1234'/);
    assert.match(cloneScript({ ...mount, mountPath: "/workspace/it's" }), /dest='\/workspace\/it'\\''s'/);
  });

  it("gives the clone a default commit identity only when none is set, so a plain git commit works", () => {
    const identity = cloneScript(mount).split("\n").filter((l) => /git config --local user\./.test(l)).join("\n");
    assert.match(identity, /user\.name/);
    assert.match(identity, /user\.email/);
    const dir = mkdtempSync(join(tmpdir(), "gh-identity-"));
    const gitEnv: NodeJS.ProcessEnv = { ...process.env, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, "none"), GIT_CONFIG_NOSYSTEM: "1" };
    for (const k of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"]) delete gitEnv[k];
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" }).trim();
    try {
      // For user.name and user.email alike: [case, local value before, global value before, the value after].
      const defaults = { name: DEFAULT_COMMIT_NAME, email: DEFAULT_COMMIT_EMAIL } as const;
      const set = { name: "Jane Dev", email: "jane@example.test" } as const;
      const global = { name: "Global Dev", email: "global@example.test" } as const;
      for (const key of ["name", "email"] as const) {
        const other = key === "name" ? "email" : "name";
        const cases = [
          ["fresh", null, null, defaults[key]],
          ["preset", set[key], null, set[key]],
          ["blank", "   ", null, defaults[key]], // whitespace only: git would refuse it, so the default replaces it
          ["global", null, global[key], global[key]], // an identity configured before the clone is kept, not shadowed
        ] as const;
        for (const [name, local, glob, want] of cases) {
          const repo = join(dir, `${key}-${name}`);
          execFileSync("git", ["init", "-q", repo], { env: gitEnv });
          rmSync(join(dir, "none"), { force: true });
          if (glob) git(repo, "config", "--global", `user.${key}`, glob);
          if (local) git(repo, "config", "--local", `user.${key}`, local);
          execFileSync("bash", ["-ec", identity], { cwd: repo, env: gitEnv });
          assert.equal(git(repo, "config", `user.${key}`), want, `${key} ${name}`);
          assert.equal(git(repo, "config", `user.${other}`), defaults[other], `${key} ${name}: the other one is the default`);
          git(repo, "commit", "-q", "--allow-empty", "-m", "plain commit");
          const author = key === "name" ? `${want} <${DEFAULT_COMMIT_EMAIL}>` : `${DEFAULT_COMMIT_NAME} <${want}>`;
          assert.equal(git(repo, "log", "-1", "--format=%an <%ae>"), author, `${key} ${name}`);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tells the agent gh works only when the session has a GH_TOKEN repository (chosen at create, never moved)", () => {
    assert.match(githubNote([{ ...mount, ghEnv: true }]), /gh pr create/);
    // A token added later by rotation, or the ghEnv repository deleted: no GH_TOKEN, so no claim that gh works.
    assert.doesNotMatch(githubNote([mount]), /gh pr create/);
    assert.match(githubNote([mount]), /inside the clone \(not --global/);
  });

  it("names a failed clone with Managed Agents' repository error types", () => {
    assert.equal(classifyCloneFailure(11, "remote: Repository not found.\nfatal: repository 'https://github.com/o/r.git/' not found"), "repository_not_found_error");
    assert.equal(classifyCloneFailure(11, "fatal: could not read Username for 'https://github.com': terminal prompts disabled"), "repository_authentication_error");
    assert.equal(classifyCloneFailure(11, "remote: Invalid username or password.\nfatal: Authentication failed for 'https://github.com/o/r.git/'"), "repository_authentication_error");
    assert.equal(classifyCloneFailure(11, "fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 403"), "repository_forbidden_error");
    assert.equal(classifyCloneFailure(11, "warning: Could not find remote branch nope to clone.\nfatal: Remote branch nope not found in upstream origin"), "repository_checkout_error");
    assert.equal(classifyCloneFailure(12, ""), "repository_checkout_error");
    assert.equal(classifyCloneFailure(11, "fatal: unable to access: Could not resolve host: github.com"), "repository_clone_error");
    assert.equal(classifyCloneFailure(null, ""), "repository_clone_error");
    const e = cloneErrorObject(mount, { exitCode: 11, stderr: "fatal: Authentication failed camelrun_ph_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" });
    assert.deepEqual(Object.keys(e).sort(), ["message", "repository_url", "retry_status", "type"]);
    assert.equal(e.type, "repository_authentication_error");
    assert.equal(e.repository_url, "https://github.com/org/repo");
    assert.deepEqual(e.retry_status, { type: "retrying" });
    assert.ok(!String(e.message).includes("camelrun_ph_"), "a placeholder is not shown");
  });
});

describe("github_repository resources: the session-create rollout check", () => {
  it("is 503 sandbox_policy_unconfirmed when the agent's object stored other bindings (e.g. dropped ghEnv), else nothing", () => {
    const gh = githubBinding("sesrsc_01First", true);
    const other = githubBinding("sesrsc_01Second");
    assert.equal(egressSecretsUnconfirmed(undefined, []), null, "nothing sent: nothing to confirm");
    assert.equal(egressSecretsUnconfirmed([gh, other], [other, gh]), null, "the same bindings in another order");
    assert.equal(egressSecretsUnconfirmed(null, undefined), null);
    const { ghEnv: _g, ...dropped } = gh;
    for (const stored of [[dropped, other], [other], undefined]) {
      const err = egressSecretsUnconfirmed([gh, other], stored as EgressSecretBinding[] | undefined);
      assert.ok(err);
      assert.equal(err.status, 503);
      assert.equal(err.code, "sandbox_policy_unconfirmed");
      assert.ok(!err.message.includes("camelrun_ph_"), "no placeholder in the message");
    }
  });
});
