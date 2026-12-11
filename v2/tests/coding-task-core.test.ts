/**
 * The coding handoff's core (lib/coding-task.ts, lib/github-repos.ts `credential` references): the coder preset,
 * repository and task-id parsing, the default budget, branch names (the diff and patch are tests/run-artifacts.test.ts),
 * and a repository token that is a stored credential, resolved by key, substituted by the egress gateway on
 * github.com/api.github.com only, followed live through a rotation and a delete.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import {
  CODER_DEFAULT_MODEL,
  CODER_INSTRUCTIONS,
  CODER_OUTPUT_SCHEMA,
  CODER_PATCH_OUTPUT_SCHEMA,
  CODER_PATCH_PRESET,
  CODER_PRESET,
  coderAgentInput,
  coderAgentKey,
  coderAgentMatches,
  coderOutput,
  coderRunInput,
  coderTaskPrompt,
  codingTaskView,
  delegateBudget,
  DELEGATE_DEFAULT_BUDGET_USD,
  DELEGATE_MAX_BUDGET_USD,
  getPreset,
  githubCredentialCandidates,
  isSafeRefName,
  missingGitHubCredentialMessage,
  normalizeCodingMode,
  parseRepoRef,
  PRESETS,
  resolveCodingPreset,
  taskBranch,
} from "../worker/src/lib/coding-task.ts";
import { startCodingTask, waitForCodingRunCapped } from "../worker/src/coding-tasks.ts";
import { registerCodingTools } from "../worker/src/hosted-mcp-coding.ts";
import {
  assertAgentSupportsGitHubRepos,
  normalizeGitHubReposInput,
  planAgentGitHubRepos,
  referencesGitHubCredential,
  resolveGitHubRepoCredentials,
  storeGitHubToken,
} from "../worker/src/lib/github-repos.ts";
import { NS_CREDENTIAL, NS_CREDENTIAL_KEY } from "../worker/src/credentials/native.ts";
import { sealCredentialValue } from "../worker/src/credentials/store.ts";
import { resolveEgressCredentials } from "../worker/src/compat/vaults.ts";
import { substituteEgressSecrets } from "../worker/src/lib/egress-secrets.ts";
import { assertMayUseStoredCredentials } from "../worker/src/credentials/github-use.ts";
import type { Env, RunRecord } from "../worker/src/types.ts";

const env = { VAULT_SECRET: "unit-vault-secret-for-coding-task-core" } as unknown as Env;
const PAT = `github_pat_${"A1b2C3d4".repeat(5)}`;
const PAT2 = `github_pat_${"Z9y8X7w6".repeat(5)}`;

const errorWith = (status: number, code: string, re?: RegExp) => (e: Error & { status?: number; code?: string }) =>
  e.status === status && e.code === code && (!re || re.test(e.message));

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

/** A native credential as `PUT /v2/credentials/:key` stores it (claim by key, record by id, sealed value). */
async function putCredential(tenant: ReturnType<typeof memoryTenant>, key: string, id: string, value: string, allowedHosts: string[]) {
  const sealed = await sealCredentialValue(env, "tenant-1", "v2", id, value);
  tenant.docs.set(`${NS_CREDENTIAL_KEY}/${key}`, { credential_id: id });
  tenant.docs.set(`${NS_CREDENTIAL}/${id}`, {
    credential: { id, key, env_name: "GITHUB_PAT", allowed_hosts: allowedHosts, inject: { header: true, query: false, body: false, basic: false }, description: null, metadata: {}, created_at: 1, updated_at: 1, rotated_at: 1, sealed },
  });
}

describe("coder preset", () => {
  it("is files+bash, asks for a branch/tests/PR, answers {prUrl, branch, summary, testsPassed}, on a non-claude default model", () => {
    assert.deepEqual(CODER_PRESET.builtins, ["files", "bash"]);
    assert.equal(CODER_PRESET.slug, "camelrun/coder");
    assert.equal(CODER_PRESET.model, CODER_DEFAULT_MODEL);
    assert.equal(CODER_DEFAULT_MODEL, "azure/gpt-6.2-sol");
    for (const p of Object.values(PRESETS)) assert.doesNotMatch(p.model, /claude|anthropic/i, `${p.slug} default model`);
    assert.deepEqual([...CODER_OUTPUT_SCHEMA.required].sort(), ["branch", "prUrl", "summary", "testsPassed"]);
    for (const phrase of [/camelrun\//, /AGENTS\.md/, /CLAUDE\.md/, /tests/, /gh pr create/, /5 lines/]) assert.match(CODER_PRESET.instructions, phrase);
    assert.equal(getPreset(undefined), CODER_PRESET);
    assert.equal(getPreset("coder"), CODER_PRESET);
    assert.equal(getPreset("camelrun/coder"), CODER_PRESET);
    assert.equal(getPreset("coder-patch"), CODER_PATCH_PRESET);
    assert.equal(getPreset("camelrun/coder-patch"), CODER_PATCH_PRESET);
    assert.throws(() => getPreset("camelrun/nope"), errorWith(404, "preset_not_found", /camelrun\/coder/));
  });

  it("pins PR-mode CODER_INSTRUCTIONS, CODER_PRESET.description, and CODER_OUTPUT_SCHEMA descriptions byte-for-byte (M-a)", () => {
    // Changing CODER_INSTRUCTIONS changes `coderAgentMatches`, which re-upserts every existing `coder-<owner>--<repo>`
    // customer agent on the next task and causes busy ones to fail with 409 agent_busy instead of queueing.
    const pinnedInstructions = [
      "You are a careful software engineer working in a GitHub repository cloned into your workspace.",
      "For each task:",
      "1. Start from the repository's up-to-date default branch: `git fetch origin` then `git checkout -B <branch> origin/HEAD`, with the branch name the task gives (it starts with `camelrun/`). Never commit to the default branch.",
      "2. Read the repository's conventions first: AGENTS.md, CLAUDE.md, CONTRIBUTING.md and the README, where they exist, and follow them.",
      "3. Make the change, small and focused on the task.",
      "4. Run the repository's tests (or the subset that covers the change) and fix what your change broke. If there are no tests or they cannot run here, say so.",
      "5. Commit with a clear message, `git push -u origin <branch>`, and open a pull request with `gh pr create` (title and body describing the change and how it was tested).",
      "6. Reply with the pull request's URL and a summary of at most 5 lines.",
      "Never print, echo or upload GH_TOKEN, GITHUB_TOKEN or any other credential variable.",
    ].join("\n");
    assert.equal(CODER_INSTRUCTIONS, pinnedInstructions);
    assert.equal(CODER_PRESET.instructions, pinnedInstructions);
    assert.equal(
      createHash("sha256").update(CODER_INSTRUCTIONS).digest("hex"),
      "29a10de8ea2fa3abeea329b2af858a6ae2d85aacc9559ce9e2bd492f82cbb196",
    );
    assert.equal(
      CODER_PRESET.description,
      "Works on a new branch camelrun/<task>, follows the repository's AGENTS.md/CLAUDE.md, runs its tests, commits, pushes and opens a pull request; answers {prUrl, branch, summary, testsPassed}.",
    );
    assert.equal(CODER_OUTPUT_SCHEMA.properties.prUrl.description, "The pull request's URL, or null when none was opened");
    assert.equal(CODER_OUTPUT_SCHEMA.properties.branch.description, "The branch the change was pushed to");
    assert.equal(CODER_OUTPUT_SCHEMA.properties.summary.description, "At most 5 lines: what changed and why");
    assert.equal(CODER_OUTPUT_SCHEMA.properties.testsPassed.description, "Whether the repository's tests passed; null when there are none or they could not run");
  });

  it("defines camelrun/coder-patch with no prUrl, local-only instructions, and non-claude default model", () => {
    assert.deepEqual(CODER_PATCH_PRESET.builtins, ["files", "bash"]);
    assert.equal(CODER_PATCH_PRESET.slug, "camelrun/coder-patch");
    assert.equal(CODER_PATCH_PRESET.model, CODER_DEFAULT_MODEL);
    assert.deepEqual([...CODER_PATCH_OUTPUT_SCHEMA.required].sort(), ["base", "branch", "head", "summary", "testsPassed"]);
    assert.equal("prUrl" in CODER_PATCH_OUTPUT_SCHEMA.properties, false);
    assert.match(CODER_PATCH_PRESET.instructions, /NEVER run `git push`/);
    assert.match(CODER_PATCH_PRESET.instructions, /task_artifacts/);
    assert.equal(resolveCodingPreset(undefined, "pr"), CODER_PRESET);
    assert.equal(resolveCodingPreset(undefined, "patch"), CODER_PATCH_PRESET);
    assert.equal(resolveCodingPreset("camelrun/coder", "pr"), CODER_PRESET);
    assert.equal(resolveCodingPreset("camelrun/coder-patch", "patch"), CODER_PATCH_PRESET);
    assert.throws(() => resolveCodingPreset("camelrun/coder", "patch"), errorWith(400, "invalid_request", /mode: "pr"/));
    assert.throws(() => resolveCodingPreset("camelrun/coder-patch", "pr"), errorWith(400, "invalid_request", /mode: "patch"/));
  });
});

describe("coding task mode, keys, error message, and patch result shape", () => {
  it("defaults mode to pr, accepts patch, and rejects unknown modes with 400 invalid_coding_mode", () => {
    assert.equal(normalizeCodingMode(undefined), "pr");
    assert.equal(normalizeCodingMode("pr"), "pr");
    assert.equal(normalizeCodingMode("patch"), "patch");
    for (const bad of ["push", "", null, 123, true]) {
      assert.throws(() => normalizeCodingMode(bad), errorWith(400, "invalid_coding_mode", /"pr" or "patch"/));
    }
  });

  it("isolates pr and patch agent keys per repo, even for tricky names and long keys", async () => {
    assert.equal(await coderAgentKey(parseRepoRef("Acme/App"), "pr"), "coder-acme--app");
    assert.equal(await coderAgentKey(parseRepoRef("Acme/App"), "patch"), "patch-acme--app");
    assert.notEqual(await coderAgentKey(parseRepoRef("owner/app-patch"), "pr"), await coderAgentKey(parseRepoRef("owner/app"), "patch"));
    assert.notEqual(await coderAgentKey(parseRepoRef("patch-owner/app"), "pr"), await coderAgentKey(parseRepoRef("owner/app"), "patch"));
    const longPr = await coderAgentKey(parseRepoRef(`acme/${"x".repeat(100)}`), "pr");
    const longPatch = await coderAgentKey(parseRepoRef(`acme/${"x".repeat(100)}`), "patch");
    assert.ok(longPatch.length <= 80 && /-[0-9a-f]{12}$/.test(longPatch), longPatch);
    assert.notEqual(longPr, longPatch);
  });

  it("builds read-only agent config for patch mode and checks readOnly when matching existing agents", () => {
    const repo = parseRepoRef("acme/app");
    const wantPublic = coderAgentInput({ preset: CODER_PATCH_PRESET, repo, credential: null, mode: "patch" });
    assert.deepEqual(wantPublic, {
      model: CODER_DEFAULT_MODEL,
      instructions: CODER_PATCH_PRESET.instructions,
      builtins: ["files", "bash"],
      githubRepos: [{ url: "https://github.com/acme/app", readOnly: true, credential: null }],
    });
    const publicState = {
      model: wantPublic.model,
      instructions: wantPublic.instructions,
      builtins: ["files", "bash"],
      githubRepos: [{ url: repo.url, readOnly: true, mountPath: "/workspace/app" }],
    };
    assert.equal(coderAgentMatches(publicState, wantPublic), true);
    assert.equal(coderAgentMatches({ ...publicState, githubRepos: [{ url: repo.url, mountPath: "/workspace/app" }] }, wantPublic), false);
    assert.equal(coderAgentMatches({ ...publicState, githubRepos: [{ url: repo.url, readOnly: true, credential: "gh", mountPath: "/workspace/app" }] }, wantPublic), false);

    const run = coderRunInput({ task: "Fix it", repo, branch: "camelrun/fix-it-abcd", budgetUsd: 1, preset: CODER_PATCH_PRESET, mode: "patch" });
    assert.match(run.prompt, /Mode: patch-only \(read-only clone, pushing disabled\)/);
    assert.equal(run.outputSchema, CODER_PATCH_PRESET.outputSchema);
  });

  it("extracts head and base commits in patch mode and omits prUrl even if output carried one", () => {
    const run = {
      id: "run_2",
      status: "completed",
      text: "done",
      usage: { costUsd: 0.02 },
      error: null,
      filesChanged: ["/workspace/app/src.ts"],
      output: {
        prUrl: "https://github.com/acme/app/pull/99",
        branch: "camelrun/fix-1234",
        head: "ABCDEF0123456789ABCDEF0123456789ABCDEF01",
        base: "0123456789abcdef0123456789abcdef01234567",
        summary: "Committed locally.",
        testsPassed: true,
      },
    } as unknown as RunRecord;
    const view = codingTaskView("patch-acme--app", run, { mode: "patch" });
    assert.deepEqual(view, {
      taskId: "run:patch-acme--app:run_2",
      agentKey: "patch-acme--app",
      runId: "run_2",
      status: "completed",
      done: true,
      mode: "patch",
      branch: "camelrun/fix-1234",
      head: "abcdef0123456789abcdef0123456789abcdef01",
      base: "0123456789abcdef0123456789abcdef01234567",
      summary: "Committed locally.",
      testsPassed: true,
      filesChanged: ["/workspace/app/src.ts"],
      costUsd: 0.02,
    });
    assert.equal("prUrl" in view, false);
    assert.deepEqual(coderOutput({ head: "not-a-sha", base: "abc" }, "patch"), {});
  });

  it("missingGitHubCredentialMessage explains an agent cannot store credentials, how a person stores one, and patch mode", () => {
    const prMsg = missingGitHubCredentialMessage({
      repoUrl: "https://github.com/acme/app",
      candidates: ["github-acme-app", "github-acme", "github"],
      publicOrigin: "https://run.example",
      mode: "pr",
    });
    assert.match(prMsg, /An agent cannot store credentials/);
    assert.match(prMsg, /A person must store a fine-grained GitHub personal access token/);
    assert.match(prMsg, /Contents and Pull requests: Read and write/);
    assert.match(prMsg, /outside the agent's chat/);
    assert.match(prMsg, /connected apps cannot manage credentials/);
    assert.match(prMsg, /curl -X PUT https:\/\/run\.example\/v2\/credentials\/github-acme-app/);
    assert.match(prMsg, /mode: "patch"/);
    assert.match(prMsg, /public repository/i);

    const patchMsg = missingGitHubCredentialMessage({
      repoUrl: "https://github.com/acme/private",
      candidates: ["github-acme-private", "github-acme", "github"],
      publicOrigin: "https://run.example",
      mode: "patch",
    });
    assert.match(patchMsg, /An agent cannot store credentials/);
    assert.match(patchMsg, /fine-grained GitHub personal access token/);
    assert.match(patchMsg, /outside the agent's chat/);
    assert.match(patchMsg, /not found, or private/);
    assert.match(patchMsg, /Contents: Read-only/);
    assert.match(patchMsg, /mode: "patch"/);
  });

  it("preserves an existing private-repo credential in patch mode when visibility probe returns unknown", async () => {
    let upserts = 0;
    let startedRunInput: Record<string, unknown> | null = null;
    const agentState = {
      model: CODER_DEFAULT_MODEL,
      instructions: CODER_PATCH_PRESET.instructions,
      builtins: ["files", "bash"],
      githubRepos: [{ url: "https://github.com/acme/private", readOnly: true, credential: "github-acme-private", mountPath: "/workspace/private" }],
    };
    const fakeAgentStub = {
      getState: async () => agentState,
      startRun: async (body: Record<string, unknown>) => {
        startedRunInput = body;
        return { id: "run_1", status: "running", text: "", output: null, usage: { costUsd: 0 }, error: null } as unknown as RunRecord;
      },
    };
    const fakeTenantStub = {
      resolveAgent: async () => ({ id: "agt_patch_priv", key: "patch-acme--private" }),
      authorizeAndPrepareRun: async () => ({ agentId: "agt_patch_priv", slotAcquired: false }),
      oauthGrantMayUseCredentials: async () => true,
    };
    const fakeEnv = {
      ...env,
      AGENT_DO: { idFromName: (id: string) => id, get: () => fakeAgentStub },
      TENANT_DO: { idFromName: (id: string) => id, get: () => fakeTenantStub },
    } as unknown as Env;

    const res = await startCodingTask({
      env: fakeEnv,
      ctx: { waitUntil: () => {} },
      auth: { kind: "tenant", tenantId: "tenant-1", scopes: ["agent:admin", "agent:run", "credential:read"] },
      runCreds: { kind: "tenant", tenantId: "tenant-1", tokenHash: "h" },
      tenantStub: fakeTenantStub as never,
      publicOrigin: "https://run.example",
      upsertAgent: async () => { upserts++; return { id: "agt_patch_priv", key: "patch-acme--private", model: CODER_DEFAULT_MODEL }; },
      probePublicRepo: async () => "unknown",
    }, { repo: "acme/private", task: "Fix it", mode: "patch" });

    assert.equal(upserts, 0, "existing credentialed agent is preserved without re-upsert");
    assert.equal(res.credential, "github-acme-private");
    assert.ok(startedRunInput);

    // Caller without credential scope is still refused before touching the existing credentialed agent.
    await assert.rejects(startCodingTask({
      env: fakeEnv,
      ctx: { waitUntil: () => {} },
      auth: { kind: "tenant", tenantId: "tenant-1", scopes: ["agent:admin", "agent:run"] },
      runCreds: { kind: "tenant", tenantId: "tenant-1", tokenHash: "h" },
      tenantStub: fakeTenantStub as never,
      publicOrigin: "https://run.example",
      upsertAgent: async () => { upserts++; return { id: "agt_patch_priv", key: "patch-acme--private", model: CODER_DEFAULT_MODEL }; },
      probePublicRepo: async () => "unknown",
    }, { repo: "acme/private", task: "Fix it", mode: "patch" }), errorWith(403, "forbidden", /credential:read/));

    // When no agent exists yet and probe returns unknown: look up stored candidates; use one if found, else 503 github_probe_unavailable.
    const makeFreshTenant = (tenantStore: ReturnType<typeof memoryTenant>) => {
      let compatGets = 0;
      const stub = {
        resolveAgent: async () => null,
        authorizeAndPrepareRun: async () => ({ agentId: "agt_patch_new", slotAcquired: false }),
        oauthGrantMayUseCredentials: async () => true,
        compatGetMany: async (ns: string, ids: string[]) => {
          compatGets++;
          return tenantStore.compatGetMany(ns, ids);
        },
      };
      return {
        stub,
        compatGets: () => compatGets,
        env: {
          ...env,
          AGENT_DO: { idFromName: (id: string) => id, get: () => fakeAgentStub },
          TENANT_DO: { idFromName: (id: string) => id, get: () => stub },
        } as unknown as Env,
      };
    };

    const withCredStore = memoryTenant();
    await putCredential(withCredStore, "github-acme-priv", "crd_priv", PAT, ["github.com"]);
    const withCred = makeFreshTenant(withCredStore);
    const upsertedInputs: Array<Record<string, unknown>> = [];
    const foundOnUnknown = await startCodingTask({
      env: withCred.env,
      ctx: { waitUntil: () => {} },
      auth: { kind: "tenant", tenantId: "tenant-1", scopes: ["agent:admin", "agent:run", "credential:read"] },
      runCreds: { kind: "tenant", tenantId: "tenant-1", tokenHash: "h" },
      tenantStub: withCred.stub as never,
      publicOrigin: "https://run.example",
      upsertAgent: async (args) => { upsertedInputs.push(args); return { id: "agt_patch_new", key: String(args.key), model: CODER_DEFAULT_MODEL }; },
      probePublicRepo: async () => "unknown",
    }, { repo: "acme/priv", task: "Fix it", mode: "patch" });
    assert.equal(foundOnUnknown.credential, "github-acme-priv");
    assert.equal(upsertedInputs.length, 1);

    // Authorized caller with no stored credential gets retryable 503 github_probe_unavailable with store hint (L-b).
    const emptyStore = memoryTenant();
    const noCred = makeFreshTenant(emptyStore);
    await assert.rejects(startCodingTask({
      env: noCred.env,
      ctx: { waitUntil: () => {} },
      auth: { kind: "tenant", tenantId: "tenant-1", scopes: ["agent:admin", "agent:run", "credential:read"] },
      runCreds: { kind: "tenant", tenantId: "tenant-1", tokenHash: "h" },
      tenantStub: noCred.stub as never,
      publicOrigin: "https://run.example",
      upsertAgent: async () => ({ id: "agt_patch_new", key: "patch-acme--priv", model: CODER_DEFAULT_MODEL }),
      probePublicRepo: async () => "unknown",
    }, { repo: "acme/priv", task: "Fix it", mode: "patch" }), errorWith(
      503,
      "github_probe_unavailable",
      /timed out or failed transiently[\s\S]*An agent cannot store credentials\. A person must store a fine-grained GitHub personal access token for https:\/\/github\.com\/acme\/priv \(Contents: Read-only\)[\s\S]*PUT https:\/\/run\.example\/v2\/credentials\/github-acme-priv/,
    ));

    // Busy agent needing a different model returns actionable 409 agent_busy naming get_run and queue fallback (M-a).
    const busyStub = {
      getState: async () => ({
        model: CODER_DEFAULT_MODEL,
        instructions: CODER_INSTRUCTIONS,
        builtins: ["files", "bash"],
        githubRepos: [{ url: "https://github.com/acme/app", credential: "github-acme-priv", mountPath: "/workspace/app" }],
        status: "running",
        activeRunId: "run_active",
      }),
    };
    const busyTenant = {
      resolveAgent: async () => ({ id: "agt_busy", key: "coder-acme--app" }),
      oauthGrantMayUseCredentials: async () => true,
      compatGetMany: async (ns: string, ids: string[]) => withCredStore.compatGetMany(ns, ids),
    };
    const busyEnv = { ...env, AGENT_DO: { idFromName: (id: string) => id, get: () => busyStub }, TENANT_DO: { idFromName: (id: string) => id, get: () => busyTenant } } as unknown as Env;
    await assert.rejects(startCodingTask({
      env: busyEnv,
      ctx: { waitUntil: () => {} },
      auth: { kind: "tenant", tenantId: "tenant-1", scopes: ["agent:admin", "agent:run", "credential:read"] },
      runCreds: { kind: "tenant", tenantId: "tenant-1", tokenHash: "h" },
      tenantStub: busyTenant as never,
      publicOrigin: "https://run.example",
      upsertAgent: async () => ({ id: "agt_busy", key: "coder-acme--app", model: "mock/default" }),
    }, { repo: "acme/app", task: "Fix it", credential: "github-acme-priv", model: "mock/default" }), errorWith(
      409,
      "agent_busy",
      /get_run \{ agent: "coder-acme--app", runId: "run_active" \}.*or leave model and credential as they are to queue behind it/,
    ));

    // Caller without credential scope gets 503 github_probe_unavailable and never reads stored credentials.
    const unscoped = makeFreshTenant(withCredStore);
    await assert.rejects(startCodingTask({
      env: unscoped.env,
      ctx: { waitUntil: () => {} },
      auth: { kind: "tenant", tenantId: "tenant-1", scopes: ["agent:admin", "agent:run"] },
      runCreds: { kind: "tenant", tenantId: "tenant-1", tokenHash: "h" },
      tenantStub: unscoped.stub as never,
      publicOrigin: "https://run.example",
      upsertAgent: async () => ({ id: "agt_patch_new", key: "patch-acme--priv", model: CODER_DEFAULT_MODEL }),
      probePublicRepo: async () => "unknown",
    }, { repo: "acme/priv", task: "Fix it", mode: "patch" }), errorWith(503, "github_probe_unavailable"));
    assert.equal(unscoped.compatGets(), 0);
  });

  it("always starts runs with wait: false in core while MCP followRun caps wait per adapter (H1)", async () => {
    const startRunBodies: Array<Record<string, unknown>> = [];
    const followWaitMs: number[] = [];
    const handlers = new Map<string, (args: Record<string, unknown>, extra: { signal: AbortSignal }) => Promise<unknown>>();
    const tenantStore = memoryTenant();
    await putCredential(tenantStore, "github-acme-app", "crd_app", PAT, ["github.com"]);

    const fakeAgentStub = {
      startRun: async (body: Record<string, unknown>) => {
        startRunBodies.push(body);
        return {
          id: `run_${startRunBodies.length}`,
          status: "running",
          text: "",
          output: null,
          usage: { costUsd: 0 },
          error: null,
        } as unknown as RunRecord;
      },
    };
    const fakeTenantStub = {
      resolveAgent: async () => null,
      authorizeAndPrepareRun: async () => ({ agentId: "agt_1", slotAcquired: false }),
      compatGetMany: (ns: string, ids: string[]) => tenantStore.compatGetMany(ns, ids),
      oauthGrantMayUseCredentials: async () => true,
    };
    const fakeEnv = {
      ...env,
      AGENT_DO: { idFromName: (id: string) => id, get: () => fakeAgentStub },
      TENANT_DO: { idFromName: (id: string) => id, get: () => fakeTenantStub },
    } as unknown as Env;

    registerCodingTools({
      env: fakeEnv,
      ctx: { waitUntil: () => {} },
      auth: { kind: "tenant", tenantId: "tenant-1", scopes: ["agent:admin", "agent:run", "credential:read"] },
      runCreds: { kind: "tenant", tenantId: "tenant-1", tokenHash: "h" },
      tenantStub: fakeTenantStub as never,
      publicOrigin: "https://run.example",
      register: ((name, _title, _desc, _schema, _ann, handler) => {
        handlers.set(name, handler as (args: Record<string, unknown>, extra: { signal: AbortSignal }) => Promise<unknown>);
      }),
      upsertAgent: async (args) => ({ id: "agt_1", key: String(args.key), model: CODER_DEFAULT_MODEL }),
      followRun: async (_stub, agent, run, waitMs) => {
        followWaitMs.push(waitMs);
        return { agentId: agent.id, agentKey: agent.key, runId: run.id, status: "running", taskId: `run:${agent.key}:${run.id}` };
      },
    });

    const delegate = handlers.get("delegate_task")!;
    assert.ok(delegate);
    const ac = new AbortController();

    const prRes = await delegate({ repo: "acme/app", task: "Long PR task", wait: true }, { signal: ac.signal }) as Record<string, unknown>;
    assert.equal(prRes.status, "running");
    assert.equal(startRunBodies[0]!.wait, false, "MCP delegate_task with wait: true must start run with wait: false");
    assert.equal(followWaitMs[0], 45_000, "MCP adapter caps wait via followRun");

    const patchRes = await delegate({
      repo: "acme/app",
      task: "Long patch task",
      mode: "patch",
      credential: "github-acme-app",
      wait: true,
      waitSeconds: 10,
    }, { signal: ac.signal }) as Record<string, unknown>;
    assert.equal(patchRes.status, "running");
    assert.equal(startRunBodies[1]!.wait, false, "MCP patch task with wait: true must start run with wait: false");
    assert.equal(followWaitMs[1], 10_000);

    // Even direct callers of startCodingTask cannot force startRun wait: true.
    await startCodingTask({
      env: fakeEnv,
      ctx: { waitUntil: () => {} },
      auth: { kind: "tenant", tenantId: "tenant-1", scopes: ["agent:admin", "agent:run"] },
      runCreds: { kind: "tenant", tenantId: "tenant-1", tokenHash: "h" },
      tenantStub: fakeTenantStub as never,
      publicOrigin: "https://run.example",
      upsertAgent: async (args) => ({ id: "agt_1", key: String(args.key), model: CODER_DEFAULT_MODEL }),
      probePublicRepo: async () => "public",
    }, { repo: "acme/public", task: "Public patch task", mode: "patch", wait: true } as unknown as Parameters<typeof startCodingTask>[1]);
    assert.equal(startRunBodies[2]!.wait, false);
  });

  it("waitForCodingRunCapped stops at deadline, returns settled runs early, and honors client abort (L-a)", async () => {
    const runningRun = { id: "run_w", status: "running", text: "", output: null, usage: { costUsd: 0 }, error: null } as unknown as RunRecord;
    const settledRun = { ...runningRun, status: "completed", text: "ok" } as unknown as RunRecord;

    // 1. Stays running past waitMs -> returns running once cap elapses.
    const t0 = Date.now();
    const timedOut = await waitForCodingRunCapped({ getRun: async () => runningRun } as never, runningRun, 300);
    assert.equal(timedOut.status, "running");
    assert.ok(Date.now() - t0 >= 250, `expected >=250ms wait, got ${Date.now() - t0}`);

    // 2. Client abort ends a long wait early.
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);
    const t1 = Date.now();
    const aborted = await waitForCodingRunCapped({ getRun: async () => runningRun } as never, runningRun, 10_000, ac.signal);
    assert.equal(aborted.status, "running");
    assert.ok(Date.now() - t1 < 1_500, `expected early abort, took ${Date.now() - t1}ms`);

    // 3. Returns completed immediately when the run settles mid-wait.
    let polls = 0;
    const finished = await waitForCodingRunCapped({ getRun: async () => (++polls >= 2 ? settledRun : runningRun) } as never, runningRun, 10_000);
    assert.equal(finished.status, "completed");
  });

  it("resolves omitted coding-task model to starter-aware default for starter-only accounts while keeping preset model for funded and internal accounts", async () => {
    const runCase = async (profile: Record<string, unknown>, explicitModel?: string) => {
      let upsertedModel: string | undefined;
      const fakeAgentStub = {
        startRun: async () => ({ id: "run_1", status: "running", text: "", output: null, usage: { costUsd: 0 }, error: null } as unknown as RunRecord),
      };
      const fakeTenantStub = {
        resolveAgent: async () => null,
        authorizeAndPrepareRun: async () => ({ agentId: "agt_1", slotAcquired: false }),
        getProfile: async () => profile,
      };
      const fakeEnv = {
        ...env,
        AGENT_DO: { idFromName: (id: string) => id, get: () => fakeAgentStub },
        TENANT_DO: { idFromName: (id: string) => id, get: () => fakeTenantStub },
      } as unknown as Env;
      const started = await startCodingTask({
        env: fakeEnv,
        ctx: { waitUntil: () => {} },
        auth: { kind: "tenant", tenantId: "tenant-1", scopes: ["agent:admin", "agent:run"] },
        runCreds: { kind: "tenant", tenantId: "tenant-1", tokenHash: "h" },
        tenantStub: fakeTenantStub as never,
        publicOrigin: "https://run.example",
        upsertAgent: async (args) => {
          upsertedModel = String(args.model);
          return { id: "agt_1", key: String(args.key), model: upsertedModel };
        },
        probePublicRepo: async () => "public",
      }, { repo: "acme/public", task: "Public patch task", mode: "patch", ...(explicitModel ? { model: explicitModel } : {}) });
      return { upsertedModel, startedModel: started.model };
    };

    const starterOmitted = await runCase({ balanceUsd: 0, starterCreditUsd: 1, effectiveDefaultModel: "azure/gpt-6-luna", starterCreditModel: "azure/gpt-6-luna" });
    assert.equal(starterOmitted.upsertedModel, "azure/gpt-6-luna");
    assert.equal(starterOmitted.startedModel, "azure/gpt-6-luna");

    const starterExplicit = await runCase({ balanceUsd: 0, starterCreditUsd: 1, effectiveDefaultModel: "azure/gpt-6-luna", starterCreditModel: "azure/gpt-6-luna" }, CODER_DEFAULT_MODEL);
    assert.equal(starterExplicit.upsertedModel, CODER_DEFAULT_MODEL);
    assert.equal(starterExplicit.startedModel, CODER_DEFAULT_MODEL);

    const fundedOmitted = await runCase({ balanceUsd: 5, starterCreditUsd: 1, effectiveDefaultModel: "azure/gpt-6-luna", starterCreditModel: "azure/gpt-6-luna" });
    assert.equal(fundedOmitted.upsertedModel, CODER_DEFAULT_MODEL);
    assert.equal(fundedOmitted.startedModel, CODER_DEFAULT_MODEL);

    const internalOmitted = await runCase({ balanceUsd: 0, starterCreditUsd: 1, billingMode: "internal", effectiveDefaultModel: "azure/gpt-6-luna" });
    assert.equal(internalOmitted.upsertedModel, CODER_DEFAULT_MODEL);
    assert.equal(internalOmitted.startedModel, CODER_DEFAULT_MODEL);
  });
});

describe("repository, agent key, credential lookup, budget, branch, task id", () => {
  it("parses owner/name and GitHub URLs, refuses the rest without echoing credentials", () => {
    for (const raw of ["acme/app", "https://github.com/acme/app", "https://github.com/acme/app.git", "github.com/acme/app/", " acme/app "]) {
      assert.deepEqual(parseRepoRef(raw), { owner: "acme", name: "app", url: "https://github.com/acme/app" }, raw);
    }
    // Lowercase: GitHub ignores case, so Acme/App and acme/app are one repository (one agent, clone, token document).
    assert.deepEqual(parseRepoRef("https://github.com/Acme-Co/My.Repo_x"), { owner: "acme-co", name: "my.repo_x", url: "https://github.com/acme-co/my.repo_x" });
    for (const raw of ["acme", "acme/app/extra", "git@github.com:acme/app.git", "http://github.com/acme/app", "ssh://github.com/acme/app", "-x/app", "a--b/app", "acme/..", "https://gitlab.com/acme/app", "https://localhost/app", "https://evil/app", "www.acme/app"]) {
      assert.throws(() => parseRepoRef(raw), errorWith(400, "invalid_request", /repo:/), raw);
    }
    assert.throws(() => parseRepoRef("https://user:secret@github.com/a/b"), (e: Error) => !e.message.includes("secret"));
  });

  it("gives each repository its own agent key, and looks for the repo's, the owner's, then the account's credential", async () => {
    assert.equal(await coderAgentKey(parseRepoRef("Acme/App")), "coder-acme--app");
    assert.notEqual(await coderAgentKey(parseRepoRef("a-b/c")), await coderAgentKey(parseRepoRef("a/b-c")));
    const long = await coderAgentKey(parseRepoRef(`acme/${"x".repeat(100)}`));
    assert.ok(long.length <= 80 && /-[0-9a-f]{12}$/.test(long), long);
    assert.deepEqual(githubCredentialCandidates(parseRepoRef("Acme/my.app")), ["github-acme-my_app", "github-acme", "github"]);
  });

  it("defaults the budget to $1 and caps it", () => {
    assert.equal(DELEGATE_DEFAULT_BUDGET_USD, 1);
    assert.equal(delegateBudget(undefined), 1);
    assert.equal(delegateBudget(0.25), 0.25);
    assert.equal(delegateBudget(DELEGATE_MAX_BUDGET_USD), DELEGATE_MAX_BUDGET_USD);
    for (const bad of [0, -1, DELEGATE_MAX_BUDGET_USD + 0.01, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => delegateBudget(bad), errorWith(400, "invalid_request", /budgetUsd/), String(bad));
    }
  });

  it("names a new, valid camelrun/ branch per task and puts it in the prompt", () => {
    const a = taskBranch("Fix issue #42: the README's install link is broken!");
    assert.match(a, /^camelrun\/fix-issue-42-the-readme-s-[a-z0-9]{4}$/);
    assert.ok(isSafeRefName(a));
    assert.notEqual(taskBranch("same"), taskBranch("same"));
    // A request id names the same branch every time (a retry reports the branch the task was given).
    assert.equal(taskBranch("same", "req-1"), taskBranch("same", "req-1"));
    assert.notEqual(taskBranch("same", "req-1"), taskBranch("same", "req-2"));
    assert.ok(isSafeRefName(taskBranch("same", "req-1")));
    assert.match(taskBranch("✨✨"), /^camelrun\/task-[a-z0-9]{4}$/);
    const prompt = coderTaskPrompt({ task: "  Fix it  ", repo: parseRepoRef("acme/app"), mountPath: "/workspace/app", branch: a });
    assert.match(prompt, /https:\/\/github\.com\/acme\/app \(cloned at \/workspace\/app\)/);
    assert.ok(prompt.includes(`Branch to create for this task: ${a}`));
    assert.ok(prompt.endsWith("Task:\nFix it"));
  });

  it("builds the coder agent from the preset (default model, credential) and each run with the budget as its spend limit", () => {
    const repo = parseRepoRef("acme/app");
    const want = coderAgentInput({ preset: CODER_PRESET, repo, credential: "github-acme-app" });
    assert.deepEqual(want, {
      model: "azure/gpt-6.2-sol", instructions: CODER_PRESET.instructions, builtins: ["files", "bash"],
      githubRepos: [{ url: "https://github.com/acme/app", credential: "github-acme-app" }],
    });
    assert.equal(coderAgentInput({ preset: CODER_PRESET, repo, credential: "k", model: "openrouter/x" }).model, "openrouter/x");
    const state = { model: want.model, instructions: want.instructions, builtins: ["bash", "files"], githubRepos: [{ url: repo.url, credential: "github-acme-app", mountPath: "/workspace/app" }] };
    assert.equal(coderAgentMatches(state, want), true);
    assert.equal(coderAgentMatches({ ...state, model: "mock/default" }, want), false);
    assert.equal(coderAgentMatches({ ...state, githubRepos: [{ ...state.githubRepos[0]!, credential: "github" }] }, want), false);
    assert.equal(coderAgentMatches({ ...state, githubRepos: [] }, want), false);
    const run = coderRunInput({ task: "Fix it", repo, branch: "camelrun/fix-it-abcd", budgetUsd: delegateBudget(undefined), preset: CODER_PRESET, requestId: "r1" });
    assert.equal(run.spendLimitUsd, 1, "the default budget is the run's spend limit");
    assert.equal(run.outputSchema, CODER_PRESET.outputSchema);
    assert.equal(run.idempotencyKey, "r1");
    assert.equal(run.wait, false);
    assert.match(run.prompt, /cloned at \/workspace\/app\)\.\nBranch to create for this task: camelrun\/fix-it-abcd/);
    assert.equal(coderRunInput({ task: "x", repo, branch: "b", budgetUsd: 2.5, preset: CODER_PRESET }).idempotencyKey, undefined);
  });

  it("shows a finished task's PR, branch, summary and cost, ignoring output fields of the wrong shape", () => {
    const run = { id: "run_1", status: "completed", text: "done", usage: { costUsd: 0.03 }, error: null, filesChanged: ["/workspace/app/README.md"],
      output: { prUrl: "https://github.com/acme/app/pull/7", branch: "camelrun/fix-x-ab12", summary: "Fixed the link.", testsPassed: true } } as unknown as RunRecord;
    assert.deepEqual(codingTaskView("coder-acme--app", run), {
      taskId: "run:coder-acme--app:run_1", agentKey: "coder-acme--app", runId: "run_1", status: "completed", done: true,
      branch: "camelrun/fix-x-ab12", prUrl: "https://github.com/acme/app/pull/7", summary: "Fixed the link.", testsPassed: true,
      filesChanged: ["/workspace/app/README.md"], costUsd: 0.03,
    });
    const running = codingTaskView("k", { ...run, status: "running", output: { prUrl: "javascript:alert(1)", branch: "-evil" } } as RunRecord, { branch: "camelrun/x-1234" });
    assert.equal(running.done, false);
    assert.equal(running.prUrl, undefined);
    assert.equal(running.branch, "camelrun/x-1234");
  });
});

describe("githubRepos[].credential: a stored credential as the repository's token", () => {
  it("validates the key, refuses a token and a credential together, and never plans an unresolved one", () => {
    const [r] = normalizeGitHubReposInput([{ url: "https://github.com/acme/app", credential: "github-acme-app" }])!;
    assert.equal(r!.credential, "github-acme-app");
    assert.equal(r!.token, null);
    assert.equal(r!.keepToken, false);
    assert.throws(() => normalizeGitHubReposInput([{ url: "https://github.com/acme/app", credential: "bad key" }]), /githubRepos\[0\]\.credential/);
    assert.throws(() => normalizeGitHubReposInput([{ url: "https://github.com/acme/app", credential: "k", token: PAT }]), /either token or credential/);
    // A token passed as the key is refused without being echoed.
    for (const tok of [PAT, "ghp_abcdefghijklmnopqrstuvwxyz0123456789", "gho_x1", "ghs_x1"]) {
      assert.throws(() => normalizeGitHubReposInput([{ url: "https://github.com/acme/app", credential: tok }]), (e: Error) => /looks like a GitHub token/.test(e.message) && !e.message.includes(tok));
    }
    // `credential: null` clears what is stored (as `token: null` does); leaving both out keeps it.
    assert.equal(normalizeGitHubReposInput([{ url: "https://github.com/acme/app", credential: null }])![0]!.keepToken, false);
    assert.equal(normalizeGitHubReposInput([{ url: "https://github.com/acme/app" }])![0]!.keepToken, true);
    assert.throws(() => planAgentGitHubRepos([r!], undefined, undefined), /was not resolved/);
    assert.equal(referencesGitHubCredential([{ url: "u", credential: "k" }]), true);
    assert.equal(referencesGitHubCredential([{ url: "u", token: PAT }]), false);
    assert.equal(referencesGitHubCredential(null), false);
  });

  it("resolves a key to the stored credential, or refuses with how to store one, or a credential not for GitHub", async () => {
    const tenant = memoryTenant();
    await putCredential(tenant, "github-acme-app", "crd_gh1", PAT, ["github.com", "api.github.com"]);
    await putCredential(tenant, "stripe", "crd_stripe", PAT, ["api.stripe.com"]);
    const repos = normalizeGitHubReposInput([{ url: "https://github.com/acme/app", credential: "github-acme-app" }, { url: "https://github.com/acme/lib" }]);
    const resolved = await resolveGitHubRepoCredentials(tenant, repos, "https://run.example");
    assert.deepEqual(resolved![0]!.credentialRef, { id: "crd_gh1", key: "github-acme-app" });
    assert.equal(resolved![1]!.credentialRef, undefined);
    await assert.rejects(
      resolveGitHubRepoCredentials(tenant, normalizeGitHubReposInput([{ url: "https://github.com/acme/app", credential: "github-missing" }]), "https://run.example"),
      errorWith(404, "github_credential_not_found", /github-missing.*https:\/\/run\.example\/v2\/credentials\/github-missing.*github\.com/),
    );
    await assert.rejects(resolveGitHubRepoCredentials(tenant, normalizeGitHubReposInput([{ url: "https://github.com/acme/app", credential: "stripe" }])), errorWith(400, "github_credential_hosts"));
    // Nothing to resolve: no read.
    assert.equal(await resolveGitHubRepoCredentials({ compatGetMany: async () => { throw new Error("read"); } }, null), null);
  });

  it("stores a reference, not the value; the gateway substitutes the credential's current value on github.com only", async () => {
    const tenant = memoryTenant();
    await putCredential(tenant, "github-acme-app", "crd_gh1", PAT, ["github.com", "api.github.com"]);
    const resolved = await resolveGitHubRepoCredentials(tenant, normalizeGitHubReposInput([{ url: "https://github.com/acme/app", credential: "github-acme-app" }]));
    const plan = planAgentGitHubRepos(resolved, undefined, undefined);
    assert.equal(plan.repos[0]!.hasToken, true);
    assert.equal(plan.repos[0]!.credential, "github-acme-app");
    assert.equal(plan.repos[0]!.ghEnv, true, "GH_TOKEN for gh pr create");
    for (const t of plan.tokens) await storeGitHubToken(env, tenant as never, "tenant-1", "agent_1", t.id, t.token, t.credential);
    const doc = tenant.docs.get(`cma.github_token/${plan.repos[0]!.id}`)!;
    assert.deepEqual((doc.token as Record<string, unknown>).credential_id, "crd_gh1");
    assert.equal((doc.token as Record<string, unknown>).sealed, null);
    assert.ok(!JSON.stringify(doc).includes(PAT));
    const b = plan.bindings[0]!;
    const send = (url: string, headers: Record<string, string>) =>
      substituteEgressSecrets(new Request(url, { headers }), plan.bindings, (bs) => resolveEgressCredentials(env, tenant as never, "tenant-1", bs)) as Promise<Request>;
    assert.equal((await send("https://api.github.com/repos/acme/app/pulls", { authorization: `token ${b.placeholder}` })).headers.get("authorization"), `token ${PAT}`);
    const basic = `Basic ${btoa(`x-access-token:${b.placeholder}`)}`;
    assert.equal((await send("https://github.com/acme/app.git/info/refs", { authorization: basic })).headers.get("authorization"), `Basic ${btoa(`x-access-token:${PAT}`)}`);
    assert.equal((await send("https://api.github.com/user", { "x-github-api-version": b.placeholder })).headers.get("x-github-api-version"), b.placeholder, "only Authorization");
    assert.equal((await send("https://evil.example/x", { authorization: `token ${b.placeholder}` })).headers.get("authorization"), `token ${b.placeholder}`, "never another host");
    // A rotation of the credential reaches the next request; a delete stops it.
    await putCredential(tenant, "github-acme-app", "crd_gh1", PAT2, ["github.com", "api.github.com"]);
    assert.equal((await send("https://api.github.com/user", { authorization: `token ${b.placeholder}` })).headers.get("authorization"), `token ${PAT2}`);
    tenant.docs.delete(`${NS_CREDENTIAL}/crd_gh1`);
    const states = await resolveEgressCredentials(env, tenant as never, "tenant-1", plan.bindings);
    const st = states.get(b.placeholder)!;
    assert.equal(st.ok, false);
    assert.match((st as { reason: string }).reason, /credential 'github-acme-app' was deleted/);
    // Gone, its placeholder still goes to other hosts as it is (only GitHub's get the failed request).
    assert.deepEqual((st as { networking?: { allowed_hosts: string[] } }).networking?.allowed_hosts, ["github.com", "api.github.com"]);
    assert.equal((await send("https://evil.example/x", { authorization: `token ${b.placeholder}` })).headers.get("authorization"), `token ${b.placeholder}`);
  });

  it("only lets the credential reach the GitHub hosts it allows", async () => {
    const tenant = memoryTenant();
    await putCredential(tenant, "gh-git-only", "crd_g", PAT, ["github.com"]);
    const plan = planAgentGitHubRepos(await resolveGitHubRepoCredentials(tenant, normalizeGitHubReposInput([{ url: "https://github.com/acme/app", credential: "gh-git-only" }])), undefined, undefined);
    for (const t of plan.tokens) await storeGitHubToken(env, tenant as never, "tenant-1", "agent_1", t.id, t.token, t.credential);
    const st = (await resolveEgressCredentials(env, tenant as never, "tenant-1", plan.bindings)).get(plan.bindings[0]!.placeholder)!;
    assert.equal(st.ok, true);
    assert.deepEqual((st as { networking: { allowed_hosts: string[] } }).networking.allowed_hosts, ["github.com"]);
  });

  it("keeps a repo's credential on a re-upsert with the same url, and switches it to another key", async () => {
    const tenant = memoryTenant();
    await putCredential(tenant, "a", "crd_a", PAT, ["github.com", "api.github.com"]);
    await putCredential(tenant, "b", "crd_b", PAT2, ["github.com", "api.github.com"]);
    const first = planAgentGitHubRepos(await resolveGitHubRepoCredentials(tenant, normalizeGitHubReposInput([{ url: "https://github.com/acme/app", credential: "a" }])), undefined, undefined);
    const second = planAgentGitHubRepos(await resolveGitHubRepoCredentials(tenant, normalizeGitHubReposInput([{ url: "https://github.com/acme/app", credential: "b" }])), first.repos, first.bindings);
    assert.equal(second.repos[0]!.id, first.repos[0]!.id, "the same repo: no new clone");
    assert.equal(second.bindings[0]!.placeholder, first.bindings[0]!.placeholder, "the same placeholder: no new VM");
    assert.deepEqual(second.tokens, [{ id: first.repos[0]!.id, token: null, credential: { id: "crd_b", key: "b" } }]);
    // `token` and `credential` both left out keeps what is stored, the credential's name included.
    const kept = planAgentGitHubRepos(normalizeGitHubReposInput([{ url: "https://github.com/acme/app" }]), second.repos, second.bindings);
    assert.deepEqual(kept.tokens, []);
    assert.equal(kept.repos[0]!.credential, "b");
  });

  it("refuses credential references for an agent object on code from before them (rollouts)", async () => {
    await assertAgentSupportsGitHubRepos({ githubReposVersion: async () => 1 }, false);
    await assertAgentSupportsGitHubRepos({ githubReposVersion: async () => 1, githubRepoCredentialsVersion: async () => 1 }, true);
    await assert.rejects(
      assertAgentSupportsGitHubRepos({ githubReposVersion: async () => 1 }, true),
      errorWith(503, "github_repos_unavailable", /before githubRepos credential references \(a rollout is in progress\); nothing was changed\. Retry shortly\./),
    );
    await assert.rejects(
      assertAgentSupportsGitHubRepos({ githubReposVersion: async () => 1, githubRepoCredentialsVersion: async (): Promise<number> => { throw new Error("does not implement the method \"githubRepoCredentialsVersion\""); } }, true),
      errorWith(503, "github_repos_unavailable"),
    );
  });
});

describe("who may use stored credentials (before any is read)", () => {
  const stub = (answer: boolean | Error) => {
    const calls: Array<string | null> = [];
    return { calls, oauthGrantMayUseCredentials: async (accountId: string | null) => { calls.push(accountId); if (answer instanceof Error) throw answer; return answer; } };
  };
  it("API keys need credential:read or credential:write; the tenant is not asked", async () => {
    const s1 = stub(true);
    await assert.rejects(assertMayUseStoredCredentials(s1 as never, { kind: "tenant", tenantId: "t", scopes: ["agent:admin", "mcp"] }), errorWith(403, "forbidden", /credential:read/));
    await assert.rejects(assertMayUseStoredCredentials(s1 as never, { kind: "tenant", tenantId: "t", scopes: ["member"], memberGrant: true }), errorWith(403, "forbidden"));
    await assertMayUseStoredCredentials(s1 as never, { kind: "tenant", tenantId: "t", scopes: ["credential:read"] });
    await assertMayUseStoredCredentials(s1 as never, { kind: "tenant", tenantId: "t", scopes: ["*"] });
    assert.deepEqual(s1.calls, []);
  });
  it("an OAuth grant may only when it is a team admin's (or from before teams); older tenant code is a retryable 503", async () => {
    const admin = stub(true);
    await assertMayUseStoredCredentials(admin as never, { kind: "oauth", tenantId: "t", scopes: ["agents"], accountId: "acct_admin" });
    assert.deepEqual(admin.calls, ["acct_admin"]);
    await assert.rejects(assertMayUseStoredCredentials(stub(false) as never, { kind: "oauth", tenantId: "t", scopes: ["agents"], accountId: "acct_member" }), errorWith(403, "forbidden", /team admin/));
    const founder = stub(false);
    await assertMayUseStoredCredentials(founder as never, { kind: "oauth", tenantId: "t", scopes: ["mcp"] });
    assert.deepEqual(founder.calls, [], "a grant without an account is the founder's");
    const old = stub(new Error("The RPC receiver does not implement the method \"oauthGrantMayUseCredentials\"."));
    await assert.rejects(assertMayUseStoredCredentials(old as never, { kind: "oauth", tenantId: "t", scopes: ["agents"], accountId: "a" }), (e: Error & { status?: number; code?: string }) => e.status === 503 && e.code === "do_update_pending");
  });
});
