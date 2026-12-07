/**
 * Dreaming folds the agent's whole history into MEMORY.md, a chunk at a time and only what it has not seen yet, and
 * the agent is told the file exists (one constant system prompt line, when it has a tool to read it). Before, a dream
 * read only the newest 100 messages and the last compaction summary.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { cleanMemoryDoc, dreamChunks, dreamItemLine, dreamUserPrompt, MEMORY_FILE_PROMPT_LINE } from "../worker/src/pi/dream-core.ts";

const ADMIN_KEY = "fixture-dream-admin";

test("dream-core: lines, chunks, prompts", () => {
  const line = dreamItemLine({ seq: 3, role: "tool", toolName: "web_fetch", createdAt: Date.UTC(2023, 4, 20, 10, 5), text: "x".repeat(2_500) });
  assert.match(line, /^\[2023-05-20 10:05\] tool web_fetch: x{2000} \[… 500 more characters\]$/);
  assert.deepEqual(dreamChunks(["a".repeat(10), "b".repeat(10), "c".repeat(30)], 25), [["a".repeat(10), "b".repeat(10)], ["c".repeat(30)]]);
  const prompt = dreamUserPrompt("# Memory\n- cat: Pastel", ["[2023-05-20 10:00] user: hi"], 2, 3, true);
  assert.match(prompt, /<memory>\n# Memory\n- cat: Pastel\n<\/memory>/);
  assert.match(prompt, /part 2 of 3 in this pass \(more follows in a later pass\)/);
  assert.equal(cleanMemoryDoc("```markdown\n# M\n- a\n```"), "# M\n- a");
});

test("dream folds the full history in chunks, incrementally, and the prompt then names MEMORY.md", { timeout: 120_000 }, async (t) => {
  const llmBodies: Array<{ instructions?: string; input?: Array<{ role?: string; content?: unknown }> }> = [];
  const writes: string[] = [];
  // Lightweight multi-lineage in-memory camelFS mock supporting refs, ls, lease, read, and write.
  const lineages = new Map<
    string,
    { refs: Map<string, string>; commits: Map<string, Map<string, string>> }
  >();
  let seqId = 0;
  const hashOf = (s: string) => `h_${Buffer.from(s).toString("hex").slice(0, 24)}_${s.length}`;
  const getLin = (id: string) => {
    let l = lineages.get(id);
    if (!l) {
      l = { refs: new Map([["refs/heads/main", "c0"]]), commits: new Map([["c0", new Map()]]) };
      lineages.set(id, l);
    }
    return l;
  };
  const resolveFiles = (lin: { refs: Map<string, string>; commits: Map<string, Map<string, string>> }, at: string) => {
    const commit = lin.refs.get(at) ?? at;
    return { commit, files: lin.commits.get(commit) ?? new Map<string, string>() };
  };

  const responsesSse = (text: string) =>
    [
      `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } })}\n\n`,
      `event: response.content_part.added\ndata: ${JSON.stringify({ type: "response.content_part.added", item_id: "msg_1", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } })}\n\n`,
      `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: text })}\n\n`,
      `event: response.output_text.done\ndata: ${JSON.stringify({ type: "response.output_text.done", item_id: "msg_1", output_index: 0, content_index: 0, text })}\n\n`,
      `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] } })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_1", status: "completed", usage: { input_tokens: 1000, output_tokens: 200, total_tokens: 1200, input_tokens_details: { cached_tokens: 0 } } } })}\n\n`,
    ].join("");

  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = u.pathname;
    if (path === "/openai/v1/responses") {
      const body = JSON.parse(raw);
      llmBodies.push(body);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(responsesSse(`# Memory\n- pass ${llmBodies.length}: cat is called Pastel`));
      return;
    }
    if (path === "/camelfs/v1/lineages" && req.method === "POST") {
      const body = raw ? (JSON.parse(raw) as { lineage?: string }) : {};
      const id = body.lineage || `lin_dream_${++seqId}`;
      getLin(id);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ lineage: id, defaultRef: "refs/heads/main", commit: "c0", tree: "t0" }));
      return;
    }
    const linMatch = /^\/camelfs\/v1\/lineages\/([^/]+)\/(.+)$/.exec(path);
    if (linMatch) {
      const linId = decodeURIComponent(linMatch[1]!);
      const op = linMatch[2]!;
      const lin = getLin(linId);
      if (op === "refs" && req.method === "GET") {
        const prefix = u.searchParams.get("prefix") ?? "";
        const refs = [...lin.refs.entries()]
          .filter(([name]) => !prefix || name.startsWith(prefix))
          .map(([name, commit]) => ({ name, commit, tree: `t_${commit}`, updatedAt: Date.now() }));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ refs }));
        return;
      }
      if (op === "refs" && req.method === "POST") {
        const body = JSON.parse(raw) as { ref: string; commit?: string; delete?: boolean };
        if (body.delete) {
          lin.refs.delete(body.ref);
        } else if (body.commit) {
          lin.refs.set(body.ref, body.commit);
        }
        const commit = body.commit ?? "";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ref: body.ref, commit, tree: `t_${commit}` }));
        return;
      }
      if (op === "lease" && req.method === "POST") {
        const body = JSON.parse(raw) as { ref: string; holder: string; ttlMs?: number };
        const commit = lin.refs.get(body.ref) ?? "c0";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ref: body.ref, commit, tree: `t_${commit}`, holder: body.holder, epoch: 1, expiresAt: Date.now() + 60_000 }));
        return;
      }
      if (op === "ls" && req.method === "GET") {
        const at = u.searchParams.get("at") || "refs/heads/main";
        const dir = (u.searchParams.get("path") || "").replace(/^\/+|\/+$/g, "");
        const { commit, files } = resolveFiles(lin, at);
        const entries = [...files.entries()]
          .filter(([p]) => (!dir || p === dir || p.startsWith(`${dir}/`)))
          .map(([p, content]) => ({ path: p, type: "file", size: Buffer.byteLength(content), mode: 0o644, hash: hashOf(content) }));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ commit, entries }));
        return;
      }
      if (op === "read" && req.method === "GET") {
        const at = u.searchParams.get("at") || "refs/heads/main";
        const filePath = (u.searchParams.get("path") || "").replace(/^\/+/, "");
        const { commit, files } = resolveFiles(lin, at);
        const content = files.get(filePath);
        if (content === undefined) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: "not_found", message: `${filePath} not found` } }));
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ commit, path: filePath, size: Buffer.byteLength(content), mode: 0o644, binary: false, content, base64: null }));
        }
        return;
      }
      if (op === "write" && req.method === "POST") {
        const body = JSON.parse(raw) as { ref: string; puts?: Array<{ path: string; content: string }>; deletes?: string[] };
        const curCommit = lin.refs.get(body.ref) ?? "c0";
        const nextFiles = new Map(lin.commits.get(curCommit) ?? []);
        const changed: string[] = [];
        for (const p of body.puts ?? []) {
          const rel = p.path.replace(/^\/+/, "");
          nextFiles.set(rel, p.content);
          changed.push(rel);
          if (rel === "MEMORY.md" && body.ref === "refs/heads/main") writes.push(p.content);
        }
        for (const d of body.deletes ?? []) {
          const rel = d.replace(/^\/+/, "");
          nextFiles.delete(rel);
          changed.push(rel);
        }
        const nextCommit = `c_${++seqId}`;
        lin.commits.set(nextCommit, nextFiles);
        lin.refs.set(body.ref, nextCommit);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ commit: nextCommit, tree: `t_${nextCommit}`, changed, totalBytes: 0 }));
        return;
      }
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const mockUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

  const dir = mkdtempSync(join(tmpdir(), "camelrun-dream-full-"));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "dream-full-history-test",
    main: fileURLToPath(new URL("./fixtures/workflow-balance-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ADMIN_SECRET: ADMIN_KEY,
      VAULT_SECRET: "fixture-dream-full-vault-32-bytes!",
      DEFAULT_MODEL: "azure/gpt-6.2-sol",
      AZURE_OPENAI_SOL_ENDPOINT: mockUrl,
      AZURE_OPENAI_SOL_API_KEY: "fixture-azure-key",
      CAMELFS_URL: `${mockUrl}/camelfs`,
      CAMELFS_DEV_TOKEN: "fixture-camelfs-dev-token",
    },
    durable_objects: { bindings: [{ name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }],
  }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = await unstable_startWorker({
    config,
    dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());
  const origin = "https://dream-full.test";
  const fetcher = worker.fetch.bind(worker) as unknown as typeof fetch;
  const owner = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: ADMIN_KEY, name: "dream-tenant", initialCreditsUsd: 20 });
  const headers = { authorization: `Bearer ${owner.apiKey}`, "content-type": "application/json" };
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetcher(`${origin}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };

  const put = await call("PUT", "/v2/agents/dreamer", { model: "azure/gpt-6.2-sol", instructions: "Helper.", builtins: ["files"] });
  assert.equal(put.status, 201, JSON.stringify(put.json));
  // 300 messages, about 600K characters: more than the newest 100, and two chunks of history for the dream.
  const T0 = Date.UTC(2023, 4, 20, 10, 0);
  const messages = Array.from({ length: 300 }, (_, i) => ({
    seq: i + 1,
    runId: `run_${Math.floor(i / 2)}`,
    role: i % 2 === 0 ? "user" : "assistant",
    content: { text: i === 0 ? "My cat is called Pastel." : `filler ${i} `.repeat(200) },
    tokensEst: 500,
    createdAt: T0 + i * 60_000,
  }));
  for (let i = 0; i < messages.length; i += 100) {
    const imp = await call("POST", "/v2/agents/dreamer/import-history", { messages: messages.slice(i, i + 100), append: i > 0 });
    assert.equal(imp.status, 200, JSON.stringify(imp.json));
  }

  const first = await call("POST", "/v2/agents/dreamer/dream", {});
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.chunks, 2);
  assert.equal(first.json.remaining, false);
  assert.equal(llmBodies.length, 2);
  const promptOf = (b: (typeof llmBodies)[number]) => JSON.stringify(b.input ?? b);
  assert.match(promptOf(llmBodies[0]!), /\[2023-05-20 10:00\] user: My cat is called Pastel\./, "the oldest message reaches the dream");
  assert.match(promptOf(llmBodies[0]!), /part 1 of 2/);
  assert.match(promptOf(llmBodies[1]!), /part 2 of 2/);
  assert.match(promptOf(llmBodies[1]!), /pass 1: cat is called Pastel/, "the second chunk folds into the first chunk's file");
  assert.match(JSON.stringify(llmBodies[0]!.instructions ?? llmBodies[0]), /long-term memory file/);
  assert.ok(writes.length >= 1, "merged MEMORY.md written to store and synced to workspace");
  assert.match(writes.at(-1)!, /pass 2: cat is called Pastel/);

  // Only new history goes into the next pass.
  const run = await call("POST", "/v2/agents/dreamer/runs", { prompt: "I adopted a second cat, Nata.", wait: true });
  assert.equal(run.status, 200, JSON.stringify(run.json));
  // The run's request carried the MEMORY.md line in its instructions (a dream wrote the file, and `files` reads it).
  const runBody = llmBodies[2]!;
  assert.ok(JSON.stringify(runBody).includes(MEMORY_FILE_PROMPT_LINE.slice(0, 60)), "the system prompt names MEMORY.md");
  const second = await call("POST", "/v2/agents/dreamer/dream", {});
  assert.equal(second.status, 200, JSON.stringify(second.json));
  assert.equal(second.json.chunks, 1);
  const secondPrompt = promptOf(llmBodies[3]!);
  assert.match(secondPrompt, /I adopted a second cat, Nata\./);
  assert.doesNotMatch(secondPrompt, /My cat is called Pastel\./, "history already folded is not sent again");
  assert.match(secondPrompt, /<memory>\\n# Memory\\n- pass 2: cat is called Pastel/, "the file so far is the starting point");
});
