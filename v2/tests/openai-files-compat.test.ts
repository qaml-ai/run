/**
 * The OpenAI Files API on the Agents API facade (`/openai/v1/files`), with the official `openai` SDK against a Worker
 * with camelFS on Cloudflare (lineage Durable Object and R2, no containers) and the media bucket:
 *
 * - upload (multipart, `purpose`, `expires_after`), retrieve, list (`purpose`, `order`, `after`), content, delete,
 *   with the exact `File` objects; unusable purposes and other tenants' ids are refused;
 * - `file_id` in `input_image` (session input and `agent.session.input.message`): the model gets the image and the
 *   item shows it as a data URL, as an inline image does;
 * - `environment.files` of type `file_id`: copied into the session's workspace before its first turn;
 * - the environment files API (`/agents/environments/{id}/files`): writes into and lists a session's live workspace;
 * - function tool outputs with `input_image` parts (`file_id` or a data URL): the model sees the image, and the
 *   `function_call_output` item shows the parts again;
 * - the importer copies Files API files with their ids.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import OpenAI, { toFile } from "openai";
import { unstable_startWorker } from "wrangler";
import { ItemBuilder, parseEnvironmentFiles, parseInput, parseToolOutput } from "../worker/src/compat/openai/mapping.ts";
import { parseExpiresAfter, parsePurpose } from "../worker/src/compat/openai/files.ts";
import { CamelRun } from "../sdk/src/index.ts";

const ADMIN_SECRET = "test-admin-secret-openai-files";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";
const IMPORT_KEY = "sk-proj-FILESIMPORTKEY0123456789abcdef";
/** A synthetic 32x32 blue PNG (the Dec 2 audit's fixture). */
const BLUE_B64 = "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nGPg0vhEU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULAArpkD3TPLPgAAAAAElFTkSuQmCC";
const BLUE = Buffer.from(BLUE_B64, "base64");
const BLUE_URL = `data:image/png;base64,${BLUE_B64}`;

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

async function waitFor<T>(read: () => Promise<T>, done: (v: T) => boolean, ms = 30_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const last = await read();
    if (done(last)) return last;
    if (Date.now() > until) throw new Error(`timed out; last value: ${JSON.stringify(last).slice(0, 2000)}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function all<T>(page: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of page) out.push(x);
  return out;
}

const codeParam = (fn: () => unknown) => {
  try {
    fn();
  } catch (err) {
    return [(err as { code?: string }).code, (err as { param?: string }).param];
  }
  return null;
};

type Item = { type: string; [k: string]: unknown };

describe("pure mapping", () => {
  it("parses file_id in input_image, environment files and tool outputs", () => {
    assert.deepEqual(parseInput([{ role: "user", content: [{ type: "input_text", text: "What color?" }, { type: "input_image", file_id: "file-abc123", detail: "auto" }] }], "input"), {
      prompt: "What color?",
      images: [{ type: "file", fileId: "file-abc123", param: "input[0].content[1].file_id" }],
    });
    assert.deepEqual(codeParam(() => parseInput([{ role: "user", content: [{ type: "input_image", file_id: "file-a", image_url: BLUE_URL }] }], "input")), ["invalid_request_error", "input[0].content[0].file_id"]);
    assert.deepEqual(codeParam(() => parseInput([{ role: "user", content: [{ type: "input_image", file_id: "not a file" }] }], "input")), ["invalid_request_error", "input[0].content[0].file_id"]);

    const env = parseEnvironmentFiles(
      [
        { type: "file_id", file_id: "file-abc123", path: "/workspace/data/in.csv" },
        { type: "inline", path: "/workspace/b.txt", data: "Yg==" },
      ],
      "environment.files",
    );
    assert.deepEqual({ ...env.files[0], id: "x" }, { id: "x", file_id: "file-abc123", path: "/workspace/data/in.csv", size_bytes: 0, type: "file_id" });
    assert.match(String(env.files[0]!.id), /^file_[0-9a-f]{24}$/);
    assert.deepEqual(env.puts, [{ path: "data/in.csv", fileId: "file-abc123" }, { path: "b.txt", base64: "Yg==" }]);
    for (const [file, param] of [
      [{ type: "file_id", path: "/workspace/a", file_id: "file_1" }, "environment.files[0].file_id"],
      [{ type: "file_id", path: "/workspace/a", file_id: "file-1", data: "" }, "environment.files[0].data"],
      [{ type: "file_id", path: "/tmp/a", file_id: "file-1" }, "environment.files[0].path"],
      [{ type: "url", path: "/workspace/a" }, "environment.files[0].type"],
    ] as const) {
      assert.throws(() => parseEnvironmentFiles([file], "environment.files"), (err: unknown) => (err as { param?: string }).param === param, JSON.stringify(file));
    }

    assert.deepEqual(parseToolOutput({ success: true, output: "plain" }), { answer: "plain" });
    assert.deepEqual(parseToolOutput({ success: true, output: [{ type: "input_text", text: "a" }, { type: "input_text", text: "b" }] }), { answer: "a\nb" });
    assert.deepEqual(parseToolOutput({ success: false, error: "boom" }), { answer: { is_error: true, error: "boom" } });
    assert.deepEqual(parseToolOutput({ success: true, output: [{ type: "input_text", text: "shot" }, { type: "input_image", file_id: "file-x" }, { type: "input_image", image_url: BLUE_URL }] }, "events[0].output"), {
      text: "shot",
      images: [
        { type: "file", fileId: "file-x", param: "events[0].output[1].file_id" },
        { type: "base64", mediaType: "image/png", data: BLUE_B64 },
      ],
    });
    assert.deepEqual(codeParam(() => parseToolOutput({ success: true, output: [{ type: "output_text", text: "x" }] }, "events[0].output")), ["invalid_request_error", "events[0].output[0]"]);

    assert.equal(parsePurpose("user_data"), "user_data");
    assert.deepEqual(codeParam(() => parsePurpose("batch")), ["unsupported_parameter", "purpose"]);
    assert.deepEqual(codeParam(() => parsePurpose("nope")), ["invalid_request_error", "purpose"]);
    assert.equal(parseExpiresAfter(null, null), null);
    assert.equal(parseExpiresAfter("created_at", "3600"), 3600);
    assert.deepEqual(codeParam(() => parseExpiresAfter("created_at", "60")), ["invalid_request_error", "expires_after.seconds"]);
    assert.deepEqual(codeParam(() => parseExpiresAfter("last_active_at", "3600")), ["invalid_request_error", "expires_after.anchor"]);
  });

  it("shows a function output's images as input_image parts, without the runtime's [image] line", () => {
    const run = "run_img";
    const builder = new ItemBuilder(new Set(["snap"]), new Set());
    builder.add({ seq: 1, runId: run, role: "assistant", content: { text: "", toolCalls: [{ id: "call_1", name: "snap", args: {} }] }, createdAt: 1 });
    builder.add({ seq: 2, runId: run, role: "tool", content: { toolCallId: "call_1", toolName: "snap", text: "a screenshot\n[image 32×32]", toolImages: [{ contentType: "image/png" }], toolImageUrls: [BLUE_URL] }, createdAt: 2 });
    builder.add({ seq: 3, runId: run, role: "assistant", content: { text: "", toolCalls: [{ id: "call_2", name: "snap", args: {} }] }, createdAt: 3 });
    builder.add({ seq: 4, runId: run, role: "tool", content: { toolCallId: "call_2", toolName: "snap", text: "plain" }, createdAt: 4 });
    const outputs = builder.items.map((b) => b.item as Item).filter((i) => i.type === "function_call_output");
    assert.deepEqual(outputs.map((o) => o.output), [[{ type: "input_text", text: "a screenshot" }, { type: "input_image", image_url: BLUE_URL }], "plain"]);
  });
});

describe("the Files API against the Worker", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let fake: Server;
  let tenantKey: string;
  let openai: OpenAI;
  let otherOpenai: OpenAI;

  const v2 = async (path: string) => {
    const res = await fetch(`${workerUrl}${path}`, { headers: { authorization: `Bearer ${tenantKey}` } });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const idle = (id: string) => waitFor(() => openai.beta.agents.sessions.retrieve(id), (s) => s.status === "idle");
  const upload = async (bytes: Buffer, name: string, type: string, purpose: "user_data" | "vision" = "user_data") =>
    openai.files.create({ file: (await toFile(bytes, name, { type })) as never, purpose });

  before(async () => {
    // A fake api.openai.com for the importer: one vision file and one batch file.
    fake = createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${IMPORT_KEY}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "bad key", type: "invalid_request_error" } }));
        return;
      }
      const path = (req.url ?? "").split("?")[0];
      const page = (data: unknown[]) => JSON.stringify({ object: "list", data, first_id: null, last_id: null, has_more: false });
      if (path === "/v1/agents") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(page([]));
      } else if (path === "/v1/files") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(page([
          { id: "file-importedBlue01", object: "file", bytes: BLUE.byteLength, created_at: 1_790_000_000, expires_at: null, filename: "blue.png", purpose: "vision", status: "processed", status_details: null },
          { id: "file-importedBatch1", object: "file", bytes: 10, created_at: 1_790_000_001, expires_at: null, filename: "b.jsonl", purpose: "batch", status: "processed", status_details: null },
        ]));
      } else if (path === "/v1/files/file-importedBlue01/content") {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(BLUE);
      } else {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "not found", type: "invalid_request_error" } }));
      }
    });
    await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
    const addr = fake.address();
    assert.ok(addr && typeof addr === "object");

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-openai-files-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-openai-files-test",
        main: fileURLToPath(new URL("./fixtures/worker-with-codemode.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: {
          ADMIN_SECRET,
          VAULT_SECRET,
          CAMELFS_URL: "",
          CAMELFS_VM_PREWARM: "off",
          DEFAULT_MODEL: "mock/default",
          OPENAI_IMPORT_BASE_URL: `http://127.0.0.1:${addr.port}/v1`,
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
            { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
          ],
        },
        migrations: [
          { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
          { tag: "v2", new_sqlite_classes: ["VoiceCallDO", "CamelfsLineageDO"] },
          { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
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
    const tenant = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "openai-files", initialCreditsUsd: 5 });
    tenantKey = tenant.apiKey;
    const second = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "openai-files-b", initialCreditsUsd: 1 });
    openai = new OpenAI({ baseURL: `${workerUrl}/openai/v1`, apiKey: tenantKey, maxRetries: 0 });
    otherOpenai = new OpenAI({ baseURL: `${workerUrl}/openai/v1`, apiKey: second.apiKey, maxRetries: 0 });
  });

  after(async () => {
    await worker?.dispose();
    await new Promise<void>((resolve) => fake?.close(() => resolve()));
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("uploads, retrieves, lists, downloads and deletes files with OpenAI's File objects", async () => {
    const before = Math.floor(Date.now() / 1000);
    const blue = await upload(BLUE, "blue.png", "image/png", "vision");
    assert.match(blue.id, /^file-[A-Za-z0-9]{22}$/);
    assert.ok(blue.created_at >= before && blue.created_at <= before + 60);
    assert.deepEqual(blue as object, {
      id: blue.id,
      object: "file",
      bytes: BLUE.byteLength,
      created_at: blue.created_at,
      expires_at: null,
      filename: "blue.png",
      purpose: "vision",
      status: "processed",
      status_details: null,
    });
    const notes = await openai.files.create({
      file: (await toFile(Buffer.from("id,total\n42,9.50\n"), "orders.csv", { type: "text/csv" })) as never,
      purpose: "user_data",
      expires_after: { anchor: "created_at", seconds: 3600 },
    });
    assert.equal(notes.expires_at, notes.created_at + 3600);
    assert.equal(notes.purpose, "user_data");

    assert.deepEqual((await openai.files.retrieve(blue.id)) as object, blue);
    const listed = await all(openai.files.list());
    assert.deepEqual(listed.map((f) => f.id), [notes.id, blue.id]);
    assert.deepEqual((await all(openai.files.list({ order: "asc" }))).map((f) => f.id), [blue.id, notes.id]);
    assert.deepEqual((await all(openai.files.list({ purpose: "vision" }))).map((f) => f.id), [blue.id]);
    const first = await openai.files.list({ limit: 1 });
    assert.deepEqual([first.data.map((f) => f.id), first.has_more], [[notes.id], true]);
    const rawList = await fetch(`${workerUrl}/openai/v1/files?limit=1&order=asc`, { headers: { authorization: `Bearer ${tenantKey}` } });
    assert.deepEqual(await rawList.json(), { object: "list", data: [blue], first_id: blue.id, last_id: blue.id, has_more: true });

    const content = await openai.files.content(blue.id);
    assert.equal(content.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await content.arrayBuffer()), BLUE);
    // OpenAI does not let a user_data file be downloaded: its exact 400 (seen live, 2026-12-03), code and param null.
    const userDataRefusal = { message: "Not allowed to download files of purpose: user_data", type: "invalid_request_error", code: null, param: null };
    await assert.rejects(openai.files.content(notes.id), (e: unknown) => {
      assert.ok(e instanceof OpenAI.BadRequestError, String(e));
      assert.equal(e.status, 400);
      assert.deepEqual(e.error, userDataRefusal);
      assert.equal(e.code, null);
      assert.equal(e.type, "invalid_request_error");
      return true;
    });
    const rawRefusal = await fetch(`${workerUrl}/openai/v1/files/${notes.id}/content`, { headers: { authorization: `Bearer ${tenantKey}` } });
    assert.equal(rawRefusal.status, 400);
    assert.deepEqual(await rawRefusal.json(), { error: userDataRefusal });
    // The file is still there and usable; only its download is refused.
    assert.equal((await openai.files.retrieve(notes.id)).purpose, "user_data");

    // Another tenant cannot name them.
    await assert.rejects(otherOpenai.files.retrieve(blue.id), (e: unknown) => e instanceof OpenAI.NotFoundError);
    await assert.rejects(otherOpenai.files.content(blue.id), (e: unknown) => e instanceof OpenAI.NotFoundError);
    await assert.rejects(otherOpenai.files.delete(blue.id), (e: unknown) => e instanceof OpenAI.NotFoundError);
    assert.deepEqual(await all(otherOpenai.files.list()), []);

    // Explicit errors.
    await assert.rejects(openai.files.retrieve("file-doesNotExist00000000"), (e: unknown) => {
      assert.ok(e instanceof OpenAI.NotFoundError, String(e));
      assert.deepEqual(e.error, { message: "No such File object: file-doesNotExist00000000", type: "invalid_request_error", code: "not_found", param: "id" });
      return true;
    });
    await assert.rejects(
      openai.files.create({ file: (await toFile(Buffer.from("{}\n"), "b.jsonl")) as never, purpose: "batch" }),
      (e: unknown) => e instanceof OpenAI.BadRequestError && (e.error as { code?: string; param?: string }).code === "unsupported_parameter" && (e.error as { param?: string }).param === "purpose",
    );
    await assert.rejects(
      openai.files.create({ file: (await toFile(Buffer.from("x"), "x.txt")) as never, purpose: "user_data", expires_after: { anchor: "created_at", seconds: 60 } }),
      (e: unknown) => e instanceof OpenAI.BadRequestError && (e.error as { param?: string }).param === "expires_after.seconds",
    );
    const missing = await fetch(`${workerUrl}/openai/v1/files`, {
      method: "POST",
      headers: { authorization: `Bearer ${tenantKey}` },
      body: (() => {
        const f = new FormData();
        f.set("purpose", "user_data");
        return f;
      })(),
    });
    assert.equal(missing.status, 400);
    assert.equal(((await missing.json()) as { error: { param: string } }).error.param, "file");

    // Delete.
    assert.deepEqual(await openai.files.delete(notes.id), { id: notes.id, object: "file", deleted: true });
    await assert.rejects(openai.files.retrieve(notes.id), (e: unknown) => e instanceof OpenAI.NotFoundError);
    await assert.rejects(openai.files.delete(notes.id), (e: unknown) => e instanceof OpenAI.NotFoundError);
    assert.deepEqual((await all(openai.files.list())).map((f) => f.id), [blue.id]);
  });

  it("input_image with file_id reaches the model and comes back in the items; bad ids leave no session", async () => {
    const agents = openai.beta.agents;
    const blue = await upload(BLUE, "blue.png", "image/png", "vision");
    const body = {
      environment: { type: "none" },
      agent: { model: "mock/echo", instructions: "Reply as instructed.", tools: [] },
      input: [{ role: "user", content: [{ type: "input_text", text: "Name the color." }, { type: "input_image", file_id: blue.id, detail: "auto" }] }],
    };
    const created = (await agents.sessions.create(body as never)) as unknown as { id: string };
    await idle(created.id);
    const items = (await all(agents.sessions.items.list(created.id, { order: "asc" }))) as unknown as Item[];
    assert.deepEqual(items[0]!.content, [{ type: "input_text", text: "Name the color." }, { type: "input_image", image_url: BLUE_URL }]);
    const history = await v2(`/v2/agents/oai_${created.id}/history`);
    const user = (history.body.messages as Array<{ role: string; content: { files?: Array<{ contentType: string }> } }>).find((m) => m.role === "user")!;
    assert.deepEqual(user.content.files?.map((f) => f.contentType), ["image/png"]);

    // A later message, by file_id too.
    await agents.sessions.events.create(created.id, {
      events: [{ type: "agent.session.input.message", input: [{ role: "user", content: [{ type: "input_text", text: "Again." }, { type: "input_image", file_id: blue.id }] }] }],
    } as never);
    const later = await waitFor(() => all(agents.sessions.items.list(created.id, { order: "asc" })), (xs) => xs.length >= 4 && (xs.at(-1) as unknown as Item).role === "assistant");
    assert.deepEqual((later[2] as unknown as Item).content, [{ type: "input_text", text: "Again." }, { type: "input_image", image_url: BLUE_URL }]);

    // Refused before a session exists.
    const text = await upload(Buffer.from("not an image"), "notes.txt", "text/plain");
    const other = await otherOpenai.files.create({ file: (await toFile(BLUE, "theirs.png", { type: "image/png" })) as never, purpose: "vision" });
    const count = (await all(agents.sessions.list())).length;
    const refused = async (part: Record<string, unknown>, check: (e: InstanceType<typeof OpenAI.APIError>) => void) =>
      assert.rejects(agents.sessions.create({ ...body, input: [{ role: "user", content: [{ type: "input_text", text: "x" }, part] }] } as never), (e: unknown) => {
        assert.ok(e instanceof OpenAI.APIError, String(e));
        check(e);
        return true;
      });
    await refused({ type: "input_image", file_id: "file-doesNotExist00000000" }, (e) => {
      assert.equal(e.status, 404);
      assert.deepEqual(e.error, { message: "No such File object: file-doesNotExist00000000", type: "invalid_request_error", code: "not_found", param: "input[0].content[1].file_id" });
    });
    await refused({ type: "input_image", file_id: other.id }, (e) => assert.equal(e.status, 404));
    await refused({ type: "input_image", file_id: text.id }, (e) => {
      assert.equal(e.status, 400);
      assert.match(e.message, /not a PNG, JPEG, GIF or WebP/);
    });
    await refused({ type: "input_image", file_id: blue.id, image_url: BLUE_URL }, (e) => assert.equal(e.status, 400));
    assert.equal((await all(agents.sessions.list())).length, count, "no session was left behind");
  });

  it("environment files of type file_id are copied into the workspace before the first turn", async () => {
    const agents = openai.beta.agents;
    const orders = await upload(Buffer.from("id,total\n42,9.50\n"), "orders.csv", "text/csv");
    const created = await agents.sessions.create({
      agent: { model: "mock/default" } as never,
      environment: {
        type: "openai_hosted",
        files: [
          { type: "file_id", file_id: orders.id, path: "/workspace/data/orders.csv" },
          { type: "inline", path: "/workspace/readme.txt", data: Buffer.from("hi\n").toString("base64") },
        ],
      } as never,
      input: "Read the data.",
    });
    const shown = (created.environment as { files?: Array<Record<string, unknown>> }).files!;
    assert.deepEqual(
      shown.map((f) => ({ ...f, id: typeof f.id })),
      [
        { id: "string", file_id: orders.id, path: "/workspace/data/orders.csv", size_bytes: 17, type: "file_id" },
        { id: "string", path: "/workspace/readme.txt", size_bytes: 3, type: "inline" },
      ],
    );
    const agent = await v2(`/v2/agents/oai_${created.id}`);
    const repoId = agent.body.repoId as string;
    assert.equal((await v2(`/v2/repos/${repoId}/files?path=${encodeURIComponent("data/orders.csv")}`)).body.content, "id,total\n42,9.50\n");
    assert.equal((await v2(`/v2/repos/${repoId}/files?path=readme.txt`)).body.content, "hi\n");
    await idle(created.id);
    assert.deepEqual(((await agents.sessions.retrieve(created.id)).environment as { files: unknown[] }).files, shown);

    // A file that is not the tenant's, or is gone: OpenAI's 404 naming the file, and no session.
    const count = (await all(agents.sessions.list())).length;
    await assert.rejects(
      agents.sessions.create({
        agent: { model: "mock/default" } as never,
        environment: { type: "openai_hosted", files: [{ type: "file_id", file_id: "file-doesNotExist00000000", path: "/workspace/a.txt" }] } as never,
        input: "x",
      }),
      (e: unknown) => {
        assert.ok(e instanceof OpenAI.NotFoundError, String(e));
        assert.equal((e.error as { param?: string }).param, "environment.files[0].file_id");
        return true;
      },
    );
    assert.equal((await all(agents.sessions.list())).length, count, "no session was left behind");
  });

  it("environment files: writes into a session's live workspace and lists it (client.beta.agents.environments.files)", async () => {
    const agents = openai.beta.agents;
    const session = await agents.sessions.create({
      agent: { model: "mock/default" } as never,
      environment: { type: "openai_hosted", files: [{ type: "inline", path: "/workspace/start.txt", data: Buffer.from("s\n").toString("base64") }] } as never,
      input: "Hello.",
    });
    await idle(session.id);
    const envId = (session.environment as { id: string }).id;
    assert.match(envId, /^env_/);

    // Inline bytes, between turns: OpenAI's EnvironmentFile, 201.
    const raw = await fetch(`${workerUrl}/openai/v1/agents/environments/${envId}/files`, {
      method: "POST",
      headers: { authorization: `Bearer ${tenantKey}`, "content-type": "application/json" },
      body: JSON.stringify({ type: "inline", path: "/workspace/data/notes.md", data: Buffer.from("# notes\n").toString("base64") }),
    });
    assert.equal(raw.status, 201);
    assert.deepEqual(await raw.json(), { environment_id: envId, object: "agent.environment.file", path: "/workspace/data/notes.md", size_bytes: 8 });
    // A Files API file, through the SDK's own helper (files.create, then environments.files.create).
    const up = await agents.environments.files.upload(envId, { file: (await toFile(Buffer.from("id,total\n42,9.50\n"), "orders.csv", { type: "text/csv" })) as never, path: "/workspace/data/orders.csv" });
    assert.equal(up.uploadedFile.purpose, "user_data");
    assert.deepEqual(up.environmentFile as object, { environment_id: envId, object: "agent.environment.file", path: "/workspace/data/orders.csv", size_bytes: 17 });
    // Writing again replaces the file.
    assert.equal((await agents.environments.files.create(envId, { type: "inline", path: "/workspace/data/notes.md", data: Buffer.from("v2").toString("base64") })).size_bytes, 2);

    const agent = await v2(`/v2/agents/oai_${session.id}`);
    const repoId = agent.body.repoId as string;
    assert.equal((await v2(`/v2/repos/${repoId}/files?path=${encodeURIComponent("data/orders.csv")}`)).body.content, "id,total\n42,9.50\n");
    assert.equal((await v2(`/v2/repos/${repoId}/files?path=${encodeURIComponent("data/notes.md")}`)).body.content, "v2");

    // List: by path components, desc by default; `path` keeps a directory; token pages (`next` → `page`).
    const listed = await all(agents.environments.files.list(envId));
    assert.deepEqual(listed.map((f) => [f.path, f.size_bytes]), [["/workspace/start.txt", 2], ["/workspace/data/orders.csv", 17], ["/workspace/data/notes.md", 2]]);
    assert.ok(listed.every((f) => f.object === "agent.environment.file" && f.environment_id === envId));
    const first = await agents.environments.files.list(envId, { order: "asc", limit: 1, path: "/workspace/data" });
    assert.deepEqual([first.data.map((f) => f.path), first.has_more, typeof first.next], [["/workspace/data/notes.md"], true, "string"]);
    assert.deepEqual((await all(agents.environments.files.list(envId, { order: "asc", limit: 1, path: "/workspace/data" }))).map((f) => f.path), ["/workspace/data/notes.md", "/workspace/data/orders.csv"]);
    const rawList = await fetch(`${workerUrl}/openai/v1/agents/environments/${envId}/files?path=/workspace/nothing`, { headers: { authorization: `Bearer ${tenantKey}` } });
    assert.deepEqual(await rawList.json(), { object: "page", data: [], has_more: false, next: null });

    // The session's own environment is retrievable by its id.
    const info = await agents.environments.retrieve(envId);
    assert.equal(info.id, envId);
    assert.equal(info.object, "agent.environment");

    // The next turn runs with the files in place.
    await agents.sessions.events.create(session.id, { events: [{ type: "agent.session.input.message", input: [{ role: "user", content: [{ type: "input_text", text: "Again." }] }] }] });
    await idle(session.id);

    // Errors: OpenAI's shapes, named by the field.
    const bad = async (p: Promise<unknown>, cls: abstract new (...args: never[]) => InstanceType<typeof OpenAI.APIError>, param: string | null, code?: string) =>
      assert.rejects(p, (e: unknown) => {
        assert.ok(e instanceof cls, String(e));
        assert.equal((e.error as { param?: string | null }).param, param);
        if (code) assert.equal((e.error as { code?: string }).code, code);
        return true;
      });
    await bad(agents.environments.files.create(envId, { type: "inline", path: "/tmp/x", data: "" }), OpenAI.BadRequestError, "path");
    await bad(agents.environments.files.create(envId, { type: "inline", path: "/workspace/x", data: "not base64!" }), OpenAI.BadRequestError, "data");
    await bad(agents.environments.files.create(envId, { type: "file_id", path: "/workspace/x", file_id: "file-doesNotExist00000000" }), OpenAI.NotFoundError, "file_id", "not_found");
    await bad(agents.environments.files.list(envId, { path: "/etc" }), OpenAI.BadRequestError, "path");
    await bad(agents.environments.files.list(envId, { page: "garbage" } as never), OpenAI.BadRequestError, "page");
    await bad(agents.environments.files.create("env_doesNotExist", { type: "inline", path: "/workspace/x", data: "" }), OpenAI.NotFoundError, null, "not_found");
    // Another tenant cannot name the environment.
    await bad(otherOpenai.beta.agents.environments.files.list(envId), OpenAI.NotFoundError, null, "not_found");
    await bad(otherOpenai.beta.agents.environments.files.create(envId, { type: "inline", path: "/workspace/x", data: "" }), OpenAI.NotFoundError, null, "not_found");

    // A stored environment: files uploaded before any session exists are stored in its own repo, listed through the
    // files API, and copied into every session created from `environment_id` (no sandbox prewarm).
    const stored = await agents.environments.create({ environment: { type: "openai_hosted" } });
    assert.deepEqual(await all(agents.environments.files.list(stored.id)), []);
    const storedSeed = await agents.environments.files.create(stored.id, { type: "inline", path: "/workspace/seed/config.txt", data: Buffer.from("seed=1\n").toString("base64") });
    assert.deepEqual(storedSeed as object, { environment_id: stored.id, object: "agent.environment.file", path: "/workspace/seed/config.txt", size_bytes: 7 });
    const storedUpload = await agents.environments.files.upload(stored.id, {
      file: (await toFile(Buffer.from("hello-stored"), "stored.txt", { type: "text/plain" })) as never,
      path: "/workspace/seed/stored.txt",
    });
    assert.equal(storedUpload.environmentFile.size_bytes, 12);
    assert.deepEqual(
      (await all(agents.environments.files.list(stored.id, { order: "asc", path: "/workspace/seed" }))).map((f) => f.path),
      ["/workspace/seed/config.txt", "/workspace/seed/stored.txt"],
    );

    // First session created from `stored.id` receives the stored files before its first turn, and becomes the live target.
    const fromStored = await agents.sessions.create({ agent: { model: "mock/default" } as never, environment: { type: "openai_hosted", environment_id: stored.id } as never });
    await waitFor(() => all(agents.environments.files.list(stored.id)).catch(() => null), (v) => v !== null);
    const fromStoredRepo = (await v2(`/v2/agents/oai_${fromStored.id}`)).body.repoId as string;
    assert.equal((await v2(`/v2/repos/${fromStoredRepo}/files?path=${encodeURIComponent("seed/config.txt")}`)).body.content, "seed=1\n");
    assert.equal((await v2(`/v2/repos/${fromStoredRepo}/files?path=${encodeURIComponent("seed/stored.txt")}`)).body.content, "hello-stored");
    await agents.environments.files.create(stored.id, { type: "inline", path: "/workspace/in.txt", data: Buffer.from("x").toString("base64") });
    assert.equal((await v2(`/v2/repos/${fromStoredRepo}/files?path=in.txt`)).body.content, "x");

    // A second session created from `stored.id` also gets the stored pre-session files, and listing `stored.id` is now a 400.
    const fromStored2 = await agents.sessions.create({ agent: { model: "mock/default" } as never, environment: { type: "openai_hosted", environment_id: stored.id } as never });
    const fromStored2Repo = (await v2(`/v2/agents/oai_${fromStored2.id}`)).body.repoId as string;
    assert.equal((await v2(`/v2/repos/${fromStored2Repo}/files?path=${encodeURIComponent("seed/config.txt")}`)).body.content, "seed=1\n");
    await waitFor(
      () => agents.environments.files.list(stored.id).then(() => null, (e: unknown) => e),
      (e) => e instanceof OpenAI.BadRequestError && (e.error as { code?: string }).code === "unsupported_parameter",
    );
  });

  it("a function output's input_image parts (file_id and data URL) reach the model and show in the item", async () => {
    const agents = openai.beta.agents;
    const blue = await upload(BLUE, "blue.png", "image/png", "vision");
    const created = await agents.sessions.create({
      environment: { type: "none" },
      agent: {
        model: "mock/default",
        tools: [{ type: "function", name: "screenshot", description: "Take a screenshot", parameters: { type: "object", properties: {} } }],
      } as never,
      input: "[CALL:screenshot {}]",
    });
    const waiting = await waitFor(() => agents.sessions.retrieve(created.id), (s) => s.status === "requires_action");
    const action = (waiting.required_actions as Array<{ call_id: string; turn_id: string }>)[0]!;
    // A bad image is refused before anything is answered: the call stays pending.
    await assert.rejects(
      agents.sessions.events.create(created.id, {
        events: [{ type: "agent.session.input.tool_result", call_id: action.call_id, turn_id: action.turn_id, success: true, output: [{ type: "input_image", file_id: "file-doesNotExist00000000" }] }],
      } as never),
      (e: unknown) => e instanceof OpenAI.NotFoundError && (e.error as { param?: string }).param === "events[0].output[0].file_id",
    );
    assert.equal((await agents.sessions.retrieve(created.id)).status, "requires_action");
    await agents.sessions.events.create(created.id, {
      events: [
        {
          type: "agent.session.input.tool_result",
          call_id: action.call_id,
          turn_id: action.turn_id,
          success: true,
          output: [{ type: "input_text", text: "two screenshots" }, { type: "input_image", file_id: blue.id }, { type: "input_image", image_url: BLUE_URL }],
        },
      ],
    } as never);
    await idle(created.id);
    const items = (await all(agents.sessions.items.list(created.id, { order: "asc" }))) as unknown as Item[];
    const output = items.find((i) => i.type === "function_call_output")!;
    assert.deepEqual(output, {
      id: output.id,
      type: "function_call_output",
      call_id: action.call_id,
      output: [{ type: "input_text", text: "two screenshots" }, { type: "input_image", image_url: BLUE_URL }, { type: "input_image", image_url: BLUE_URL }],
      error: null,
      status: "completed",
      turn_id: action.turn_id,
    });
    // The model got image blocks: the runtime describes each one ([image w×h]) next to the text.
    const answer = items.at(-1)!;
    assert.equal(answer.role, "assistant");
    assert.match(JSON.stringify(answer.content), /two screenshots\\n\[image 32×32\]\\n\[image 32×32\]/);
  });

  it("the importer copies usable Files API files with their ids", async () => {
    const res = await fetch(`${workerUrl}/openai/v1/_camelrun/import`, {
      method: "POST",
      headers: { authorization: `Bearer ${tenantKey}`, "content-type": "application/json" },
      body: JSON.stringify({ openai_api_key: IMPORT_KEY, include: { agents: false, sessions: false, artifacts: false, automations: false, vaults: false } }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    assert.ok(!text.includes("FILESIMPORTKEY"));
    const report = JSON.parse(text) as { files: { imported: string[]; skipped: Array<{ id: string; reason: string }> } };
    assert.deepEqual(report.files.imported, ["file-importedBlue01"]);
    assert.deepEqual(report.files.skipped.map((s) => s.id), ["file-importedBatch1"]);
    assert.deepEqual((await openai.files.retrieve("file-importedBlue01")) as object, {
      id: "file-importedBlue01",
      object: "file",
      bytes: BLUE.byteLength,
      created_at: 1_790_000_000,
      expires_at: null,
      filename: "blue.png",
      purpose: "vision",
      status: "processed",
      status_details: null,
    });
    assert.deepEqual(Buffer.from(await (await openai.files.content("file-importedBlue01")).arrayBuffer()), BLUE);
    // Importing again skips it.
    const again = (await (
      await fetch(`${workerUrl}/openai/v1/_camelrun/import`, {
        method: "POST",
        headers: { authorization: `Bearer ${tenantKey}`, "content-type": "application/json" },
        body: JSON.stringify({ openai_api_key: IMPORT_KEY, include: { agents: false, sessions: false, artifacts: false, automations: false, vaults: false } }),
      })
    ).json()) as { files: { imported: string[] } };
    assert.deepEqual(again.files.imported, []);
  });
});
