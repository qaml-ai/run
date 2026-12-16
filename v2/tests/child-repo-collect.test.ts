import { createHash } from "node:crypto";
import { matchCollectGlob, normalizeCollectOptions, normalizeCollectPatterns, normalizeCollectTo } from "../worker/src/lib/child-collect.ts";
import { buildLocalContainers, startContainerWorker } from "./helpers/container-worker.ts";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { provisionChildWorkspace } from "../worker/src/lib/child-branch.ts";
import type { Env } from "../worker/src/types.ts";
import { startLocalCamelfsHarness, teardownAll } from "./helpers/local-camelfs.ts";

const ADMIN_SECRET = "test-child-collect-admin";
const VAULT_SECRET = "test-child-collect-vault-secret-32b!";
const DAEMON_TOKEN = "test-child-collect-daemon-token-32b!";

async function waitForHealth(url: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`Timed out waiting for ${url}: ${String(lastErr)}`);
}

const invalid = { name: "ApiError", status: 400, code: "invalid_request" };
const main = "refs/heads/main";
const sub = /^refs\/heads\/sub\/[^/]+$/;
describe("child workspace options", () => {
  it("trims paths and validates every segment and the limits", () => {
    assert.deepEqual(normalizeCollectPatterns([" foo/**/a?.txt ", " x "]), ["foo/**/a?.txt", "x"]);
    for (const path of ["", " ", "/etc/passwd", "../secret", "a/../b", "a\\b", "a\0b", "x".repeat(513)]) {
      assert.throws(() => normalizeCollectPatterns([path]), {
        ...invalid, message: "collect pattern must be a relative file path or glob of at most 512 characters without empty, '.' or '..' segments, backslashes or controls",
      });
    }
    assert.throws(() => normalizeCollectPatterns([1]), { ...invalid, message: "Each collect pattern must be a string" });
    assert.throws(() => normalizeCollectPatterns(Array(65).fill("a")), {
      ...invalid, message: "collect must be an array of at most 64 strings",
    });
  });
  it("normalizes leading ./", () => {
    assert.deepEqual(normalizeCollectPatterns(["./a/*.ts", "././b.txt"]), ["a/*.ts", "b.txt"]);
    assert.throws(() => normalizeCollectPatterns(["./"]), invalid);
  });
  it("allows empty collect list as a no-op", () => {
    assert.deepEqual(normalizeCollectPatterns([]), []);
    assert.throws(() => normalizeCollectOptions([], "out"), invalid);
  });
  it("treats brackets literally in paths", () => {
    assert.deepEqual(normalizeCollectPatterns(["app/[id]/*.tsx", "a[bc"]), ["app/[id]/*.tsx", "a[bc"]);
    assert.equal(matchCollectGlob("app/[id]/*.tsx", "app/[id]/page.tsx"), true);
    assert.equal(matchCollectGlob("a[bc", "a[bc"), true);
    assert.equal(matchCollectGlob("a[bc", "ab"), false);
  });
  it("checks workspace-relative destinations and requires patterns", () => {
    for (const value of ["", "."]) assert.equal(normalizeCollectTo(value), "");
    assert.equal(normalizeCollectTo(" reports/east/ "), "reports/east");
    assert.equal(normalizeCollectTo(" ./reports/west/ "), "reports/west");
    for (const value of ["../x", "a/../b", "/", "/root"]) assert.throws(() => normalizeCollectTo(value), {
      ...invalid, message: "collectTo must be a workspace-relative directory",
    });
    for (const value of ["a\\b", "a/*"]) assert.throws(() => normalizeCollectTo(value), {
      ...invalid, message: "collectTo must be a directory of at most 512 characters without globs, backslashes or controls",
    });
    for (const patterns of [undefined, []]) assert.throws(() => normalizeCollectOptions(patterns, ""), invalid);
  });
  it("accepts ./ as root", () => assert.equal(normalizeCollectTo("./"), ""));
  it("matches only full paths and crosses directories only at **", () => {
    for (const [pattern, path, expected] of [
      ["a", "a", true], ["a", "ab", false], ["*.ts", "a.ts", true], ["*.ts", "x/a.ts", false],
      ["a?", "ab", true], ["a?", "a", false], ["**/a", "a", true], ["**/a", "dir/a", true],
      ["x/**/a", "x/y/z/a", true], ["x/**/a", "x/y/z/b", false],
    ] as const) assert.equal(matchCollectGlob(pattern, path), expected, path);
  });
  it("avoids exponential wildcard backtracking", () => {
    const input = "a".repeat(20_000);
    const pattern = "*a".repeat(200) + "b";
    const start = performance.now();
    assert.equal(matchCollectGlob(pattern, input), false);
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 50, `wildcard match took ${elapsed}ms`);
  });
  it("none short-circuits before resolving either tenant or lineage bindings", async () => {
    const opts = {
      env: new Proxy({} as Env, { get: () => assert.fail("unexpected lineage access") }),
      tenantStub: new Proxy({} as Parameters<typeof provisionChildWorkspace>[0]["tenantStub"], { get: () => assert.fail("unexpected tenant access") }),
      tenantId: "t", childKey: "child", handleId: "sub_1", branch: "none",
      parent: { repoId: "repo_parent", lineage: null, branch: "refs/heads/topic" },
    };
    assert.deepEqual(await provisionChildWorkspace(opts), { repoId: null, lineage: null, branch: main });
    await assert.rejects(provisionChildWorkspace({ ...opts, forkRepo: true }), invalid);
  });
});

const files = { config: { builtins: ["files"] } };
const llm = { config: { model: "mock/default" } };
const shell = { config: { builtins: ["bash"] } };
const directive = (tool: string, args: unknown) => `[CALL:${tool} ${JSON.stringify(args)}]`;
const readSeed = directive("read", { path: "/workspace/seed.txt" });
const write = (path: string, content: string) => directive("write", { path: "/workspace/" + path, content });
const run = (target: unknown, prompt: string, options = {}) =>
  `wf.run(${JSON.stringify(target)}, ${JSON.stringify(prompt)}, ${JSON.stringify(options)})`;
const tool = (name: string, args: unknown) => `wf.tool("${name}", ${JSON.stringify(args)})`;
describe("child repository inheritance and collection", { timeout: 240_000 }, () => {
  let tempDir: string;
  let containers: Awaited<ReturnType<typeof startLocalCamelfsHarness>>;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-child-collect-"));
    chmodSync(tempDir, 0o711);

    containers = await buildLocalContainers(tempDir, DAEMON_TOKEN, () => workerUrl);

    worker = await startContainerWorker(tempDir, {
      config: "wrangler.child-collect.json",
      name: "camelrun-v2-child-collect-test",
      bucket: "camelrun-camelfs-child-collect",
      codemode: true,
      vars: {
        ADMIN_SECRET,
        VAULT_SECRET,
        CAMELFS_BACKEND: "cloudflare",
        CAMELFS_URL: "",
        CAMELFS_CONTAINER_URL: containers.controlUrl,
        CAMELFS_CONTAINER_TOKEN: DAEMON_TOKEN,
        DEFAULT_MODEL: "mock/default",
        ALLOW_MOCK_MODELS: "1",
        CAMELFS_CHECKPOINT_BATCHES_PER_CALL: "1",
      },
    });
    workerUrl = (await worker.url).origin;
    await waitForHealth(`${workerUrl}/healthz`);
  });

  after(() =>
    teardownAll([
      ["dispose the Worker", () => worker?.dispose()],
      ["stop the camelfs daemons", () => containers?.close()],
      ["remove the temp dir", () => tempDir && rmSync(tempDir, { recursive: true, force: true, maxRetries: 3 })],
    ]),
  );

  async function createTenant(name: string) {
    const { apiKey } = await CamelRun.createTenant({
      baseUrl: workerUrl,
      adminKey: ADMIN_SECRET,
      name,
      initialCreditsUsd: 50,
    });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    return { apiKey, camel };
  }

  async function setup(t: import("node:test").TestContext, name: string, mode: "owned" | "other" | "ro" | "none" = "owned") {
    const { apiKey, camel } = await createTenant(name);
    t.after(() => camel.close());
    async function api(method: string, path: string, body?: unknown, token = apiKey, expected = 200) {
      const response = await fetch(workerUrl + "/v2/" + path, {
        method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = await response.json() as Record<string, any>;
      assert.equal(response.status, expected, `${path}: ${JSON.stringify(json.error)}`);
      return json;
    }
    const config = { model: "mock/default", builtins: ["files", "bash", "workflows", "delegate", "swarm"] };
    const owner = await camel.agents.upsert(mode === "other" || mode === "ro" ? "owner" : "leader", config);
    const repoId: string = mode === "none" ? "" : (await api("PUT", `agents/${owner.id}/repo`)).repoId;
    const host = owner.key === "leader" ? owner : await camel.agents.upsert("leader", {
      ...config, repoId, ...(mode === "ro" ? { workspace: { readOnly: true } } : {}),
    });
    const seed = "committed-" + crypto.randomUUID();
    const commit = repoId && (await camel.repos.write(repoId, { message: "seed", puts: [{ path: "seed.txt", content: seed }] })).commit;
    const refs = async () => {
      const info = await api("GET", "repos/" + repoId);
      assert.equal(info.ownerAgentId, owner.id);
      assert.ok(info.refs.some((r: { name: string }) => r.name === main));
      return info.refs as Array<{ name: string; commit: string; lease?: { holder: string } }>;
    };
    const workflow = async (code: string) => {
      const result = await host.runWorkflow<any>(code);
      assert.equal(result.status, "completed", JSON.stringify(result.error));
      return result.output;
    };
    const evaluate = (expr: string) => workflow(`return await ${expr};`);
    const failure = async (expr: string, code: string, status: number) => {
      const error = await workflow(`try { await ${expr}; } catch (e) { return { code: e.code, status: e.status, message: e.message }; } return null;`);
      assert.equal(error?.code, code, JSON.stringify(error));
      assert.equal(error.status, status, error.message);
    };
    const swarm = async (kind: "map_agents" | "run_agents", target: unknown, prompt: string, opts = {}) => {
      const args = kind === "map_agents" ? { target, items: [prompt] } : { tasks: [{ target, prompt }] };
      const batch = await evaluate(tool(kind, { ...args, ...opts }));
      assert.equal(batch.results[0].status, "completed", JSON.stringify(batch));
      const item = await evaluate(tool("get_swarm_result", { swarmId: batch.swarmId, index: 0 }));
      assert.equal(item.status, "completed", JSON.stringify(item));
      assert.deepEqual(item.collected, batch.results[0].collected);
      return { ...item, swarmId: batch.swarmId };
    };
    return { host, camel, api, seed, commit, repoId, refs, workflow, evaluate, failure, swarm };
  }

  it("direct delegate forks with empty collection fields and inherits the model", async t => {
    const { api, repoId } = await setup(t, "delegate-options");
    await api("PUT", "definitions/helper", { model: "mock/echo", instructions: "Use the seed file." });
    const args = { prompt: "Inspect the seed", definition: "helper", collect: [], collectTo: ".", forkRepo: true, model: "" };
    const turn = async (params: object) => {
      const run = await api("POST", "agents/leader/runs", { prompt: directive("delegate", params), wait: true });
      assert.equal(run.status, "completed", JSON.stringify(run.error));
      assert.equal(run.toolCalls.length, 1);
      assert.equal(run.toolCalls[0].name, "delegate");
      const tree = await api("GET", `agents/leader/runs/${run.id}?include=children`);
      return { run, children: tree.children };
    };
    const { run, children } = await turn(args);
    assert.equal(run.toolCalls[0].ok, true, run.text);
    assert.equal(children.length, 1);
    assert.equal(children[0].status, "completed");
    const child = await api("GET", "agents/" + children[0].agentId);
    assert.ok(child.repoId && child.repoId !== repoId);
    assert.equal(child.model, "mock/echo");
    assert.equal(child.instructions, "Use the seed file.");

    const invalid = await turn({ ...args, collect: ["seed.txt"] });
    assert.equal(invalid.run.toolCalls[0].ok, false);
    assert.match(invalid.run.text, /Cannot collect files when/);
    assert.deepEqual(invalid.children, []);
  });

  it("wf.run, wf.map and both leader tools branch at the committed head and isolate writes", async t => {
    const { camel, repoId, seed, commit, refs, workflow, evaluate, swarm } = await setup(t, "inherit");
    const prompt = write("child.txt", "private") + readSeed;
    const one = await evaluate(run(files, prompt, { keepAgent: true }));
    const mapped = await workflow(`return await wf.map([1,2], (n,i,w) => w.run(${JSON.stringify(files)}, ${JSON.stringify(prompt)}, {keepAgent:true}));`);
    assert.equal(mapped.length, 2);
    const map = await swarm("map_agents", files, prompt, { keepAgents: true });
    const tasks = await swarm("run_agents", files, prompt, { keepAgents: true });
    const pure = await evaluate(run(llm, "no tools", { keepAgent: true }));
    assert.equal(pure.repoId, repoId);
    assert.match(pure.branch, sub);
    await camel.repos.write(repoId, { message: "advance host", puts: [{ path: "seed.txt", content: "later" }] });
    assert.equal((await refs()).find(r => r.name === pure.branch)?.commit, commit);
    const children = [one, ...mapped, map, tasks];
    assert.equal(new Set([pure, ...children].map(c => c.branch)).size, 6);
    for (const child of children) {
      assert.equal(child.repoId, repoId, JSON.stringify(child));
      assert.match(child.branch, sub);
      assert.equal(child.collected, undefined);
      assert.ok(child.text.includes(seed), child.text);
      assert.equal((await camel.repos.read(repoId, { at: child.branch, path: "child.txt" })).content, "private");
      assert.equal((await camel.repos.read(repoId, { at: child.branch, path: "seed.txt" })).content, seed);
    }
    assert.deepEqual((await camel.repos.ls(repoId)).entries.map(e => e.path), ["seed.txt"]);
  });

  it("none detaches workflow, swarm and delegate workers", async t => {
    const { evaluate, swarm, api } = await setup(t, "detach");
    const opts = { branch: "none", keepAgent: true };
    const child = await evaluate(run(llm, "detached", opts));
    assert.equal(child.repoId, null);
    const delegated = await evaluate(tool("delegate", { prompt: "detached", branch: "none" }));
    assert.equal(delegated.status, "completed");
    for (const id of [child.agentId, delegated.childAgentId,
      (await swarm("map_agents", llm, "detached", { branch: "none", keepAgents: true })).agentId,
      (await swarm("run_agents", llm, "detached", { branch: "none", keepAgents: true })).agentId]) {
      assert.equal((await api("GET", "agents/" + id)).repoId, null);
    }
  });

  it("honors shared branches, forks, explicit target repos and existing agents", async t => {
    const { evaluate, repoId, camel, api, seed } = await setup(t, "preserve");
    for (const branch of ["inherit", "shared"]) {
      const shared = await evaluate(run(files, write(branch, "visible"), { branch }));
      assert.equal(shared.repoId, repoId);
      assert.equal(shared.branch, main);
      assert.equal((await camel.repos.read(repoId, { path: branch })).content, "visible");
    }
    for (const expr of [run(files, readSeed, { fork: true, keepAgent: true }), tool("delegate", { prompt: readSeed, forkRepo: true })]) {
      const fork = await evaluate(expr);
      assert.ok(fork.repoId && fork.repoId !== repoId);
      assert.ok(fork.text.includes(seed), fork.text);
    }
    const other = await camel.repos.create({ name: "explicit" });
    const config = { model: "mock/default", repoId: other.repoId };
    await api("PUT", "definitions/explicit", config);
    await camel.agents.upsert("existing-agent", config);
    for (const target of [{ config }, { definition: "explicit" }, "existing-agent"]) {
      assert.equal((await evaluate(run(target, "hello"))).repoId, other.repoId);
    }
    await camel.agents.upsert("bare", { model: "mock/default" });
    assert.equal((await evaluate(run("bare", "hello"))).repoId, null);
  });

  it("leaves unbacked children detached and refuses collection before swarm registration", async t => {
    const { evaluate, api, swarm, failure } = await setup(t, "bare-host", "none");
    assert.equal((await evaluate(run(llm, "hi"))).repoId, null);
    const item = await swarm("map_agents", llm, "hi", { keepAgents: true });
    assert.equal((await api("GET", "agents/" + item.agentId)).repoId, null);
    const ids = async () => (await api("GET", "swarms")).swarms.map((s: { id: string }) => s.id);
    const before = await ids();
    assert.deepEqual(before, [item.swarmId]);
    const collect = ["a.txt"];
    await failure(tool("map_agents", { target: llm, items: ["a"], collect }), "collect_no_host_repo", 400);
    assert.deepEqual(await ids(), before);
    await failure(run(llm, "a", { collect }), "collect_no_host_repo", 400);
    await failure(tool("delegate", { prompt: "a", collect }), "collect_no_host_repo", 400);
  });

  it("inherits read-only policy without creating refs", async t => {
    const { evaluate, repoId, seed, refs, failure, api } = await setup(t, "readonly", "ro");
    const child = await evaluate(run(files, readSeed, { keepAgent: true }));
    assert.equal(child.repoId, repoId);
    assert.equal(child.branch, main);
    assert.ok(child.text.includes(seed), child.text);
    assert.equal((await api("GET", "agents/" + child.agentId)).workspace.readOnly, true);
    await failure(run(files, readSeed, { collect: ["seed.txt"] }), "workspace_read_only", 403);
    assert.deepEqual((await refs()).map(r => r.name), [main]);
  });

  it("aborting the parent stops a spawned child's busy VM and saves its draft", async t => {
    const { host, repoId, camel, api } = await setup(t, "cancel-shell");
    const args = { key: "writer", branch: "draft", prompt: directive("bash", { command: "printf draft > seed.txt && sleep 12 && printf late > seed.txt" }) };
    const run = await host.submit(directive("codemode", { code: `
      const child = JSON.parse(await tools.spawn_agent(${JSON.stringify(args)}));
      return await tools.wait_agent({ childId: child.id });` }));
    const at = "refs/heads/sub/draft";
    const { lineage } = await api("GET", "repos/" + repoId);
    const running = async () => {
      const res = await fetch(`${workerUrl}/v2/internal/camelfs/lineages/${lineage}/vms`, { headers: { "X-Admin-Key": ADMIN_SECRET } });
      assert.equal(res.status, 200);
      const { vms } = await res.json() as { vms: { ref: string; state: string }[] };
      return vms.some(vm => vm.ref === at && vm.state === "running");
    };
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && (!await running() || (await camel.repos.read(repoId, { path: "seed.txt", at })).content !== "draft")) await delay(100);
    assert.ok(await running());
    assert.equal((await camel.repos.read(repoId, { path: "seed.txt", at })).content, "draft");
    await host.abort();
    assert.equal((await host.getRun(run.id)).status, "cancelled");
    assert.equal(await running(), false);
    assert.equal((await camel.repos.read(repoId, { path: "seed.txt", at })).content, "draft");
  });

  it("labels live child previews without changing the bytes and stops warning on settlement before wait_agent", async t => {
    const { host, api, repoId, seed, commit, refs, camel, evaluate } = await setup(t, "live-child");
    const script = (code: string) => directive("codemode", { code });
    const launch = await host.run(script(`return await tools.spawn_agent(${JSON.stringify({
      key: "writer", branch: "section",
      prompt: directive("bash", { command: "printf draft > seed.txt && sleep 10 && printf final > seed.txt" }),
    })});`));
    assert.equal(launch.status, "completed", launch.text);
    const history = await api("GET", `agents/${host.id}/history`);
    const spawn = history.messages.find((m: { role: string }) => m.role === "tool")?.content.nestedCalls?.[0];
    assert.equal(spawn?.name, "spawn_agent", launch.text);
    const handle = JSON.parse(spawn.text);
    assert.match(handle.branchNote, /wait_agent/);
    assert.equal(handle.branch, "refs/heads/sub/section");
    const path = "seed.txt";
    const at = handle.branch;
    // The command has written a draft but has not checkpointed. Its reported head is still the seed commit.
    const deadline = Date.now() + 30_000;
    let live = await camel.repos.read(repoId, { path, at });
    while (live.content !== "draft" && live.content !== "final" && Date.now() < deadline) {
      await delay(50);
      live = await camel.repos.read(repoId, { path, at });
    }
    assert.equal(live.content, "draft");
    assert.equal(live.commit, commit);
    const preview = await host.run([
      directive("read", { path, at }),
      script(`const s = await tools.read(${JSON.stringify({ path, at })});
        if (s !== "draft") throw Error("preview bytes changed: " + s);
        return s;`),
      script('return await tools.repo.list_files({at: "sub/section"});'),
      script(`return await tools.repo.grep_files(${JSON.stringify({ at, pattern: "draft" })});`),
      directive("read", { path, at: commit }),
      directive("read", { path, at: main }),
    ].join(" "));
    assert.equal(preview.status, "completed", preview.text);
    const results = (await host.history({ before: "latest", limit: 30 }))
      .filter(m => m.runId === preview.id && m.role === "tool")
      .map(m => m.content as { toolName: string; text: string; isError?: boolean });
    assert.deepEqual(results.map(r => r.toolName), ["read", "codemode", "codemode", "codemode", "read", "read"], preview.text);
    for (const [i, r] of results.entries()) {
      assert.ok(!r.isError, r.text);
      if (i >= 4) {
        assert.ok(r.text.includes(seed), r.text);
        assert.doesNotMatch(r.text, /still running|partial snapshot|wait_agent/i);
        continue;
      }
      assert.match(r.text, i === 2 ? /seed\.txt/ : /draft/);
      assert.match(r.text, /still running/i);
      assert.match(r.text, /partial snapshot/i);
      assert.match(r.text, /wait_agent/);
      assert.match(r.text, /re-read/i);
      assert.ok(r.text.includes(commit), r.text);
    }

    // The parent's handle still says running. Check the actual run before the first wait.
    const childPath = `agents/${handle.childAgentId}/runs/${handle.runId}`;
    let child = await api("GET", childPath);
    while (child.status === "running" && Date.now() < deadline) {
      await delay(200);
      child = await api("GET", childPath);
    }
    assert.equal(child.status, "completed", JSON.stringify(child.error));
    const finished = await host.run(directive("read", { path, at }));
    assert.match(finished.text, /final/);
    assert.doesNotMatch(finished.text, /still running|partial snapshot|wait_agent/i);
    const waited = await evaluate(tool("wait_agent", { childId: handle.id, runId: handle.runId }));
    assert.equal(waited.status, "completed");
    assert.equal(waited.branch, at);
    assert.equal(waited.repoId, repoId);
    assert.match(waited.branchNote, /headCommit/);
    assert.equal(waited.headCommit, (await refs()).find(r => r.name === at)!.commit);
    assert.notEqual(waited.headCommit, commit);
    // Waiting again on the old run observes the current ref but must not move the handle back.
    const next = await evaluate(tool("send_message", { childId: handle.id, prompt: write(path, "next"), wait: true }));
    assert.equal(next.status, "completed", JSON.stringify(next.error));
    const old = await evaluate(tool("wait_agent", { childId: handle.id, runId: handle.runId }));
    assert.equal(old.id, handle.runId);
    assert.match(old.branchNote, /later run/);
    const latest = await evaluate(tool("wait_agent", { childId: handle.id }));
    assert.equal(latest.id, next.id);
    assert.equal(old.headCommit, latest.headCommit);
    assert.equal((await camel.repos.read(repoId, { path, at: latest.headCommit })).content, "next");
    assert.equal((await camel.repos.read(repoId, { path, at: waited.headCommit })).content, "final");
  });

  const collect = ["*.bin", "note.txt"];
  const binary = Buffer.alloc(300_002);
  binary[0] = 255;
  const prompt = directive("bash", {
    command: "printf '\\377\\000' > data.bin && head -c 300000 /dev/zero >> data.bin && chmod 755 data.bin && printf hello > note.txt",
  });

  for (const kind of ["wf.run", "map_agents", "delegate", "wait_agent"]) {
    it(`${kind} collects executable R2 bytes and text by hash and retains the child ref`, async t => {
      const { camel, host, repoId, refs, evaluate, swarm } = await setup(t, "collect-" + kind.replace(".", "-"));
      let child, slug;
      const holder = async () => (await refs()).find(r => r.name === main)?.lease?.holder;
      if (kind === "delegate") {
        const live = await host.run(directive("bash", { command: "echo live > live.txt && cat live.txt" }));
        assert.equal(live.status, "completed");
        assert.equal(await holder(), host.id);
        child = await evaluate(tool("delegate", { key: "writer", prompt, collect }));
        assert.equal(await holder(), host.id);
        slug = "writer";
      } else if (kind === "wait_agent") {
        const handle = await evaluate(tool("spawn_agent", { key: "async-writer", prompt }));
        const result = await evaluate(tool("wait_agent", { childId: handle.id, collect }));
        assert.equal(result.branch, handle.branch);
        assert.equal(result.repoId, handle.repoId);
        child = result;
        slug = handle.childKey;
      } else if (kind === "map_agents") {
        child = await swarm("map_agents", shell, prompt, { collect, keepAgents: true });
        slug = child.swarmId + "-item-0";
      } else {
        child = await evaluate(run(shell, prompt, { collect, keepAgent: true }));
        slug = child.agentKey;
      }
      assert.equal(child.status, "completed", JSON.stringify(child));
      assert.equal(child.repoId, repoId);
      assert.match(child.branch, sub);
      assert.ok((await refs()).some(r => r.name === child.branch));
      const prefix = `collected/${slug}/`;
      assert.deepEqual(child.collected, [prefix + "data.bin", prefix + "note.txt"], JSON.stringify(child));
      const list = async (at: string) => (await camel.repos.ls(repoId, { at, recursive: true })).entries;
      // Ref-based ls consults live VMs, whose directory listings omit hashes. Pin each committed tree.
      const heads = await refs();
      if (kind === "wait_agent") assert.equal(child.headCommit, heads.find(r => r.name === child.branch)!.commit);
      const source = await list(heads.find(r => r.name === child.branch)!.commit);
      const dest = await list(heads.find(r => r.name === main)!.commit);
      for (const [name, bytes, mode] of [["data.bin", binary, 0o755], ["note.txt", Buffer.from("hello"), 0o644]] as const) {
        const from = source.find(e => e.path === name)!;
        const to = dest.find(e => e.path === prefix + name)!;
        assert.equal(from.hash, createHash("sha256").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"));
        assert.equal(from.mode, mode);
        assert.equal(to.hash, from.hash);
        assert.equal(to.mode, from.mode);
        const file = await camel.repos.read(repoId, { path: to.path, at: main });
        assert.deepEqual(file.binary ? Buffer.from(file.base64!, "base64") : Buffer.from(file.content!), bytes);
        assert.ok(!dest.some(e => e.path === name));
      }
    });
  }

  async function pendingCheckpoint(t: import("node:test").TestContext, withCollect: boolean) {
    const { evaluate, camel, repoId, refs } = await setup(t, withCollect ? "pending" : "pending-no-collect");
    // One checkpoint batch per call, 800 storage requests per batch. Each sparse file exceeds
    // the 256 KiB hot-blob threshold. The final path sorts after every first-batch entry.
    const command = "mkdir parts && for i in {1..801}; do printf %s $i > parts/$i; done && truncate -s 262145 parts/* && echo last > z.txt";
    const handle = await evaluate(tool("spawn_agent", { prompt: directive("bash", { command }) }));
    const request = withCollect ? { collect: ["z.txt"], collectTo: "." } : {};
    const result = await evaluate(tool("wait_agent", { childId: handle.id, ...request }));
    assert.equal(result.status, "completed", JSON.stringify(result.error));
    assert.equal(result.commitPending, true);
    assert.equal(result.branch, handle.branch);
    assert.equal(result.repoId, repoId);
    assert.equal(result.headCommit, (await refs()).find(r => r.name === handle.branch)!.commit);
    assert.equal((await camel.repos.read(repoId, { path: "z.txt", at: result.headCommit })).content, "last\n");
    return { result, camel, repoId };
  }

  it("flushes a pending second checkpoint batch before collecting its last file", async t => {
    const { result, camel, repoId } = await pendingCheckpoint(t, true);
    assert.deepEqual(result.collected, ["z.txt"]);
    assert.equal((await camel.repos.read(repoId, { path: "z.txt" })).content, "last\n");
  });

  it("wait_agent flushes a pending second checkpoint batch without collecting", async t => {
    const { result } = await pendingCheckpoint(t, false);
    assert.equal(result.collected, undefined);
  });

  for (const mode of ["owned", "other"] as const) {
    it(`retires ephemeral workers and refs while preserving ${mode} repo and collected files`, async t => {
      const { evaluate, swarm, refs, camel, repoId, api } = await setup(t, "cleanup-" + mode, mode);
      const first = await evaluate(run(shell, prompt, { collect, collectTo: "dist/out" }));
      assert.deepEqual(first.collected, ["dist/out/data.bin", "dist/out/note.txt"]);
      const second = await swarm("map_agents", files, write("report.txt", "ok"), { collect: ["report.txt"] });
      assert.deepEqual(second.collected, [`collected/${second.swarmId}-item-0/report.txt`]);
      const third = await swarm("run_agents", files, write("task.txt", "task"), { collect: ["task.txt"] });
      assert.deepEqual(third.collected, [`collected/${third.swarmId}-item-0/task.txt`]);
      for (const child of [first, second, third]) {
        assert.match(child.branch, sub);
        await api("GET", "agents/" + child.agentId, undefined, undefined, 404);
      }
      assert.deepEqual((await refs()).map(r => r.name), [main]);
      assert.deepEqual(Buffer.from((await camel.repos.read(repoId, { path: first.collected[0] })).base64!, "base64"), binary);
      assert.equal((await camel.repos.read(repoId, { path: first.collected[1] })).content, "hello");
      assert.equal((await camel.repos.read(repoId, { path: second.collected[0] })).content, "ok");
      assert.equal((await camel.repos.read(repoId, { path: third.collected[0] })).content, "task");
    });
  }

  it("distinguishes no matches from omitted collection and accepts both root spellings", async t => {
    const { evaluate, camel, repoId } = await setup(t, "prefixes");
    assert.deepEqual((await evaluate(run(llm, "hi", { collect: ["nonexistent/**"] }))).collected, []);
    assert.equal((await evaluate(run(llm, "hi"))).collected, undefined);
    for (const collectTo of ["", "."]) {
      const path = collectTo ? "dot.txt" : "empty.txt";
      const child = await evaluate(run(files, write(path, "root"), { collect: [path], collectTo }));
      assert.deepEqual(child.collected, [path]);
      assert.equal((await camel.repos.read(repoId, { path })).content, "root");
    }
  });

  for (const path of ["out/conflict.txt", "out"]) {
    it(`rejects collision with ${path} atomically`, async t => {
      const { camel, repoId, failure } = await setup(t, "collision");
      const { commit } = await camel.repos.write(repoId, { message: "original", puts: [{ path, content: "untouched" }] });
      await failure(run(files, write("conflict.txt", "replacement") + write("a.txt", "another"),
        { collect: ["conflict.txt", "a.txt"], collectTo: "out" }), "collect_path_conflict", 409);
      const file = await camel.repos.read(repoId, { path });
      assert.equal(file.commit, commit);
      assert.equal(file.content, "untouched");
    });
  }

  for (const [name, expr, code] of [
    ["spawn", tool("spawn_agent", { prompt: "hi", collect }), "invalid_request"],
    ["workflow", run(llm, "hi", { collect, fork: true }), "collect_cross_lineage_unsupported"],
    ["delegate", tool("delegate", { prompt: "hi", collect, forkRepo: true }), "collect_cross_lineage_unsupported"],
    ["swarm", tool("map_agents", { target: llm, items: ["hi"], collect, fork: true }), "collect_cross_lineage_unsupported"],
    ["none", run(llm, "hi", { collect, branch: "none" }), "collect_cross_lineage_unsupported"],
  ] as const) {
    it(`rejects incompatible collection on ${name}`, async t => {
      const { failure } = await setup(t, "invalid-" + name);
      await failure(expr, code, 400);
    });
  }

  it("standalone shared definition requires repo:write and collects to the default ref", async t => {
    const { api, repoId, camel } = await setup(t, "standalone");
    await api("PUT", "definitions/worker", { repoId, builtins: ["files"], model: "mock/default" });
    const body = { target: { definition: "worker" }, items: [write("a.txt", "standalone")], collect: ["a.txt"], wait: true };
    const token = async (...extra: string[]) => (await api("POST", "tokens", {
      name: extra.length ? "writer" : "reader", scopes: ["agent:read", "agent:run", "repo:read", ...extra],
    }, undefined, 201)).token;
    const denied = await api("POST", "swarms", body, await token(), 403);
    assert.match(denied.error.message, /repo:write/);
    const batch = await api("POST", "swarms", body, await token("repo:write"));
    const path = `collected/${batch.id}-item-0/a.txt`;
    assert.equal(batch.items[0].status, "completed", JSON.stringify(batch.items[0]));
    assert.deepEqual(batch.items[0].collected, [path]);
    assert.equal((await camel.repos.read(repoId, { at: main, path })).content, "standalone");
  });
});
