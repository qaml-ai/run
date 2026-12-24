import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createCamelFsExecutionEnv } from "../worker/src/pi/camelfs-env.ts";
import { createCamelRunRepoExtension } from "../worker/src/pi/extensions.ts";
import { ApiError } from "../worker/src/types.ts";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { CHUNK, FETCH_BYTES, scriptWithBytes } from "../codemode-sandbox/src/guest.ts";
import { fetchGlobals } from "../worker/src/pi/codemode-bytes.ts";
import { codemodeFetch, createCodemodeFsGlobals, executeWebFetch } from "../worker/src/pi/tool-guards.ts";
import type { CamelFsWriteRequest } from "../worker/src/camelfs.ts";

const url = "https://example.org/file";
test("guarded GET checks initial and redirected URLs without a scraper", async () => {
  const calls: string[] = [];
  const opts = {
    credential: async () => { assert.fail("scraper"); },
    fetcher: async (input: unknown, init?: RequestInit) => {
      assert.equal(init?.redirect, "manual");
      calls.push(String(input));
      return Response.redirect("http://10.0.0.1/");
    },
  };
  await assert.rejects(codemodeFetch("http://127.0.0.1/", opts));
  await assert.rejects(codemodeFetch(url, { ...opts, network: { allowedHosts: [] } }));
  await assert.rejects(codemodeFetch(url, { ...opts, webTools: { blockedDomains: ["example.org"] } }));
  assert.deepEqual(calls, []);
  await assert.rejects(codemodeFetch(url, opts));
  assert.deepEqual(calls, [url]);
  await assert.rejects(codemodeFetch(url, { fetcher: async () => Response.redirect(url) }), (e: Error) => e.cause instanceof Error && /maximum of 5/.test(e.cause.message));
});

test("guarded GET enforces the byte cap and aborts a stalled body", async () => {
  await assert.rejects(codemodeFetch(url, { fetcher: async () => new Response(null, {
    headers: { "content-length": String(FETCH_BYTES + 1) },
  }) }), /exceeds 15728640/);
  let cancelled = false;
  const hold = setTimeout(() => {}, 2000);
  try {
    await assert.rejects(codemodeFetch(url, { timeoutMs: 10, fetcher: async () =>
      new Response(new ReadableStream({ cancel() { cancelled = true; } })) }), { name: "TimeoutError" });
    assert.ok(cancelled);
  } finally { clearTimeout(hold); }
});

test("concurrent downloads share a budget while streaming and release it on abort and delivery", async () => {
  const full = Promise.withResolvers<void>();
  let waiting = 0, pulls = 0, cancelled = 0;
  const page = new Uint8Array(CHUNK);
  const [get, next] = fetchGlobals(async signal => ({ signal, fetcher: async input => {
    let sent = 0;
    return new Response(new ReadableStream({
      pull(controller) {
        if (sent === FETCH_BYTES) {
          if (String(input).endsWith("/hold")) {
            if (++waiting === 2) full.resolve();
            return new Promise<void>(() => {});
          }
          return controller.close();
        }
        pulls++;
        sent += page.length;
        controller.enqueue(page);
      },
      cancel() { cancelled++; },
    }, { highWaterMark: 0 }));
  } }));
  const download = (path: string, abortSignal?: AbortSignal) =>
    get!.execute(url + path, {} as never, { abortSignal } as never);
  const controller = new AbortController();
  const held = Promise.allSettled([download("/hold", controller.signal), download("/hold", controller.signal)]);
  await full.promise;
  pulls = 0;
  await assert.rejects(download("/more"), /Concurrent downloads/);
  assert.ok(pulls * CHUNK < FETCH_BYTES, "stop pulling before the third body is buffered");
  assert.equal(cancelled, 1);
  controller.abort();
  assert.deepEqual((await held).map(r => r.status), ["rejected", "rejected"]);
  assert.equal(cancelled, 3);

  // Retained pages count until delivered or discarded on cancellation.
  const cancel = new AbortController();
  await download("/pending", cancel.signal);
  const result = await download("/complete") as { id: string };
  await assert.rejects(download("/more"), /Concurrent downloads/);
  cancel.abort();
  for (let offset = CHUNK; offset < FETCH_BYTES; offset += CHUNK) {
    await next!.execute(result.id, {} as never, {} as never);
  }
  const cleanup = new AbortController();
  await Promise.all([download("/again", cleanup.signal), download("/again", cleanup.signal)]);
  cleanup.abort();
});

test("caught QuickJS allocation failures release undelivered pages for the next download", async t => {
  const globals = fetchGlobals(async () => ({ fetcher: async () => new Response(new Uint8Array(FETCH_BYTES)) }));
  const vm = new CodemodeSandbox({
    memoryLimitBytes: 32 << 20,
    globals: globals.map(g => ({ ...g, execute: (args: unknown) => g.execute(args, {} as never, {} as never) })),
  });
  t.after(() => vm.close());
  const result = await vm.execute(scriptWithBytes(`
    let held = new Uint8Array(20 << 20)
    const errors = []
    for (let i = 0; i < 2; i++) {
      try { await fetch("${url}") } catch (error) { errors.push(error.message) }
    }
    held = null
    return [errors, (await (await fetch("${url}")).arrayBuffer()).byteLength]
  `, true, false));
  if (!result.ok) assert.fail(result.error.message);
  assert.deepEqual(result.value, [["out of memory", "out of memory"], FETCH_BYTES]);
});

test("host file globals enforce current allowlists and approvals before staging or touching camelFS", async () => {
  let policy: { builtinTools?: string[]; approvalRequired?: string[]; workspace?: { readOnly: boolean } } = {};
  let repoCalls = 0;
  const globals = createCodemodeFsGlobals({
    env: {} as never,
    getConfig: () => ({ builtins: ["files"], ...policy }) as never,
    ensureAgentRepository: async () => { repoCalls++; throw Error("unexpected repo access"); },
    onFilesChanged() {}, async onRepoCommit() {},
  });
  const call = (name: string, args: unknown) => globals.find(g => g.name === name)!.execute(args, {} as never, {} as never);
  const data = "A".repeat(CHUNK * 4 / 3);
  const id = await call("__part", { data });
  for (const approval of [false, true]) {
    policy = approval ? { approvalRequired: ["*"] } : { builtinTools: ["codemode"] };
    const denied = approval ? /tools\.write/ : /builtinTools/;
    await assert.rejects(call("__part", { data }), denied);
    for (const content of ["text", new Uint8Array([1]), new ArrayBuffer(1), { base64: "AQ==" }, { id, base64: "AQ==" }]) {
      await assert.rejects(call("fs.writeFile", ["a", content]), denied);
    }
    for (const name of ["fs.unlink", "fs.rm", "fs.mkdir"]) await assert.rejects(call(name, ["a"]), denied);
    await assert.rejects(call("fs.stat", ["a"]), approval ? /tools\.read/ : /builtinTools/);
    await assert.rejects(call("fs.readFile", ["a"]), approval ? /tools\.read/ : /builtinTools/);
    await assert.rejects(call("fs.readdir", [""]), approval ? /tools\.list_files/ : /builtinTools/);
    await assert.rejects(call("fs.list", ["/tmp"]), approval ? /tools\.list_files/ : /builtinTools/);
  }
  policy = { workspace: { readOnly: true } };
  for (const name of ["fs.mkdir", "fs.unlink", "fs.rm"]) await assert.rejects(call(name, ["a"]), /workspace_read_only/);
  policy = { builtinTools: ["write"], approvalRequired: ["*", "!write"] };
  await assert.rejects(call("__part", { data: data.slice(1) + "=" }), /Invalid upload/);
  for (const base64 of [42, "%%%", "AR==", data + "AAAA"]) {
    await assert.rejects(call("fs.writeFile", ["a", { base64 }]), /Invalid final upload/);
  }
  assert.equal(repoCalls, 0);
});

test("web_fetch cancels binary bodies and points to the byte API", async () => {
  for (const type of ["image/jpeg", "application/pdf", "application/octet-stream"]) {
    let cancelled = false;
    const page = await executeWebFetch({ url }, { fetcher: async () =>
      new Response(new ReadableStream({ cancel() { cancelled = true; } }), { headers: { "content-type": type } }) });
    assert.ok(cancelled);
    assert.match(page.body, /fs.writeFile.*fetch.*arrayBuffer/);
    assert.equal(page.pages[0]?.body, page.body);
  }
});

test("QuickJS has no ambient network and round-trips binary file writes over Pi JSON RPC", async t => {
  const files = new Map<string, string>();
  const lineage = {
    write({ puts }: CamelFsWriteRequest) {
      const put = puts![0]!;
      files.set(put.path, put.base64 ?? Buffer.from(put.content!).toString("base64"));
      return { changed: [put.path], commit: "ok" };
    },
    read({ path }: { path: string }) { return { base64: files.get(path) }; },
  };
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAD0lEQVQImWP4z8Dwn4EBAAj+Af/KOtJRAAAAAElFTkSuQmCC";
  const globals = [
    ...fetchGlobals(async () => ({ fetcher: async input => {
      if (String(input).endsWith("/json")) return Response.json({ value: "雪" }, { status: 404 });
      if (String(input).endsWith("/large")) return new Response(Buffer.alloc(FETCH_BYTES, 255));
      return new Response(Buffer.from(png, "base64"), { headers: { "content-type": "image/png" } });
    } })),
    ...createCodemodeFsGlobals({
      env: { CAMELFS_BACKEND: "cloudflare", CAMELFS_LINEAGE_DO: { idFromName: String, get: () => lineage } } as never,
      getConfig: () => ({ builtins: ["files"] }) as never,
      ensureAgentRepository: async () => ({ lineage: "repo", branch: "main", repoId: "repo" }),
      onFilesChanged() {}, async onRepoCommit() {},
    }),
  ];
  const vm = new CodemodeSandbox({
    memoryLimitBytes: 32 << 20,
    globals: globals.map(g => ({ ...g, execute: (args: unknown) => g.execute(args, {} as never, {} as never) })),
    tools: ["read", "write"].map(name => ({ name, execute: async () => "text tool" })),
  });
  t.after(() => vm.close());
  const bare = await vm.execute("return [typeof fetch, typeof XMLHttpRequest, typeof WebSocket, typeof require]");
  assert.deepEqual(bare.ok && bare.value, Array(4).fill("undefined"));
  const result = await vm.execute(scriptWithBytes(`
    const url = "${url}", path = "photo.png"
    const res = await fetch(url)
    await fs.writeFile(path, await res.arrayBuffer())
    image(await tools.read(path))
    const blob = await (await fetch(url)).blob()
    const bytes = new Uint8Array(await blob.arrayBuffer())
    await tools.write({path: "view", content: bytes.subarray(1)})
    await tools.write({path: "big", content: await (await fetch(url + "/large")).arrayBuffer()})
    await fs.writeFile("hello", "world")
    const bad = await fetch(url + "/json")
    return [res instanceof Response, res.url, res.ok, res.bodyUsed, res.headers.get("Content-Type"),
      blob.type, bad.status, bad.ok, (await bad.json()).value, await fs.readFile(path),
      await tools.write({path: "a", content: "b"})]
  `, true, true));
  if (!result.ok) assert.fail(result.error.message);
  assert.deepEqual(result.value, [true, url, true, true, "image/png", "image/png", 404, false, "雪", png, "text tool"]);
  assert.equal(result.output[0]?.type, "image");
  assert.equal(files.get("view"), Buffer.from(png, "base64").subarray(1).toString("base64"));
  assert.ok(files.get("big") === Buffer.alloc(FETCH_BYTES, 255).toString("base64"));
  assert.equal(files.get("hello"), Buffer.from("world").toString("base64"));
});

test("response and blob text decode UTF-8 across block boundaries from the downloaded pages alone", async t => {
  const calls: string[] = [];
  const body = Buffer.concat([
    Buffer.from("\ufeff" + "a".repeat(4092) + "🐪" + "b".repeat(CHUNK - 4100) + "雪\ufeff"),
    Buffer.from([0xe2, 65, 0xf0, 0x90]),
  ]);
  const globals = fetchGlobals(async () => ({ fetcher: async () => new Response(body) }));
  const vm = new CodemodeSandbox({
    globals: globals.map(g => ({ ...g, execute: (args: unknown) => {
      calls.push(g.name);
      return g.execute(args, {} as never, {} as never);
    } })),
  });
  t.after(() => vm.close());
  const result = await vm.execute(scriptWithBytes(`
    const r = await fetch("https://example.org")
    const blob = await r.blob()
    const first = await blob.text()
    const second = await blob.text()
    const text = await new Response(await blob.arrayBuffer()).text()
    return [first.length, first.slice(4090, 4096), first.slice(-6), first === second, first === text, r.bodyUsed]
  `, true, false));
  if (!result.ok) assert.fail(result.error.message);
  const expected = new TextDecoder().decode(body);
  assert.deepEqual(result.value, [expected.length, expected.slice(4090, 4096), expected.slice(-6), true, true, true]);
  assert.deepEqual(calls, ["__get", "__next"]);
});

test("raw fetch hints are conditional and preserve response bytes", async t => {
  const body = new Uint8Array([255, 0, 1]);
  const scrapeTools = ["web_fetch", "web_extract"] as const;
  const fetcher = async (input: unknown) => new Response(body, { status: Number(String(input).split("/").pop()), statusText: "Origin" });
  for (const status of [200, 403, 429, 404]) {
    for (const enabled of [true, false]) {
      const res = await codemodeFetch(url + "/" + status, { fetcher, ...(enabled ? { scrapeTools } : {}) });
      const hint = enabled && (status === 403 || status === 429)
        ? `HTTP ${status} on raw fetch(); for web pages use tools.web_fetch, tools.web_extract.` : undefined;
      assert.equal(res.hint, hint);
      assert.equal(res.statusText, hint ? `Origin (${hint})` : "Origin");
      assert.equal(new Headers(res.headers).get("x-camelrun-hint"), hint ?? null);
      assert.deepEqual([...res.bytes], [...body]);
    }
  }
  const globals = fetchGlobals(async () => ({ fetcher, scrapeTools }));
  const vm = new CodemodeSandbox({
    globals: globals.map(g => ({ ...g, execute: (args: unknown) => g.execute(args, {} as never, {} as never) })),
  });
  t.after(() => vm.close());
  const result = await vm.execute(scriptWithBytes(`
    return Promise.all([403, 429].map(async status => {
      const r = await fetch("${url}/" + status)
      return r.hint.startsWith("HTTP " + status) && r.hint === r.headers.get("x-camelrun-hint")
    }))
  `, true, false));
  if (!result.ok) assert.fail(result.error.message);
  assert.deepEqual(result.value, [true, true]);
});

test("fetch diagnoses invalid input without exposing credentials", async () => {
  const raw = "grep: /tmp/z: No such file or directory";
  await assert.rejects(codemodeFetch(raw, {}), { message: `Fetch URL "${raw}" is missing a hostname` });
  await assert.rejects(codemodeFetch("x".repeat(100), {}), { message: `Fetch URL "${"x".repeat(77)}..." is invalid` });
  await assert.rejects(codemodeFetch("https://user:secret@example.com/", {}), { message: "Fetch URLs may not contain credentials" });
});

test("scratch spills stay local until exec and flush again when the cached VM disappears", async () => {
  const calls: string[] = [];
  const unexpected = async (): Promise<never> => assert.fail("unexpected repo or VM read");
  const env = createCamelFsExecutionEnv({
    env: {} as never, tenantId: "tenant", agentId: "agent",
    ensureRepo: async () => ({ repoId: "repo", lineage: "lineage", branch: "main" }),
    hasLiveVmSession: () => true,
    getVmSession: () => ({ vmId: "old", leaseExpiresAt: Date.now() + 60_000 }),
    client: {
      read: unexpected, write: unexpected, ls: unexpected, readVmTmp: unexpected,
      async writeVmTmp(_, { vmId, ops }) {
        calls.push("flush " + vmId);
        assert.deepEqual(ops.map(op => op.base64), ["c3BpbGw="]);
        return { applied: true };
      },
      async ensureVm({ lineage, ref, holder }) {
        return { vmId: "new", lineage, ref, holder, state: "running", headCommit: "head", leaseExpiresAt: Date.now() + 60_000 };
      },
      async execVm(vmId, _, { execId }) {
        calls.push("exec " + vmId);
        if (vmId === "old") throw new ApiError(410, "vm_stopped", "gone");
        return { execId, exitCode: 0, stdout: "", stderr: "", cwd: "/workspace", timedOut: false,
          durationMs: 1, billableMs: 1, commit: { changed: false, commit: "head", tree: "tree", filesChanged: [] } };
      },
    },
  });
  const ctx = BACKGROUND_CONTEXT;
  const path = await env.createTempFile(undefined, ctx);
  assert.ok(path.ok);
  assert.ok((await env.writeFile(path.value, "spill", ctx)).ok);
  const read = await env.readTextFile(path.value, ctx);
  assert.ok(read.ok && read.value === "spill");
  assert.deepEqual(calls, []);
  const result = await env.exec("true", undefined, ctx);
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(calls, ["flush old", "exec old", "flush new", "exec new"]);
});

test("recursive scratch listing merges live files with pending writes and falls back during upgrades", async () => {
  let live = false;
  let status = 0;
  let calls = 0;
  const lineage = {
    async listVmTmp(params: { ref: string; path: string; recursive: boolean }) {
      calls++;
      assert.equal(params.ref, "main");
      assert.equal(params.recursive, true);
      assert.equal(params.path, "sub");
      if (status === 410) return null;
      if (status) throw new ApiError(status, "container_" + status, "daemon error");
      return { entries: [
        { path: "pending", kind: "file", size: 7 },
        { path: "nested", kind: "directory", size: 0 },
        { path: "nested/bash", kind: "file", size: 3 },
      ], truncated: true };
    },
  };
  const env = createCamelFsExecutionEnv({
    tenantId: "tenant", agentId: "agent",
    env: { CAMELFS_BACKEND: "cloudflare", CAMELFS_LINEAGE_DO: { idFromName: String, get: () => lineage } } as never,
    ensureRepo: async () => ({ repoId: "repo", lineage: "repo", branch: "main" }),
    hasLiveVmSession: () => live,
  });
  const ctx = BACKGROUND_CONTEXT;
  assert.ok((await env.writeFile("/tmp/sub/pending", "new", ctx)).ok);
  const listFiles = env.listFiles;
  assert.ok(listFiles);
  const list = async (maxEntries = 10) => {
    const result = await listFiles("/tmp/sub", { maxEntries }, ctx);
    assert.ok(result.ok, JSON.stringify(result));
    return result.value;
  };
  const local = { entries: [{ path: "pending", kind: "file" }], truncated: false };
  assert.deepEqual(await list(), local);
  assert.equal(calls, 0);
  live = true;
  const entries = [...local.entries, { path: "nested", kind: "directory" }, { path: "nested/bash", kind: "file" }];
  assert.deepEqual(await list(), { entries, truncated: true });
  assert.deepEqual(await list(2), { entries: entries.slice(0, 2), truncated: true });
  for (status of [404, 405, 410]) assert.deepEqual(await list(), local);
  status = 500;
  assert.equal((await listFiles("/tmp/sub", undefined, ctx)).ok, false);
});

test("codemode fs.list and fs.readdir show direct bash children with sizes and prefer pending bytes", async t => {
  const lineage = {
    async listVmTmp(params: { path: string; recursive: boolean }) {
      assert.equal(params.recursive, false);
      return { entries: params.path === "" ? [
        { path: "x", kind: "file", size: 3 },
        { path: "dir", kind: "directory", size: 0 },
      ] : [{ path: "child", kind: "file", size: 4 }], truncated: false };
    },
  };
  let live = false;
  const globals = createCodemodeFsGlobals({
    env: { CAMELFS_BACKEND: "cloudflare", CAMELFS_LINEAGE_DO: { idFromName: String, get: () => lineage } } as never,
    getConfig: () => ({ builtins: ["files"] }) as never,
    ensureAgentRepository: async () => ({ lineage: "repo", branch: "main", repoId: "repo" }),
    hasLiveVmSession: () => live,
    onFilesChanged() {}, async onRepoCommit() {},
  });
  const vm = new CodemodeSandbox({
    globals: globals.map(g => ({ ...g, execute: (args: unknown) => g.execute(args, {} as never, {} as never) })),
  });
  t.after(() => vm.close());
  assert.ok((await vm.execute('await fs.writeFile("/tmp/dir/child", "hi")')).ok);
  live = true;
  const result = await vm.execute('return [await fs.list("/tmp"), await fs.readdir("/tmp/dir")]');
  if (!result.ok) assert.fail(result.error.message);
  assert.deepEqual(result.value, [
    [{ path: "/tmp/dir", type: "dir", size: 0 }, { path: "/tmp/x", type: "file", size: 3 }],
    [{ path: "/tmp/dir/child", type: "file", size: 2 }],
  ]);
});

test("list_files applies globs to recursive /tmp listings and reports truncation", async () => {
  const lineage = {
    async listVmTmp(params: { path: string; recursive: boolean }) {
      assert.equal(params.path, "build");
      assert.equal(params.recursive, true);
      return { entries: [
        { path: "out", kind: "directory", size: 0 },
        { path: "out/result.txt", kind: "file", size: 3 },
      ], truncated: true };
    },
  };
  const extension = createCamelRunRepoExtension({
    tenantId: "tenant", agentId: "agent",
    env: { CAMELFS_BACKEND: "cloudflare", CAMELFS_LINEAGE_DO: { idFromName: String, get: () => lineage } } as never,
    ensureRepo: async () => ({ repoId: "repo", lineage: "repo", branch: "main" }),
    hasLiveVmSession: () => true,
  });
  const tool = extension.tools?.find(t => t.name === "list_files");
  assert.ok(tool);
  const result = await tool.execute({ path: "/tmp/build", glob: "**/*.txt" }, {} as never, {} as never);
  const block = result.output?.[0];
  assert.ok(block?.type === "text");
  assert.deepEqual(JSON.parse(block.text), {
    entries: [{ path: "/tmp/build/out/result.txt", type: "file", size: 3 }], truncated: true,
  });
});

test("web guest builds mock responses", async t => {
  const vm = new CodemodeSandbox({
    globals: fetchGlobals(async () => ({})).map(g => ({ ...g, execute: (args: unknown) => g.execute(args, {} as never, {} as never) })),
  });
  t.after(() => vm.close());
  const result = await vm.execute(scriptWithBytes(`
    const r = Response.json(["雪"], {status: 201, headers: {"X-Test":"yes"}})
    return [r.status, r.ok, r.headers.get("Content-Type"), r.headers.get("x-test"), await r.json(), r.bodyUsed,
      await new Response("hello").text(), Response.error().ok]
  `, true, false));
  assert.deepEqual(result.ok ? result.value : result.error, [201, true, "application/json", "yes", ["雪"], true, "hello", false]);
});

test("codemode stat, mkdir and file-only deletion use lineage and scratch", async t => {
  const changes: string[][] = [];
  const commits: string[] = [];
  let exists = true;
  const lineage = {
    ls({ path }: { path: string }) {
      return { entries: !exists ? [] : path === "uploads"
        ? [{ path: "uploads/photo", type: "file", size: 8 }]
        : [{ path: "uploads", type: "dir", size: 0 }] };
    },
    write({ deletes }: CamelFsWriteRequest) {
      assert.deepEqual(deletes, ["uploads/photo"]);
      exists = false;
      return { changed: deletes, commit: "deleted" };
    },
  };
  const globals = createCodemodeFsGlobals({
    env: { CAMELFS_BACKEND: "cloudflare", CAMELFS_LINEAGE_DO: { idFromName: String, get: () => lineage } } as never,
    getConfig: () => ({ builtins: ["files"] }) as never,
    ensureAgentRepository: async () => ({ lineage: "repo", branch: "main", repoId: "repo" }),
    onFilesChanged(paths) { changes.push(paths); }, async onRepoCommit(_, __, commit) { commits.push(commit); },
  });
  const vm = new CodemodeSandbox({
    globals: globals.map(g => ({ ...g, execute: (args: unknown) => g.execute(args, {} as never, {} as never) })),
  });
  t.after(() => vm.close());
  const result = await vm.execute(scriptWithBytes(`
    await fs.mkdir("/workspace/previews/black2", { recursive: true })
    await fs.mkdir("/tmp/new")
    const dir = await fs.stat("/tmp/new")
    await fs.writeFile("/tmp/new/f", "雪")
    const scratch = await fs.stat("/tmp/new/f")
    const file = await fs.stat("/bot/uploads/photo")
    const repo = await fs.stat("/workspace/uploads")
    const errors = []
    for (const op of [() => fs.unlink("uploads"), () => fs.mkdir("uploads/photo/sub")]) {
      try { await op() } catch (e) { errors.push(e.message) }
    }
    await fs.unlink("/workspace/uploads/photo")
    await fs.rm("/tmp/new/f")
    for (const path of ["uploads/photo", "/tmp/new/f"]) {
      await fs.unlink(path, { force: true })
      try { await fs.unlink(path) } catch (e) { errors.push(e.message) }
      try { await fs.stat(path) } catch (e) { errors.push(e.message) }
    }
    return [file, repo.type, dir.type, scratch.size, scratch.mtimeMs > 0, errors.length]
  `, false, true));
  assert.deepEqual(result.ok ? result.value : result.error, [{ type: "file", size: 8 }, "dir", "dir", 3, true, 6]);
  assert.deepEqual(changes, [["uploads/photo"]]);
  assert.deepEqual(commits, ["deleted"]);
});
