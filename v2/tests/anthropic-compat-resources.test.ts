/**
 * Claude Managed Agents compatibility: Files API, session resources and image input, with the official SDK, against a
 * Worker with camelFS on Cloudflare (lineage Durable Object and R2, no containers) and the media bucket. Also the
 * output delivery of both facades on the same Worker: Managed Agents' /mnt/session/outputs through the Files API, and
 * OpenAI's /workspace/outputs as immutable session artifacts.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import Anthropic, { toFile } from "@anthropic-ai/sdk";
import { unstable_startWorker } from "wrangler";
import { checkImage, fetchImageUrl, parseUserContent } from "../worker/src/compat/anthropic/content.ts";
import { CamelRun } from "../sdk/src/index.ts";

const ADMIN_SECRET = "test-admin-secret-anthropic-resources";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";
/** A valid 1x1 PNG. */
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PNG = Buffer.from(PNG_B64, "base64");

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

type StreamEvent = { type: string; id?: string; [k: string]: unknown };

async function readUntilIdle(stream: AsyncIterable<StreamEvent> & { controller: AbortController }, timeoutMs = 20_000): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  const timer = setTimeout(() => stream.controller.abort(), timeoutMs);
  try {
    for await (const ev of stream) {
      events.push(ev);
      if (ev.type === "session.status_idle") break;
    }
  } finally {
    clearTimeout(timer);
  }
  assert.equal(events.at(-1)?.type, "session.status_idle", JSON.stringify(events.map((e) => e.type)));
  return events;
}

/**
 * Stream equals history: the persisted events a stream sent (previews and pings aside) are, in the same order and with
 * the same ids and types, a contiguous run of the event list; with `whole`, the whole list.
 */
function assertStreamIsHistory(streamed: StreamEvent[], listed: StreamEvent[], whole = false): void {
  const key = (e: StreamEvent) => `${e.type} ${String(e.id)}`;
  const sent = streamed.filter((e) => e.type !== "event_start" && e.type !== "event_delta" && e.type !== "ping").map(key);
  const all = listed.map(key);
  if (whole) return assert.deepEqual(sent, all, "the stream sent exactly the event list");
  const at = all.indexOf(sent[0]!);
  assert.ok(at >= 0, `the list has the stream's first event ${sent[0]}`);
  assert.deepEqual(all.slice(at, at + sent.length), sent, "the stream is a contiguous run of the event list, in its order");
}

describe("Managed Agents compatibility: files, session resources and images", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let imageServer: Server;
  let imageUrl: string;
  let client: Anthropic;
  let other: Anthropic;
  let tenantKey: string;
  let otherKey: string;
  let agentId: string;
  let envId: string;

  const v2 = async (path: string) => {
    const res = await fetch(`${workerUrl}${path}`, { headers: { authorization: `Bearer ${tenantKey}` } });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  before(async () => {
    imageServer = createServer((req, res) => {
      if (req.url === "/blue.png") {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(PNG);
      } else if (req.url === "/moved") {
        res.writeHead(302, { location: "/blue.png" });
        res.end();
      } else {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("not an image");
      }
    });
    await new Promise<void>((resolve) => imageServer.listen(0, "127.0.0.1", resolve));
    const addr = imageServer.address();
    assert.ok(addr && typeof addr === "object");
    imageUrl = `http://127.0.0.1:${addr.port}`;

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-anthropic-resources-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-anthropic-resources-test",
        main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: {
          ADMIN_SECRET,
          VAULT_SECRET,
          // camelFS on the lineage Durable Object (no CAMELFS_URL); loopback URLs stay allowed for the image server.
          CAMELFS_URL: "",
          DEFAULT_MODEL: "mock/default",
        },
        r2_buckets: [
          { binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-v2" },
          { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-v2" },
        ],
        durable_objects: {
          bindings: [
            { name: "TENANT_DO", class_name: "TenantDO" },
            { name: "AGENT_DO", class_name: "AgentDO" },
            { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
            { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
          ],
        },
        migrations: [
          { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
          { tag: "v2", new_sqlite_classes: ["VoiceCallDO", "CamelfsLineageDO"] },
        ],
      }),
    );
    const workerPort = await getFreePort();
    worker = await unstable_startWorker({
      config: configPath,
      dev: { persist: false, server: { hostname: "127.0.0.1", port: workerPort }, logLevel: "none" },
    });
    workerUrl = `http://127.0.0.1:${workerPort}`;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`${workerUrl}/healthz`)).ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 50));
    }
    const tenant = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "anthropic-resources", initialCreditsUsd: 5 });
    tenantKey = tenant.apiKey;
    client = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey: tenantKey, maxRetries: 0 });
    const second = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "anthropic-resources-b", initialCreditsUsd: 1 });
    other = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey: second.apiKey, maxRetries: 0 });
    otherKey = second.apiKey;

    envId = (await client.beta.environments.create({ name: "files" })).id;
    agentId = (await client.beta.agents.create({ name: "Reader", model: "mock/echo", tools: [{ type: "agent_toolset_20260401" }] })).id;
  });

  after(async () => {
    await worker?.dispose();
    await new Promise<void>((resolve) => imageServer?.close(() => resolve()));
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("checks image content before anything is stored", async () => {
    assert.deepEqual(parseUserContent([{ type: "text", text: "a" }, { type: "image", source: { type: "url", url: "https://x.test/a.png" } }]), {
      prompt: "a",
      images: [{ type: "url", url: "https://x.test/a.png" }],
    });
    assert.throws(() => parseUserContent([{ type: "image", source: { type: "base64", media_type: "image/tiff", data: "AAAA" } }]), /media_type/);
    assert.throws(() => parseUserContent([{ type: "image", source: { type: "base64", media_type: "image/png", data: "not base64!" } }]), /base64/);
    assert.equal(checkImage(new Uint8Array(PNG), "image/png", "image 0"), "image/png");
    assert.throws(() => checkImage(new Uint8Array(PNG), "image/jpeg", "image 0"), /is image\/png, not image\/jpeg/);
    assert.throws(() => checkImage(new Uint8Array(PNG.subarray(0, 40)), null, "image 0"), /truncated|not a PNG/);
    // URLs: the SSRF guard on every hop, and a byte bound.
    await assert.rejects(fetchImageUrl("http://169.254.169.254/latest", {}), /refused/);
    await assert.rejects(fetchImageUrl("https://metadata.google.internal/x", {}), /refused/);
    const hops: string[] = [];
    const redirecting = (async (url: string) => {
      hops.push(url);
      return new Response(null, { status: 302, headers: { location: "http://10.0.0.1/x.png" } });
    }) as typeof fetch;
    await assert.rejects(fetchImageUrl("https://example.com/a.png", {}, redirecting), /refused/);
    assert.deepEqual(hops, ["https://example.com/a.png"], "a redirect to a private address is never fetched");
    const huge = (async () => new Response(new Uint8Array(6 * 1024 * 1024))) as typeof fetch;
    await assert.rejects(fetchImageUrl("https://example.com/a.png", {}, huge), /exceeds/);
  });

  it("uploads, lists, reads and deletes files with Anthropic's shapes, per tenant", async () => {
    const uploaded = await client.files.upload({ file: await toFile(Buffer.from("a,b\n1,2\n"), "data.csv", { type: "text/csv" }) });
    assert.match(uploaded.id, /^file_01/);
    assert.equal(uploaded.type, "file");
    assert.equal(uploaded.filename, "data.csv");
    assert.equal(uploaded.mime_type, "text/csv");
    assert.equal(uploaded.size_bytes, 8);
    assert.equal(uploaded.downloadable, false);
    assert.equal(uploaded.expires_at, null);
    assert.deepEqual(await client.files.retrieveMetadata(uploaded.id), uploaded);
    const ids: string[] = [];
    for await (const f of client.files.list()) ids.push(f.id);
    assert.ok(ids.includes(uploaded.id));
    const byIds = await fetch(`${workerUrl}/anthropic/v1/files?ids[]=${uploaded.id}&ids[]=file_unknown`, { headers: { "x-api-key": tenantKey } });
    assert.deepEqual(((await byIds.json()) as { data: Array<{ id: string }> }).data.map((f) => f.id), [uploaded.id]);
    const expiring = await client.files.upload({ file: await toFile(Buffer.from("x"), "x.txt"), expires_in_seconds: 3600 });
    assert.ok(expiring.expires_at && Date.parse(expiring.expires_at) > Date.now());
    await assert.rejects(client.files.upload({ file: await toFile(Buffer.from("x"), "x.txt"), expires_in_seconds: 10 }), (e: unknown) => e instanceof Anthropic.BadRequestError);
    // Uploaded files are not downloadable, as at Anthropic.
    await assert.rejects(client.files.download(uploaded.id), (e: unknown) => e instanceof Anthropic.BadRequestError && /not downloadable/.test(e.message));
    // Another tenant cannot see it.
    await assert.rejects(other.files.retrieveMetadata(uploaded.id), (e: unknown) => e instanceof Anthropic.NotFoundError);
    await assert.rejects(other.files.delete(uploaded.id), (e: unknown) => e instanceof Anthropic.NotFoundError);
    assert.deepEqual(await client.files.delete(expiring.id), { id: expiring.id, type: "file_deleted" });
    await assert.rejects(client.files.retrieveMetadata(expiring.id), (e: unknown) => e instanceof Anthropic.NotFoundError && /not found/.test(e.message));
  });

  it("mounts files into a session at create and later, in the workspace under /workspace/mnt/session/uploads", async () => {
    const csv = await client.files.upload({ file: await toFile(Buffer.from("id,total\n42,9.50\n"), "orders.csv", { type: "text/csv" }) });
    const notes = await client.files.upload({ file: await toFile(Buffer.from("remember"), "notes.txt", { type: "text/plain" }) });
    const session = await client.beta.sessions.create({
      agent: agentId,
      environment_id: envId,
      resources: [{ type: "file", file_id: csv.id, mount_path: "/data/orders.csv" }],
    });
    assert.equal(session.resources.length, 1);
    const mounted = session.resources[0] as Anthropic.Beta.Sessions.BetaManagedAgentsFileResource;
    assert.match(mounted.id, /^sesrsc_01/);
    assert.equal(mounted.type, "file");
    // As at Anthropic: the session's copy of the file, at its path in the sandbox.
    assert.match(mounted.file_id, /^file_01/);
    assert.notEqual(mounted.file_id, csv.id);
    assert.equal(mounted.mount_path, "/mnt/session/uploads/data/orders.csv");

    const key = `cma_${session.id}`;
    const agent = await v2(`/v2/agents/${key}`);
    const repoId = agent.body.repoId as string;
    assert.ok(repoId);
    assert.match(agent.body.instructions as string, /\/workspace\/mnt\/session\/uploads\//, "the model is told where mounted files are");
    const read = await v2(`/v2/repos/${repoId}/files?path=${encodeURIComponent("mnt/session/uploads/data/orders.csv")}`);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.content, "id,total\n42,9.50\n");

    const added = await client.beta.sessions.resources.add(session.id, { type: "file", file_id: notes.id });
    assert.equal(added.type, "file");
    assert.equal((added as Anthropic.Beta.Sessions.BetaManagedAgentsFileResource).mount_path, `/mnt/session/uploads/${notes.id}`);
    assert.equal((await v2(`/v2/repos/${repoId}/files?path=${encodeURIComponent(`mnt/session/uploads/${notes.id}`)}`)).body.content, "remember");
    const listed = await client.beta.sessions.resources.list(session.id);
    assert.deepEqual(listed.data.map((r) => (r as { id: string }).id), [mounted.id, added.id]);
    assert.deepEqual(await client.beta.sessions.resources.retrieve(added.id, { session_id: session.id }), added);
    assert.deepEqual((await client.beta.sessions.retrieve(session.id)).resources.map((r) => (r as { id: string }).id), [mounted.id, added.id]);

    assert.deepEqual(await client.beta.sessions.resources.delete(added.id, { session_id: session.id }), { id: added.id, type: "session_resource_deleted" });
    assert.equal((await v2(`/v2/repos/${repoId}/files?path=${encodeURIComponent(`mnt/session/uploads/${notes.id}`)}`)).status, 404);
    assert.deepEqual((await client.beta.sessions.resources.list(session.id)).data.map((r) => (r as { id: string }).id), [mounted.id]);
    await assert.rejects(client.beta.sessions.resources.retrieve(added.id, { session_id: session.id }), (e: unknown) => e instanceof Anthropic.NotFoundError);

    // Not mountable here: GitHub repositories, unknown files, another tenant's files (memory stores: anthropic-compat-memory).
    await assert.rejects(
      client.beta.sessions.resources.add(session.id, { type: "github_repository", url: "https://github.com/a/b" } as never),
      (e: unknown) => e instanceof Anthropic.BadRequestError && /github_repository/.test(e.message),
    );
    await assert.rejects(client.beta.sessions.resources.add(session.id, { type: "file", file_id: "file_missing" }), (e: unknown) => e instanceof Anthropic.NotFoundError);
    const otherEnv = await other.beta.environments.create({ name: "b" });
    const otherAgent = await other.beta.agents.create({ name: "B", model: "mock/echo" });
    await assert.rejects(
      other.beta.sessions.create({ agent: otherAgent.id, environment_id: otherEnv.id, resources: [{ type: "file", file_id: csv.id }] }),
      (e: unknown) => e instanceof Anthropic.NotFoundError,
    );
    await assert.rejects(
      client.beta.sessions.resources.add(session.id, { type: "file", file_id: csv.id, mount_path: "/../etc/passwd" }),
      (e: unknown) => e instanceof Anthropic.BadRequestError,
    );
  });

  it("lists a session's mounted inputs as its own copies, as Anthropic does, with the sandbox path on the resource", async () => {
    // The shape Anthropic returned in the 2026-12-03 parity retest: GET /v1/files?scope_id=<session> lists a new,
    // session-scoped, non-downloadable file for each mounted input, named like the upload; the resource carries that
    // copy's id and mount_path /mnt/session/uploads/<path>.
    const upload = await client.files.upload({ file: await toFile(Buffer.from("FILE-ID-ROUNDTRIP-926"), "parity-source.txt", { type: "text/plain" }) });
    const session = await client.beta.sessions.create({
      agent: agentId,
      environment_id: envId,
      resources: [{ type: "file", file_id: upload.id, mount_path: "/nested/source.txt" }],
    });
    const resource = session.resources[0] as Anthropic.Beta.Sessions.BetaManagedAgentsFileResource;
    assert.equal(resource.mount_path, "/mnt/session/uploads/nested/source.txt");
    assert.deepEqual((await client.beta.sessions.resources.list(session.id)).data, [resource]);

    const scoped = (await client.beta.files.list({ scope_id: session.id })).data;
    assert.equal(scoped.length, 1, JSON.stringify(scoped));
    const copy = scoped[0]!;
    assert.equal(copy.id, resource.file_id);
    assert.notEqual(copy.id, upload.id);
    assert.match(copy.id, /^file_01/);
    assert.deepEqual(Object.keys(copy).sort(), ["created_at", "downloadable", "expires_at", "filename", "id", "mime_type", "scope", "size_bytes", "type"]);
    assert.equal(copy.type, "file");
    assert.equal(copy.filename, "parity-source.txt");
    assert.equal(copy.mime_type, "text/plain");
    assert.equal(copy.size_bytes, "FILE-ID-ROUNDTRIP-926".length);
    assert.equal(copy.downloadable, false);
    assert.equal(copy.expires_at, null);
    assert.deepEqual(copy.scope, { id: session.id, type: "session" });
    assert.deepEqual(await client.beta.files.retrieveMetadata(copy.id), copy);
    // Not downloadable, like the upload it copies.
    await assert.rejects(client.files.download(copy.id), (e: unknown) => e instanceof Anthropic.BadRequestError && /not downloadable/.test(e.message));

    // Files added later are listed too; the copy outlives the upload, and its bytes mount into another session.
    const later = await client.files.upload({ file: await toFile(Buffer.from("later"), "later.txt", { type: "text/plain" }) });
    const added = (await client.beta.sessions.resources.add(session.id, { type: "file", file_id: later.id })) as Anthropic.Beta.Sessions.BetaManagedAgentsFileResource;
    assert.equal(added.mount_path, `/mnt/session/uploads/${later.id}`);
    assert.deepEqual((await client.beta.files.list({ scope_id: session.id })).data.map((f) => f.id).sort(), [copy.id, added.file_id].sort());
    await client.files.delete(upload.id);
    assert.deepEqual(await client.beta.files.retrieveMetadata(copy.id), copy);
    const next = await client.beta.sessions.create({ agent: agentId, environment_id: envId, resources: [{ type: "file", file_id: copy.id, mount_path: "/again.txt" }] });
    const repoId = (await v2(`/v2/agents/cma_${next.id}`)).body.repoId as string;
    assert.equal((await v2(`/v2/repos/${repoId}/files?path=${encodeURIComponent("mnt/session/uploads/again.txt")}`)).body.content, "FILE-ID-ROUNDTRIP-926");
    assert.deepEqual(await sessionFiles(session.id, otherKey), []);
  });

  it("a read-only environment refuses file mounts into its read-only part, at create and later", async () => {
    const csv = await client.files.upload({ file: await toFile(Buffer.from("a,b\n"), "ro.csv", { type: "text/csv" }) });
    const roEnv = (await client.beta.environments.create({ name: "ro", metadata: { "camelrun.workspace": "read_only" } })).id;
    const before = (await client.beta.sessions.list()).data.length;
    await assert.rejects(
      client.beta.sessions.create({ agent: agentId, environment_id: roEnv, resources: [{ type: "file", file_id: csv.id }] }),
      (e: unknown) => e instanceof Anthropic.PermissionDeniedError && /workspace_read_only/.test(e.message),
    );
    assert.equal((await client.beta.sessions.list()).data.length, before, "no session was made");
    // Added later, the write as the session agent is refused by its lineage (no VM is running here).
    const session = await client.beta.sessions.create({ agent: agentId, environment_id: roEnv });
    await assert.rejects(
      client.beta.sessions.resources.add(session.id, { type: "file", file_id: csv.id }),
      (e: unknown) => e instanceof Anthropic.PermissionDeniedError && /workspace_read_only/.test(e.message),
    );
    assert.deepEqual((await client.beta.sessions.resources.list(session.id)).data, []);

    // Read-only paths: a mount outside them is written.
    const pathsEnv = (await client.beta.environments.create({ name: "ro-paths", metadata: { "camelrun.read_only_paths": "ref" } })).id;
    const partial = await client.beta.sessions.create({ agent: agentId, environment_id: pathsEnv, resources: [{ type: "file", file_id: csv.id }] });
    assert.equal(partial.resources.length, 1);
  });

  it("takes base64, URL and file images in user.message and gives them to the model as image attachments", async () => {
    const session = await client.beta.sessions.create({ agent: agentId, environment_id: envId });
    const stored = await client.files.upload({ file: await toFile(PNG, "blue.png", { type: "image/png" }) });
    const stream = await client.beta.sessions.events.stream(session.id);
    const sent = await client.beta.sessions.events.send(session.id, {
      events: [
        {
          type: "user.message",
          content: [
            { type: "text", text: "What colour?" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_B64 } },
            { type: "image", source: { type: "url", url: `${imageUrl}/moved` } },
            { type: "image", source: { type: "file", file_id: stored.id } },
          ],
        },
      ],
    });
    // The send echo is the content as sent.
    assert.equal((sent.data?.[0] as { content: unknown[] }).content.length, 4);
    const turn = await readUntilIdle(stream as never);
    assert.ok(turn.some((e) => e.type === "agent.message"), JSON.stringify(turn.map((e) => e.type)));
    assert.ok(!turn.some((e) => e.type === "session.error"), JSON.stringify(turn));

    // The run carried three image attachments, on the upload ref (the workspace branch is untouched).
    const history = await v2(`/v2/agents/cma_${session.id}/history`);
    const user = (history.body.messages as Array<{ role: string; content: { files?: Array<{ path: string; contentType: string }> } }>).find((m) => m.role === "user")!;
    assert.deepEqual(user.content.files?.map((f) => f.contentType), ["image/png", "image/png", "image/png"]);
    assert.ok(user.content.files?.every((f) => f.path.startsWith(".cma-uploads/file_")));

    // The event list shows the images as file sources: the inline ones were stored as session-scoped files.
    const listed: StreamEvent[] = [];
    for await (const e of client.beta.sessions.events.list(session.id)) listed.push(e as StreamEvent);
    assertStreamIsHistory(turn, listed, true);
    const echo = listed.find((e) => e.type === "user.message") as unknown as { content: Array<{ type: string; text?: string; source?: { type: string; file_id: string } }> };
    assert.deepEqual(echo.content[0], { text: "What colour?", type: "text" });
    assert.deepEqual(echo.content.slice(1).map((b) => [b.type, b.source?.type]), [["image", "file"], ["image", "file"], ["image", "file"]]);
    assert.equal(echo.content[3]!.source!.file_id, stored.id);
    const scoped = await client.beta.files.list({ scope_id: session.id });
    assert.deepEqual(scoped.data.map((f) => f.id).sort(), [echo.content[1]!.source!.file_id, echo.content[2]!.source!.file_id].sort());
    assert.deepEqual(scoped.data[0]!.scope, { id: session.id, type: "session" });

    const refused = async (source: unknown, pattern: RegExp) =>
      assert.rejects(
        client.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "image", source } as never] }] }),
        (e: unknown) => e instanceof Anthropic.BadRequestError && pattern.test(e.message),
      );
    await refused({ type: "base64", media_type: "image/jpeg", data: PNG_B64 }, /not image\/jpeg/);
    await refused({ type: "url", url: `${imageUrl}/text` }, /not a PNG/);
    await refused({ type: "url", url: "http://169.254.169.254/latest/meta-data" }, /refused/);
    await assert.rejects(
      client.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "image", source: { type: "file", file_id: "file_nope" } }] }] }),
      (e: unknown) => e instanceof Anthropic.NotFoundError,
    );
  });

  it("upgrade walkthrough: a facade session opened as a native agent, forked, edited in the fork, parent unchanged", async () => {
    // The steps of the guide's walkthrough, against the same endpoints.
    const session = (await client.beta.sessions.create({ agent: agentId, environment_id: envId })) as Anthropic.Beta.Sessions.BetaManagedAgentsSession & {
      camelrun_agent_key: string;
    };
    const auth = { authorization: `Bearer ${tenantKey}`, "content-type": "application/json" };
    // The session is the native agent `cma_<session id>`; its workspace repo (created on first use).
    const native = (await (await fetch(`${workerUrl}/v2/agents/${session.camelrun_agent_key}/repo`, { method: "PUT", headers: auth })).json()) as { repoId: string };
    assert.ok(native.repoId);
    const put = async (repoId: string, content: string) => {
      const res = await fetch(`${workerUrl}/v2/repos/${repoId}/write`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ message: "plan", puts: [{ path: "plan.md", content }] }),
      });
      assert.equal(res.status, 200, await res.clone().text());
    };
    const readPlan = async (repoId: string) =>
      ((await (await fetch(`${workerUrl}/v2/repos/${repoId}/files?path=plan.md`, { headers: auth })).json()) as { content: string }).content;
    await put(native.repoId, "original\n");
    const forkRes = await fetch(`${workerUrl}/v2/agents/${session.camelrun_agent_key}/fork`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ key: `${session.camelrun_agent_key}-try` }),
    });
    assert.equal(forkRes.status, 200, await forkRes.clone().text());
    const fork = (await forkRes.json()) as { key: string; repoId: string };
    assert.notEqual(fork.repoId, native.repoId);
    assert.equal(await readPlan(fork.repoId), "original\n");
    await put(fork.repoId, "changed in the fork\n");
    assert.equal(await readPlan(fork.repoId), "changed in the fork\n");
    assert.equal(await readPlan(native.repoId), "original\n", "the parent keeps the original");
  });

  /** One user turn on a Managed Agents session, to idle. */
  const claudeTurn = async (sessionId: string, text: string) => {
    const stream = await client.beta.sessions.events.stream(sessionId);
    await client.beta.sessions.events.send(sessionId, { events: [{ type: "user.message", content: [{ type: "text", text }] }] });
    const turn = await readUntilIdle(stream as never);
    assert.ok(!turn.some((e) => e.type === "session.error"), JSON.stringify(turn));
    return turn;
  };
  const sessionFiles = async (sessionId: string, as = tenantKey) => {
    const res = await fetch(`${workerUrl}/anthropic/v1/files?scope_id=${sessionId}`, {
      headers: { "x-api-key": as, "anthropic-version": "2023-06-01", "anthropic-beta": "managed-agents-2026-04-01" },
    });
    assert.equal(res.status, 200, await res.clone().text());
    return ((await res.json()) as { data: Array<Record<string, unknown>> }).data;
  };
  const download = async (fileId: string) => {
    const res = await fetch(`${workerUrl}/anthropic/v1/files/${fileId}/content`, { headers: { "x-api-key": tenantKey, "anthropic-version": "2023-06-01" } });
    return { status: res.status, text: await res.text(), type: res.headers.get("content-type") };
  };

  it("delivers /mnt/session/outputs through the session's Files API: immutable versions, nothing else listed", async () => {
    const session = await client.beta.sessions.create({ agent: agentId, environment_id: envId });
    // The session's sandbox gets Managed Agents' /mnt/session (the workspace's mnt/session/), writable.
    const native = await v2(`/v2/agents/cma_${session.id}`);
    assert.deepEqual(native.body.workspace, { sessionDir: true });
    assert.deepEqual(await sessionFiles(session.id), [], "nothing written yet");

    await claudeTurn(
      session.id,
      '[CALL:write {"path":"/mnt/session/outputs/report.txt","content":"version one"}] ' +
        '[CALL:write {"path":"/mnt/session/outputs/tables/totals.csv","content":"a,b\\n1,2\\n"}] ' +
        '[CALL:write {"path":"scratch.txt","content":"not an output"}]',
    );
    const first = await sessionFiles(session.id);
    assert.deepEqual(first.map((f) => f.filename).sort(), ["report.txt", "totals.csv"], "only files under /mnt/session/outputs/");
    const report1 = first.find((f) => f.filename === "report.txt")!;
    assert.match(String(report1.id), /^file_[0-9a-f]{24}$/);
    assert.equal(report1.type, "file");
    assert.equal(report1.downloadable, true);
    assert.equal(report1.mime_type, "text/plain");
    assert.equal(report1.size_bytes, "version one".length);
    assert.equal(report1.expires_at, null);
    assert.deepEqual(report1.scope, { id: session.id, type: "session" });
    assert.equal(typeof report1.created_at, "string");
    assert.deepEqual(await client.files.retrieveMetadata(String(report1.id)), report1);
    assert.deepEqual(await download(String(report1.id)), { status: 200, text: "version one", type: "text/plain" });
    assert.deepEqual(await sessionFiles(session.id), first, "listing again publishes nothing new");

    // Overwriting the path in a later turn publishes a new file; the first id still downloads the first bytes.
    await claudeTurn(session.id, '[CALL:write {"path":"/mnt/session/outputs/report.txt","content":"version two!"}]');
    const second = await sessionFiles(session.id);
    const reports = second.filter((f) => f.filename === "report.txt");
    assert.equal(reports.length, 2, JSON.stringify(second));
    const report2 = reports.find((f) => f.id !== report1.id)!;
    assert.equal(report2.size_bytes, "version two!".length);
    assert.equal((await download(String(report2.id))).text, "version two!");
    assert.equal((await download(String(report1.id))).text, "version one", "an id is bound to the bytes it was published with");

    // A deleted output stays deleted (the workspace file is untouched), and other tenants see nothing.
    await client.files.delete(String(report1.id));
    assert.ok(!(await sessionFiles(session.id)).some((f) => f.id === report1.id));
    assert.equal((await download(String(report1.id))).status, 404);
    assert.equal((await v2(`/v2/agents/cma_${session.id}`)).status, 200);
    assert.deepEqual(await sessionFiles(session.id, otherKey), []);
    assert.equal((await fetch(`${workerUrl}/anthropic/v1/files/${String(report2.id)}/content`, { headers: { "x-api-key": otherKey } })).status, 404);
  });

  it("publishes OpenAI /workspace/outputs as immutable artifacts per turn: old ids keep old bytes, scratch files are never artifacts", async () => {
    const oai = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${workerUrl}/openai/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${tenantKey}`, "content-type": "application/json", "OpenAI-Beta": "agents=v1" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      let json: Record<string, unknown> = {};
      try {
        json = JSON.parse(text) as Record<string, unknown>;
      } catch {}
      return { status: res.status, text, json };
    };
    const idle = async (id: string) => {
      const until = Date.now() + 30_000;
      for (;;) {
        const s = await oai("GET", `/agents/sessions/${id}`);
        if (s.json.status === "idle") return s.json;
        assert.ok(Date.now() < until, `session never idle: ${s.text}`);
        await new Promise((r) => setTimeout(r, 100));
      }
    };
    const agent = await oai("POST", "/agents", { model: "mock/default", name: "artifacts" });
    assert.ok(agent.status < 300, agent.text);
    const created = await oai("POST", "/agents/sessions", {
      agent_id: agent.json.id,
      environment: { type: "openai_hosted" },
      input: '[CALL:write {"path":"/workspace/outputs/parity.txt","content":"artifact public version one"}] [CALL:write {"path":"/workspace/parity-scratch.txt","content":"scratch"}]',
    });
    assert.ok(created.status < 300, created.text);
    const sid = String(created.json.id);
    await idle(sid);

    type Artifact = { id: string; object: string; path: string; turn_id: string; size_bytes: number; session_id: string; environment_id: string; created_at: number };
    const list = async (q = "") => {
      const res = await oai("GET", `/agents/sessions/${sid}/artifacts${q}`);
      assert.equal(res.status, 200, res.text);
      return res.json as { object: string; data: Artifact[]; has_more: boolean; first_id: string | null; last_id: string | null };
    };
    const content = async (id: string) => (await oai("GET", `/agents/sessions/${sid}/artifacts/${id}/content`)).text;

    const one = await list();
    assert.equal(one.object, "list");
    assert.deepEqual(one.data.map((a) => a.path), ["/workspace/outputs/parity.txt"], "the scratch file outside outputs is not an artifact");
    const v1 = one.data[0]!;
    assert.match(v1.id, /^artifact_[0-9a-f]{64}$/);
    assert.equal(v1.object, "agent.session.artifact");
    assert.equal(v1.session_id, sid);
    assert.equal(v1.size_bytes, "artifact public version one".length);
    assert.equal(typeof v1.created_at, "number");
    assert.equal(typeof v1.environment_id, "string");
    assert.equal(await content(v1.id), "artifact public version one");
    assert.deepEqual((await oai("GET", `/agents/sessions/${sid}/artifacts/${v1.id}`)).json, v1);

    // A second turn overwrites the file: a new artifact; the first id still downloads version one.
    const sent = await oai("POST", `/agents/sessions/${sid}/events`, {
      events: [{ type: "agent.session.input.message", input: [{ role: "user", content: [{ type: "input_text", text: '[CALL:write {"path":"/workspace/outputs/parity.txt","content":"artifact public version two"}]' }] }] }],
    });
    assert.ok(sent.status < 300, sent.text);
    await idle(sid);
    const two = await list();
    assert.equal(two.data.length, 2, JSON.stringify(two));
    const v2a = two.data[0]!;
    assert.notEqual(v2a.id, v1.id);
    assert.notEqual(v2a.turn_id, v1.turn_id);
    assert.equal(v2a.path, "/workspace/outputs/parity.txt");
    assert.equal(two.data[1]!.id, v1.id, "newest first");
    assert.equal(await content(v2a.id), "artifact public version two");
    assert.equal(await content(v1.id), "artifact public version one", "an artifact id is bound to its bytes");
    assert.deepEqual((await list("?order=asc")).data.map((a) => a.id), [v1.id, v2a.id]);
    const paged = await list("?limit=1");
    assert.equal(paged.has_more, true);
    assert.deepEqual((await list(`?limit=1&after=${paged.last_id}`)).data.map((a) => a.id), [v1.id]);
    assert.deepEqual((await list("?environment_id=env_other")).data, []);

    // Delete hides that artifact for good; the workspace file and the other artifact stay.
    const del = await oai("DELETE", `/agents/sessions/${sid}/artifacts/${v1.id}`);
    assert.deepEqual(del.json, { id: v1.id, deleted: true, object: "agent.session.artifact.deleted" });
    assert.deepEqual((await list()).data.map((a) => a.id), [v2a.id]);
    assert.equal((await oai("GET", `/agents/sessions/${sid}/artifacts/${v1.id}/content`)).status, 404);
    // Ids of the old (mutable, path-addressed) scheme are not artifacts.
    assert.equal((await oai("GET", `/agents/sessions/${sid}/artifacts/art_cnVuX2FiYwpvdXRwdXRzL3Bhcml0eS50eHQ`)).status, 404);
  });
});
