import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createCamelRunCodingExtension } from "../worker/src/pi/extensions.ts";
import { CamelRun } from "../sdk/src/index.ts";
import {
  createCamelFsExecutionEnv,
  isVirtualSkillsPath,
  resolveCamelEnvPath,
} from "../worker/src/pi/camelfs-env.ts";
import { getSkillStore } from "../worker/src/skills.ts";
import type { Env } from "../worker/src/types.ts";
import { createFakeR2Bucket } from "./helpers/fake-r2.ts";

// Valid 1x1 transparent PNG
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

describe("pi/camelfs-env path normalization (unit)", () => {
  it("normalizes repo paths, /workspace, /bot, and virtual /.skills paths", () => {
    assert.equal(resolveCamelEnvPath("src/index.ts"), "/workspace/src/index.ts");
    assert.equal(resolveCamelEnvPath("./src/index.ts"), "/workspace/src/index.ts");
    assert.equal(resolveCamelEnvPath("/workspace/src/index.ts"), "/workspace/src/index.ts");
    assert.equal(resolveCamelEnvPath("/bot/src/index.ts"), "/workspace/src/index.ts");
    assert.equal(resolveCamelEnvPath("/.skills/camel-bots/sql-storage/SKILL.md"), "/.skills/camel-bots/sql-storage/SKILL.md");
    assert.equal(resolveCamelEnvPath(".skills/camel-bots/sql-storage/references/sdk.d.ts"), "/.skills/camel-bots/sql-storage/references/sdk.d.ts");
    assert.equal(resolveCamelEnvPath("/workspace/.skills/deploy/SKILL.md"), "/.skills/deploy/SKILL.md");

    assert.equal(isVirtualSkillsPath(resolveCamelEnvPath("/.skills/foo/SKILL.md")), true);
    assert.equal(isVirtualSkillsPath(resolveCamelEnvPath(".skills/foo/SKILL.md")), true);
    assert.equal(isVirtualSkillsPath(resolveCamelEnvPath("/bot/.skills/foo/SKILL.md")), true);
    assert.equal(isVirtualSkillsPath(resolveCamelEnvPath("src/index.ts")), false);
  });
});

test("pi-durable read: large file truncation, offset/limit, at-commit reads, images, and virtual /.skills (unit + mock CamelFS)", async (t) => {
  const largeLines = Array.from(
    { length: 2500 },
    (_, i) => `line-${String(i + 1).padStart(4, "0")}: ${"x".repeat(90)}`,
  );
  const largeText = largeLines.join("\n") + "\n"; // ~250 KB

  // Insert an APP1 segment after SOI to push the JPEG frame header beyond a short sniff.
  const jpeg = Buffer.from("/9j/4AAQSkZJRgABAQAAAAAAAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAABAAEDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAHCf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/ADoDFU3/2Q==", "base64");
  const contact = Buffer.concat([
    jpeg.subarray(0, 2), Buffer.from([0xff, 0xe1, 0, 136]), Buffer.from("Exif\0\0"), Buffer.alloc(128), jpeg.subarray(2),
  ]);
  const repoReads: Array<{ path: string; at: string }> = [];
  const filesByCommit: Record<string, Record<string, { content?: string; base64?: string; binary?: boolean }>> = {
    "refs/heads/main": {
      "contact.jpg": { base64: contact.toString("base64"), binary: true },
      "big.log": { content: largeText },
      "empty.txt": { content: "" },
      "oneline.txt": { content: "hello-one-line-without-newline" },
      "longline.txt": { content: `LONGSTART${"x".repeat(60_000)}LONGEND` },
      "src/app.ts": { content: "export const version = 2;\nconsole.log('v2');\n" },
      "assets/pixel.png": { base64: TINY_PNG_BASE64, binary: true },
    },
    "commit-v1": {
      "src/app.ts": { content: "export const version = 1;\nconsole.log('v1');\n" },
    },
  };

  const mockCamelfs: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname.endsWith("/read")) {
      const at = url.searchParams.get("at") ?? "refs/heads/main";
      const filePath = url.searchParams.get("path") ?? "";
      repoReads.push({ path: filePath, at });
      const entry = filesByCommit[at]?.[filePath];
      if (!entry) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "not_found", message: `File '${filePath}' not found` } }));
        return;
      }
      const size = entry.base64
        ? Buffer.from(entry.base64, "base64").byteLength
        : Buffer.byteLength(entry.content ?? "", "utf8");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          commit: at,
          path: filePath,
          size,
          mode: 0o644,
          binary: Boolean(entry.binary),
          content: entry.binary ? null : (entry.content ?? ""),
          base64: entry.binary ? (entry.base64 ?? "") : null,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => mockCamelfs.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    mockCamelfs.closeAllConnections();
    mockCamelfs.close();
  });
  const addr = mockCamelfs.address();
  assert.ok(addr && typeof addr === "object");

  const fakeEnv = {
    CAMELFS_URL: `http://127.0.0.1:${addr.port}`,
    CAMELFS_DEV_TOKEN: "test-token",
    MEDIA_BUCKET: createFakeR2Bucket(),
  } as unknown as Env;

  let ensureRepoCalls = 0;
  const ensureRepo = async () => {
    ensureRepoCalls++;
    return { repoId: "repo_1", lineage: "lin_1", branch: "refs/heads/main" };
  };

  // Seed R2 skill store and resolve skill for virtual skill lookup
  const tenantId = "tnt_pi_unit";
  const skillStore = getSkillStore(fakeEnv);
  await skillStore.upsertSkill(tenantId, "camel-bots/sql-storage", {
    description: "SQLite storage rules",
    markdown: "# SQL Storage\nLine 2\nLine 3\nLine 4\n",
    files: {
      "references/sdk.d.ts": "export interface SqlStorage {\n  exec(sql: string): void;\n}\n",
    },
  });
  const sqlSkill = (await skillStore.getSkill(tenantId, "camel-bots/sql-storage"))!;

  const envAt = (at?: string) => createCamelFsExecutionEnv({
    env: fakeEnv,
    tenantId,
    agentId: "agt_pi_unit",
    ensureRepo,
    getResolvedSkills: async () => [sqlSkill],
    at,
  });
  const coding = createCamelRunCodingExtension({ envAt });
  const base = coding.tools!.find(tool => tool.name === "read")!;
  const wrapper = coding.wraps!.find(w => w.kind === "tool" && w.tool === "read");
  assert.ok(wrapper?.kind === "tool");
  const readTool = wrapper.wrap(base);

  const runRead = async (args: {
    path: string; offset?: number; limit?: number; start_line?: number; end_line?: number; at?: string;
  }) => {
    const out = await readTool.execute(
      args as never,
      {
        env: envAt(),
        callId: "test_read",
        agent: async () => ({ model: undefined }),
        models: { getModel: () => undefined },
      } as never,
      BACKGROUND_CONTEXT,
    );
    const result = out as {
      structuredOutput?: unknown;
      output: Array<{ type: string; text?: string; mimeType?: string; data?: string }>;
      diagnostics?: Array<{ message: string }>;
    };
    if (result.output.some((b) => b.type === "image")) {
      assert.deepEqual(result.structuredOutput, result.output.find(b => b.type === "image"));
      return { content: result.output };
    }
    const text = result.output
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");
    const ranged = args.start_line !== undefined || args.end_line !== undefined;
    assert.equal(result.structuredOutput, ranged ? JSON.parse(text).content : text);
    const diagText = (result.diagnostics ?? []).map((d) => d.message).join("\n");
    return diagText ? `${text}\n${diagText}` : text;
  };

  // (a) Large 250 KB file truncates cleanly with pi-durable's 50KB cap + continuation diagnostic, with only 1 CamelFS read!
  repoReads.length = 0;
  const bigOut = await runRead({ path: "/workspace/big.log" });
  assert.equal(typeof bigOut, "string");
  const bigStr = bigOut as string;
  assert.ok(Buffer.byteLength(bigStr, "utf8") < 60 * 1024, "250KB file must never dump whole into context");
  assert.ok(bigStr.includes("line-0001:"));
  assert.match(bigStr, /Showing lines 1-\d+ of 2501 \(50\.0KB limit\)\. Use offset=\d+ to continue\./);
  assert.ok(repoReads.length <= 2, `expected at most 2 CamelFS reads, got ${repoReads.length}`);

  // Offset + limit reads exact 1-indexed line range with continuation hint
  const slicedOut = await runRead({
    path: "big.log",
    offset: 1200,
    limit: 3,
  });
  assert.equal(typeof slicedOut, "string");
  const slicedStr = slicedOut as string;
  assert.ok(slicedStr.includes("line-1200:"));
  assert.ok(slicedStr.includes("line-1201:"));
  assert.ok(slicedStr.includes("line-1202:"));
  assert.ok(!slicedStr.includes("line-1203:"));
  assert.match(slicedStr, /more lines in file\. Use offset=1203 to continue\./);

  // (b) Repo /bot path read
  const headOut = await runRead({ path: "/bot/src/app.ts" });
  assert.equal(headOut, "export const version = 2;\nconsole.log('v2');\n");

  // (c) Image read returns vision image block
  const imgOut = (await runRead({ path: "assets/pixel.png" })) as {
    content: Array<{ type: string; text?: string; mimeType?: string; data?: string }>;
  };
  assert.ok(Array.isArray(imgOut.content));
  const imgBlock = imgOut.content.find((b) => b.type === "image");
  assert.ok(imgBlock);
  assert.equal(imgBlock.mimeType, "image/png");
  assert.equal(imgBlock.data, TINY_PNG_BASE64);

  const range = { start_line: 1, end_line: 1, offset: 1, limit: 1 };
  const jpg = await runRead({ path: "contact.jpg", ...range, at: "" });
  assert.ok(typeof jpg !== "string");
  assert.ok(jpg.content.some(b => b.type === "image" && b.mimeType === "image/jpeg"));
  assert.ok(!jpg.content.some(b => b.type === "text" && b.text === "1"));
  const png = await runRead({ path: "assets/pixel.png", ...range });
  assert.ok(typeof png !== "string");
  assert.ok(png.content.some(b => b.type === "image" && b.mimeType === "image/png"));
  const line = await runRead({ path: "src/app.ts", start_line: 1, end_line: 1 });
  assert.ok(typeof line === "string");
  assert.equal(JSON.parse(line).content, "1: export const version = 2;");
  for (const args of [{ path: "empty.txt", end_line: 1 }, { path: "src/app.ts", start_line: 3 }]) {
    const empty = await runRead(args);
    assert.ok(typeof empty === "string");
    assert.equal(JSON.parse(empty).content, "");
  }
  const oneLine = await runRead({ path: "oneline.txt" });
  assert.equal(typeof oneLine, "string");
  assert.equal(oneLine, "hello-one-line-without-newline");
  assert.ok(!(oneLine as string).includes("Showing lines 1-0"));
  const oneLineRange = await runRead({ path: "oneline.txt", start_line: 1, end_line: 1 });
  assert.ok(typeof oneLineRange === "string");
  assert.equal(JSON.parse(oneLineRange).content, "1: hello-one-line-without-newline");
  const longLine = await runRead({ path: "longline.txt" });
  assert.equal(typeof longLine, "string");
  const longLineStr = longLine as string;
  assert.ok(longLineStr.includes("LONGSTART"), longLineStr.slice(0, 200));
  assert.ok(!longLineStr.includes("Showing lines 1-0"), longLineStr.slice(-200));
  assert.ok(longLineStr.length > 0);
  const old = { path: "src/app.ts", at: "commit-v1" };
  assert.equal(await runRead(old), "export const version = 1;\nconsole.log('v1');\n");
  const historical = await runRead({ ...old, start_line: 2 });
  assert.ok(typeof historical === "string");
  assert.equal(JSON.parse(historical).content, "2: console.log('v1');");
  await assert.rejects(runRead({ ...old, start_line: 2, end_line: 1 }), /end_line \(1\) must be >= start_line \(2\)/);

  // (d) Virtual /.skills/<slug>/SKILL.md & nested reference file reads without touching CamelFS or ensureRepo!
  const repoCallsBeforeSkills = ensureRepoCalls;
  const skillMdOut = await runRead({
    path: "/.skills/camel-bots/sql-storage/SKILL.md",
    offset: 2,
    limit: 2,
  });
  assert.equal(ensureRepoCalls, repoCallsBeforeSkills, "virtual skill read must not provision/touch repo");
  assert.equal(typeof skillMdOut, "string");
  assert.ok((skillMdOut as string).startsWith("Line 2\nLine 3"));
  assert.match(skillMdOut as string, /Use offset=4 to continue/);

  const skillRefOut = await runRead({
    path: "/.skills/camel-bots/sql-storage/references/sdk.d.ts",
  });
  assert.equal(skillRefOut, "export interface SqlStorage {\n  exec(sql: string): void;\n}\n");
});

test("End-to-end Miniflare R2 skills CRUD (including large customMetadata fallback) + agent read on /.skills and large CamelFS file", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-v2-pi-read-"));
  const adminSecret = "pi-read-admin";
  const vaultSecret = "pi-read-vault-32-bytes-minimum!!";

  const bigRepoContent =
    Array.from({ length: 2400 }, (_, i) => `repo-line-${i + 1}: ${"z".repeat(80)}`).join("\n") + "\n";

  // Mock CamelFS supporting lineage create + read
  const mockCamelfs: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/v1/lineages") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          lineage: "lin_test_pi",
          defaultRef: "refs/heads/main",
          commit: "c_head",
          tree: "t_head",
        }),
      );
      return;
    }
    if (req.method === "GET" && url.pathname.endsWith("/ls")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ commit: "c_head", entries: [] }));
      return;
    }
    if (req.method === "GET" && url.pathname.endsWith("/read")) {
      const filePath = url.searchParams.get("path") ?? "";
      const at = url.searchParams.get("at") ?? "refs/heads/main";
      if (filePath === "big.txt") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            commit: at,
            path: filePath,
            size: Buffer.byteLength(bigRepoContent, "utf8"),
            mode: 0o644,
            binary: false,
            content: bigRepoContent,
            base64: null,
          }),
        );
        return;
      }
      if (filePath === "notes.txt") {
        const content = at === "c_old" ? "old note\n" : "new note\n";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            commit: at,
            path: filePath,
            size: content.length,
            mode: 0o644,
            binary: false,
            content,
            base64: null,
          }),
        );
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "not_found", message: "Not found" } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  let llmStep = 0;
  const seenToolOutputs: Array<{ tool_call_id?: string; content: string }> = [];
  const mockLlm: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      messages?: Array<{ role: string; content: unknown; tool_call_id?: string }>;
    };
    const step = llmStep++;
    res.writeHead(200, { "Content-Type": "text/event-stream" });

    const send = (delta: Record<string, unknown>, finish: string | null = null, usage?: Record<string, number>) => {
      res.write(
        `data: ${JSON.stringify({
          id: `cmpl-${step}`,
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(usage ? { usage } : {}),
        })}\n\n`,
      );
    };

    if (step === 0) {
      send({
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: "call_skill_virtual",
            type: "function",
            function: {
              name: "read",
              arguments: JSON.stringify({ path: "/.skills/camel-bots/guide/SKILL.md" }),
            },
          },
          {
            index: 1,
            id: "call_big_repo",
            type: "function",
            function: {
              name: "read",
              arguments: JSON.stringify({ path: "big.txt" }),
            },
          },
          {
            index: 2,
            id: "call_old_commit",
            type: "function",
            function: {
              name: "read",
              arguments: JSON.stringify({ path: "notes.txt", at: "c_old" }),
            },
          },
        ],
      });
      send({}, "tool_calls", { prompt_tokens: 100, completion_tokens: 20 });
    } else {
      for (const m of body.messages ?? []) {
        if (m.role === "tool") {
          seenToolOutputs.push({ tool_call_id: m.tool_call_id, content: String(m.content ?? "") });
        }
      }
      send({ role: "assistant", content: "All read checks passed." });
      send({}, "stop", { prompt_tokens: 200, completion_tokens: 10 });
    }
    res.write("data: [DONE]\n\n");
    res.end();
  });

  await Promise.all([
    new Promise<void>((resolve) => mockCamelfs.listen(0, "127.0.0.1", resolve)),
    new Promise<void>((resolve) => mockLlm.listen(0, "127.0.0.1", resolve)),
  ]);
  t.after(() => {
    mockCamelfs.closeAllConnections();
    mockCamelfs.close();
    mockLlm.closeAllConnections();
    mockLlm.close();
  });

  const fsAddr = mockCamelfs.address();
  const llmAddr = mockLlm.address();
  assert.ok(fsAddr && typeof fsAddr === "object");
  assert.ok(llmAddr && typeof llmAddr === "object");

  const wranglerConfig = join(dir, "wrangler.json");
  writeFileSync(
    wranglerConfig,
    JSON.stringify({
      name: "camelrun-v2-pi-read-test",
      main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: {
        ADMIN_SECRET: adminSecret,
        VAULT_SECRET: vaultSecret,
        CAMELFS_URL: `http://127.0.0.1:${fsAddr.port}`,
        CAMELFS_DEV_TOKEN: "dev-token",
        DEFAULT_MODEL: "mock/default",
      },
      r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "pi-read-test-media" }],
      durable_objects: {
        bindings: [
          { name: "TENANT_DO", class_name: "TenantDO" },
          { name: "AGENT_DO", class_name: "AgentDO" },
        ],
      },
      migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }],
    }),
  );
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const worker = await unstable_startWorker({
    config: wranglerConfig,
    dev: { persist: false, logLevel: "none" },
  });
  t.after(() => worker.dispose());

  const origin = "https://pi-read.test";
  const fetcher = worker.fetch.bind(worker) as unknown as typeof fetch;
  const tenant = await CamelRun.createTenant({
    baseUrl: origin,
    fetch: fetcher,
    adminKey: adminSecret,
    name: "pi-read-tenant",
    initialCreditsUsd: 5,
  });
  const camel = new CamelRun({ baseUrl: origin, fetch: fetcher, apiKey: tenant.apiKey });
  t.after(() => camel.close());

  // Upsert a normal skill AND a skill whose metadata exceeds R2's 2 KiB customMetadata cap (45 long-named files)
  await camel.skills.upsert("camel-bots/guide", {
    description: "Guide for Camel Bots",
    tags: ["guide"],
    markdown: "# Camel Bots Guide\nAlways use R2-backed skills.\n",
  });

  const manyFiles: Record<string, string> = {};
  for (let i = 0; i < 45; i++) {
    manyFiles[`references/very_long_reference_module_name_${String(i).padStart(2, "0")}.d.ts`] =
      `export const n${i} = ${i};\n`;
  }
  const bigMetaSummary = await camel.skills.upsert("camel-bots/many-refs", {
    description: "D".repeat(900),
    tags: ["large-meta"],
    markdown: "# Many Refs\n",
    files: manyFiles,
  });
  assert.equal(bigMetaSummary.files.length, 45);

  const listed = await camel.skills.list({ prefix: "camel-bots/" });
  assert.deepEqual(
    listed.map((s) => s.slug),
    ["camel-bots/guide", "camel-bots/many-refs"],
  );
  const listedMany = listed.find((s) => s.slug === "camel-bots/many-refs")!;
  assert.equal(listedMany.files.length, 45);
  assert.equal(listedMany.description.length, 900);
  assert.deepEqual(listedMany.tags, ["large-meta"]);

  // Configure provider to mock LLM
  const provRes = await worker.fetch(`${origin}/v2/providers/openai`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${tenant.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      apiKey: "sk-test",
      baseUrl: `http://127.0.0.1:${llmAddr.port}/v1`,
      apiStyle: "openai-chat",
    }),
  });
  assert.equal(provRes.status, 200);

  const agent = await camel.agents.upsert("pi-read-agent", {
    model: "openai/gpt-4o-mini",
    builtins: ["files"],
    skills: ["camel-bots/guide"],
  });

  const run = await agent.run("Read skill, big file, and old commit", { wait: true });
  assert.equal(run.status, "completed", JSON.stringify(run.error));
  assert.equal(run.text, "All read checks passed.");

  const skillOut = seenToolOutputs.find((o) => o.tool_call_id === "call_skill_virtual")!;
  assert.ok(skillOut.content.includes("Always use R2-backed skills."));

  const bigOut = seenToolOutputs.find((o) => o.tool_call_id === "call_big_repo")!;
  assert.ok(bigOut.content.includes("repo-line-1:"));
  assert.match(bigOut.content, /Showing lines 1-\d+ of 2401 \(50\.0KB limit\)\. Use offset=\d+ to continue\./);
  assert.ok(Buffer.byteLength(bigOut.content, "utf8") < 60 * 1024);

  const oldOut = seenToolOutputs.find((o) => o.tool_call_id === "call_old_commit")!;
  assert.equal(oldOut.content, "old note\n");
});
