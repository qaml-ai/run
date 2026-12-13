import assert from "node:assert/strict";
import { test } from "node:test";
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
  let policy: { builtinTools?: string[]; approvalRequired?: string[] } = {};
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
    await assert.rejects(call("fs.readFile", ["a"]), approval ? /tools\.read/ : /builtinTools/);
    await assert.rejects(call("fs.readdir", [""]), approval ? /tools\.list_files/ : /builtinTools/);
  }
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
