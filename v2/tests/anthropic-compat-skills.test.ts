/**
 * Claude Managed Agents compatibility: the Skills API (`/anthropic/v1/skills*`) with the official SDK 1.14.0
 * (`client.skills` and `client.beta.skills`), each version a camelRun tenant skill, and sessions that run the pinned
 * or newest version.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import * as zlib from "node:zlib";
import Anthropic, { toFile } from "@anthropic-ai/sdk";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";

const ADMIN_SECRET = "test-admin-secret-anthropic-skills";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";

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

const skillMd = (name: string, description: string, body: string) => `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;
const file = (text: string | Buffer, name: string) => toFile(typeof text === "string" ? Buffer.from(text) : text, name, { type: "text/markdown" });

const SKILL_KEYS = ["created_at", "display_name", "id", "latest_version_id", "source", "type", "updated_at"];
const VERSION_KEYS = ["created_at", "description", "id", "name", "skill_id", "type"];

type StreamEvent = { type: string; [k: string]: unknown };

/** The entries of a stored (uncompressed) zip, by walking its local file headers, checking each CRC-32. */
function unzipStored(bytes: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {};
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  while (at + 30 <= bytes.length && view.getUint32(at, true) === 0x04034b50) {
    assert.equal(view.getUint16(at + 8, true), 0, "stored, not compressed");
    const size = view.getUint32(at + 18, true);
    const nameLen = view.getUint16(at + 26, true);
    const extraLen = view.getUint16(at + 28, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 30, at + 30 + nameLen));
    const data = bytes.subarray(at + 30 + nameLen + extraLen, at + 30 + nameLen + extraLen + size);
    assert.equal(view.getUint32(at + 14, true), zlib.crc32(data), `CRC-32 of ${name}`);
    out[name] = new TextDecoder().decode(data);
    at += 30 + nameLen + extraLen + size;
  }
  assert.equal(view.getUint32(at, true), 0x02014b50, "the central directory follows the entries");
  return out;
}

describe("Managed Agents compatibility: Skills API", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let client: Anthropic;
  let other: Anthropic;
  let tenantKey: string;
  let envId: string;

  const v2 = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${workerUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${tenantKey}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const sessionSkills = async (sessionId: string) => (await v2("GET", `/v2/agents/cma_${sessionId}`)).body.skills as string[];
  const isStatus = (cls: new (...args: never[]) => Error, pattern?: RegExp) => (e: unknown) =>
    e instanceof cls && (!pattern || pattern.test((e as Error).message));

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-anthropic-skills-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-anthropic-skills-test",
        main: fileURLToPath(new URL("./fixtures/worker-with-codemode.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: { ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "", CAMELFS_VM_PREWARM: "off", DEFAULT_MODEL: "mock/default" },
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
    const tenant = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "anthropic-skills", initialCreditsUsd: 5 });
    tenantKey = tenant.apiKey;
    client = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey: tenantKey, maxRetries: 0 });
    const second = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "anthropic-skills-b", initialCreditsUsd: 1 });
    other = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey: second.apiKey, maxRetries: 0 });
    envId = (await client.beta.environments.create({ name: "skills" })).id;
  });

  after(async () => {
    await worker?.dispose();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("creates, lists, retrieves and versions skills with the vendor's shapes, each version its own camelRun skill", async () => {
    const created = await client.skills.create({
      files: [
        await file(skillMd("report-style", "How reports are written here", "VERSION-ONE-MARKER: write in short sentences."), "report-style/SKILL.md"),
        await file("Use plain words.", "report-style/references/tone.md"),
      ],
      display_name: "Report style",
    });
    assert.deepEqual(Object.keys(created).sort(), SKILL_KEYS);
    assert.match(created.id, /^skill_01[a-z0-9]{22}$/);
    assert.match(created.latest_version_id, /^skver_01[a-z0-9]{22}$/);
    assert.equal(created.type, "skill");
    assert.equal(created.display_name, "Report style");
    assert.deepEqual(created.source, { type: "custom" });
    assert.equal(created.created_at, created.updated_at);
    assert.ok(Date.parse(created.created_at) > 0);
    const v1 = created.latest_version_id;

    // The version is a camelRun tenant skill of its own: SKILL.md as markdown, the rest as files, paths below the root.
    const slug1 = `cma/report-style/${v1}`;
    const camel = await v2("GET", `/v2/skills/${slug1}`);
    assert.equal(camel.status, 200, JSON.stringify(camel.body));
    assert.equal(camel.body.name, "report-style");
    assert.equal(camel.body.description, "How reports are written here");
    assert.match(camel.body.markdown as string, /VERSION-ONE-MARKER/);
    assert.deepEqual(camel.body.files, { "references/tone.md": "Use plain words." });

    assert.deepEqual(await client.skills.retrieve(created.id), created);
    // client.beta.skills (SDK 1.14.0 sends no skills beta header) gets the same objects; SKILL.md may sit at the root.
    const second = await client.beta.skills.create({ files: [await file(skillMd("sql-notes", "Notes about SQL", "Use bound parameters."), "SKILL.md")] });
    assert.equal(second.display_name, "sql-notes", "display_name defaults to the frontmatter name");
    assert.deepEqual(await client.beta.skills.retrieve(second.id), second);

    // List: newest first, `{ data, next_page }` pages.
    const firstPage = await client.skills.list({ limit: 1 });
    assert.deepEqual(firstPage.data.map((s) => s.id), [second.id]);
    assert.ok(firstPage.next_page);
    const all: string[] = [];
    for await (const s of client.skills.list({ limit: 1 })) all.push(s.id);
    assert.deepEqual(all, [second.id, created.id]);
    const rawList = (await (await fetch(`${workerUrl}/anthropic/v1/skills?source=custom`, { headers: { "x-api-key": tenantKey } })).json()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(rawList).sort(), ["data", "next_page"]);
    assert.equal(rawList.next_page, null);
    await assert.rejects(client.skills.list({ source: "anthropic" }), isStatus(Anthropic.BadRequestError, /Not supported.*prebuilt/));

    // A new version: same name, newest first, `latest` resolves, the skill points at it.
    const version2 = await client.skills.versions.create(created.id, {
      files: [await file(skillMd("report-style", "How reports are written here, v2", "VERSION-TWO-MARKER: use lists."), "report-style/SKILL.md")],
    });
    assert.deepEqual(Object.keys(version2).sort(), VERSION_KEYS);
    assert.equal(version2.type, "skill_version");
    assert.equal(version2.skill_id, created.id);
    assert.equal(version2.name, "report-style");
    assert.equal(version2.description, "How reports are written here, v2");
    const after2 = await client.skills.retrieve(created.id);
    assert.equal(after2.latest_version_id, version2.id);
    assert.equal(after2.created_at, created.created_at);
    assert.ok(after2.updated_at >= created.updated_at);
    const versions: string[] = [];
    for await (const v of client.skills.versions.list(created.id)) versions.push(v.id);
    assert.deepEqual(versions, [version2.id, v1]);
    assert.deepEqual(await client.skills.versions.retrieve("latest", { skill_id: created.id }), version2);
    assert.deepEqual(await client.beta.skills.versions.retrieve(v1, { skill_id: created.id }), {
      id: v1,
      created_at: created.created_at,
      description: "How reports are written here",
      name: "report-style",
      skill_id: created.id,
      type: "skill_version",
    });
    // The first version's camelRun skill is untouched.
    assert.match((await v2("GET", `/v2/skills/${slug1}`)).body.markdown as string, /VERSION-ONE-MARKER/);
    assert.match((await v2("GET", `/v2/skills/cma/report-style/${version2.id}`)).body.markdown as string, /VERSION-TWO-MARKER/);

    await assert.rejects(
      client.skills.versions.create(created.id, { files: [await file(skillMd("other-name", "x", "y"), "SKILL.md")] }),
      isStatus(Anthropic.BadRequestError, /same name/),
    );
    // Another tenant sees none of it.
    await assert.rejects(other.skills.retrieve(created.id), isStatus(Anthropic.NotFoundError));
    await assert.rejects(other.skills.versions.retrieve(v1, { skill_id: created.id }), isStatus(Anthropic.NotFoundError));
    assert.deepEqual((await other.skills.list()).data, []);
    await assert.rejects(client.skills.retrieve("skill_01nope"), isStatus(Anthropic.NotFoundError));
    // Download: the version's own files (not the newest version's), as a zip under the skill's directory.
    const download = await client.beta.skills.versions.download(v1, { skill_id: created.id });
    assert.equal(download.headers.get("content-type"), "application/zip");
    const entries = unzipStored(new Uint8Array(await download.arrayBuffer()));
    assert.deepEqual(Object.keys(entries), ["report-style/SKILL.md", "report-style/references/tone.md"]);
    assert.match(entries["report-style/SKILL.md"]!, /VERSION-ONE-MARKER/);
    assert.equal(entries["report-style/references/tone.md"], "Use plain words.");
    const latest = unzipStored(new Uint8Array(await (await client.beta.skills.versions.download("latest", { skill_id: created.id })).arrayBuffer()));
    assert.match(latest["report-style/SKILL.md"]!, /VERSION-TWO-MARKER/);
    await assert.rejects(client.beta.skills.versions.download("skver_01nope", { skill_id: created.id }), isStatus(Anthropic.NotFoundError));
    await assert.rejects(other.beta.skills.versions.download(v1, { skill_id: created.id }), isStatus(Anthropic.NotFoundError));
  });

  it("validates uploads as Anthropic documents, then as camelRun stores skills", async () => {
    const refused = async (files: Array<Awaited<ReturnType<typeof file>>>, pattern: RegExp, extra: Record<string, unknown> = {}) =>
      assert.rejects(client.skills.create({ files, ...extra }), (e: unknown) => e instanceof Anthropic.APIError && (e.status === 400 || e.status === 413) && pattern.test(e.message));
    await refused([await file("no skill here", "x/README.md")], /x\/SKILL\.md' is missing/);
    await refused([await file(skillMd("a", "b", "c"), "a/SKILL.md"), await file("x", "b/other.md")], /same top-level directory/);
    await refused([await file("# no frontmatter", "SKILL.md")], /YAML frontmatter/);
    await refused([await file("---\nname: no-desc\n---\nbody", "SKILL.md")], /description is required/);
    await refused([await file(skillMd("Bad_Name", "d", "b"), "SKILL.md")], /lowercase letters, numbers and hyphens/);
    await refused([await file(skillMd("my-claude-helper", "d", "b"), "SKILL.md")], /reserved word 'claude'/);
    await refused([await file(skillMd("tags", "has <b>tags</b>", "b"), "SKILL.md")], /XML tags/);
    await refused([await file(skillMd("long", "x".repeat(1025), "b"), "SKILL.md")], /at most 1024/);
    await refused([await file(skillMd("dn", "d", "b"), "SKILL.md")], /display_name/, { display_name: "x".repeat(256) });
    await refused([await file(skillMd("bin", "d", "b"), "bin/SKILL.md"), await file(Buffer.from([0xff, 0xfe, 0x00, 0x81]), "bin/blob.bin")], /not UTF-8 text/);
    await refused([await file(skillMd("big", "d", "x".repeat(600 * 1024)), "SKILL.md")], /at most 524288 bytes/);
    await refused([await file(skillMd("sp", "d", "b"), "sp/SKILL.md"), await file("x", "sp/with space.md")], /camelRun skill file paths/);
    // The skills-2025-10-02 beta shapes are not served.
    const beta = await fetch(`${workerUrl}/anthropic/v1/skills`, { headers: { "x-api-key": tenantKey, "anthropic-beta": "skills-2025-10-02" } });
    assert.equal(beta.status, 400);
    assert.match(((await beta.json()) as { error: { message: string } }).error.message, /skills-2025-10-02/);
  });

  it("runs a session with an uploaded skill: pinned versions run their own content, latest the newest", async () => {
    const skill = await client.skills.create({ files: [await file(skillMd("house-rules", "House rules", "PINNED-V1-CONTENT"), "SKILL.md")] });
    const v1 = skill.latest_version_id;
    const v2Version = await client.skills.versions.create(skill.id, { files: [await file(skillMd("house-rules", "House rules", "LATEST-V2-CONTENT"), "SKILL.md")] });

    const pinned = await client.beta.agents.create({ name: "pinned", model: "mock/echo", skills: [{ type: "custom", skill_id: skill.id, version: v1 }] });
    assert.deepEqual(pinned.skills, [{ skill_id: skill.id, type: "custom", version: v1 }]);
    const latest = await client.beta.agents.create({ name: "latest", model: "mock/echo", skills: [{ type: "custom", skill_id: skill.id }] });
    assert.deepEqual(latest.skills, [{ skill_id: skill.id, type: "custom", version: "latest" }]);

    const pinnedSession = await client.beta.sessions.create({ agent: pinned.id, environment_id: envId });
    const v1Slug = `cma/house-rules/${v1}`;
    assert.deepEqual(await sessionSkills(pinnedSession.id), [v1Slug]);
    assert.deepEqual(pinnedSession.agent.skills, [{ skill_id: skill.id, type: "custom", version: v1 }]);
    const latestSession = await client.beta.sessions.create({ agent: latest.id, environment_id: envId });
    assert.deepEqual(await sessionSkills(latestSession.id), [`cma/house-rules/${v2Version.id}`]);

    // The pinned session's model reads the skill (read_skill) and gets version 1's content.
    const stream = await client.beta.sessions.events.stream(pinnedSession.id);
    await client.beta.sessions.events.send(pinnedSession.id, {
      events: [{ type: "user.message", content: [{ type: "text", text: `[CALL:read_skill {"name":"${v1Slug}"}] follow the house rules` }] }],
    });
    const events: StreamEvent[] = [];
    const timer = setTimeout(() => stream.controller.abort(), 20_000);
    try {
      for await (const ev of stream as AsyncIterable<StreamEvent>) {
        events.push(ev);
        if (ev.type === "session.status_idle") break;
      }
    } finally {
      clearTimeout(timer);
    }
    assert.ok(!events.some((e) => e.type === "session.error"), JSON.stringify(events));
    const texts = events
      .filter((e) => e.type === "agent.message")
      .flatMap((e) => (e.content as Array<{ type: string; text?: string }>).map((b) => b.text ?? ""))
      .join("\n");
    assert.match(texts, /PINNED-V1-CONTENT/, texts);
    assert.doesNotMatch(texts, /LATEST-V2-CONTENT/);

    // An override pins too.
    const overridden = await client.beta.sessions.create({
      agent: { type: "agent_with_overrides", id: latest.id, skills: [{ type: "custom", skill_id: skill.id, version: v1 }] },
      environment_id: envId,
    });
    assert.deepEqual(await sessionSkills(overridden.id), [v1Slug]);

    // Missing skills and versions are refused, at agent writes and at session creation.
    await assert.rejects(
      client.beta.agents.create({ name: "x", model: "mock/echo", skills: [{ type: "custom", skill_id: "skill_01aaaaaaaaaaaaaaaaaaaaaa" }] }),
      isStatus(Anthropic.NotFoundError, /Skill/),
    );
    await assert.rejects(
      client.beta.agents.create({ name: "x", model: "mock/echo", skills: [{ type: "custom", skill_id: skill.id, version: "skver_01bbbbbbbbbbbbbbbbbbbbbb" }] }),
      isStatus(Anthropic.NotFoundError, /Skill version/),
    );
    await assert.rejects(
      client.beta.agents.create({ name: "x", model: "mock/echo", skills: [{ type: "anthropic", skill_id: "xlsx" }] }),
      isStatus(Anthropic.BadRequestError, /Not supported.*prebuilt/),
    );
    assert.deepEqual(await client.skills.versions.delete(v1, { skill_id: skill.id }), { id: v1, type: "skill_version_deleted" });
    assert.equal((await v2("GET", `/v2/skills/${v1Slug}`)).status, 404, "the version's camelRun skill is deleted");
    await assert.rejects(client.beta.sessions.create({ agent: pinned.id, environment_id: envId }), isStatus(Anthropic.NotFoundError, /Skill version/));
    await assert.rejects(client.skills.versions.delete(v2Version.id, { skill_id: skill.id }), isStatus(Anthropic.BadRequestError, /at least one version/));

    // Deleting the latest version moves latest_version_id to the newest remaining one.
    const v3 = await client.skills.versions.create(skill.id, { files: [await file(skillMd("house-rules", "House rules", "V3"), "SKILL.md")] });
    assert.equal((await client.skills.retrieve(skill.id)).latest_version_id, v3.id);
    await client.skills.versions.delete(v3.id, { skill_id: skill.id });
    assert.equal((await client.skills.retrieve(skill.id)).latest_version_id, v2Version.id);

    // Deleting the skill deletes every version with it.
    assert.deepEqual(await client.skills.delete(skill.id), { id: skill.id, type: "skill_deleted" });
    await assert.rejects(client.skills.retrieve(skill.id), isStatus(Anthropic.NotFoundError));
    assert.equal((await v2("GET", `/v2/skills/cma/house-rules/${v2Version.id}`)).status, 404);
    await assert.rejects(client.beta.sessions.create({ agent: latest.id, environment_id: envId }), isStatus(Anthropic.NotFoundError, /Skill/));
  });

  it("deleting every version of a skill at once leaves exactly one, readable through latest (#1447)", async () => {
    for (let round = 0; round < 2; round++) {
      const name = `race-${round}`;
      const skill = await client.skills.create({ files: [await file(skillMd(name, "Race", "V0"), "SKILL.md")] });
      const ids = [skill.latest_version_id];
      for (let i = 1; i < 8; i++) {
        ids.push((await client.skills.versions.create(skill.id, { files: [await file(skillMd(name, "Race", `V${i}`), "SKILL.md")] })).id);
      }
      const results = await Promise.allSettled(ids.map((id) => client.skills.versions.delete(id, { skill_id: skill.id })));
      const summary = JSON.stringify(results.map((r) => (r.status === "rejected" ? String(r.reason) : r.value.id)));
      const refused = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      // Every delete but one succeeds; the one left is refused as the skill's last version.
      assert.equal(refused.length, 1, summary);
      assert.ok(refused[0]!.reason instanceof Anthropic.BadRequestError && /at least one version/.test(refused[0]!.reason.message), summary);
      const survivor = ids[results.indexOf(refused[0]!)]!;
      assert.equal((await client.skills.retrieve(skill.id)).latest_version_id, survivor);
      assert.equal((await client.skills.versions.retrieve("latest", { skill_id: skill.id })).id, survivor);
      assert.deepEqual((await client.skills.versions.list(skill.id)).data.map((v) => v.id), [survivor]);
      assert.equal((await v2("GET", `/v2/skills/cma/${name}/${survivor}`)).status, 200);
      for (const id of ids.filter((v) => v !== survivor)) {
        assert.equal((await v2("GET", `/v2/skills/cma/${name}/${id}`)).status, 404, "a deleted version's files are removed");
      }
    }
  });

  it("keeps agents that reference a camelRun skill slug working, unpinned only", async () => {
    assert.equal((await v2("PUT", "/v2/skills/team/style", { description: "Team style", markdown: "# Team style" })).status, 200);
    const agent = await client.beta.agents.create({ name: "raw", model: "mock/echo", skills: [{ type: "custom", skill_id: "team/style" }] });
    const session = await client.beta.sessions.create({ agent: agent.id, environment_id: envId });
    assert.deepEqual(await sessionSkills(session.id), ["team/style"]);
    await assert.rejects(
      client.beta.agents.create({ name: "x", model: "mock/echo", skills: [{ type: "custom", skill_id: "team/style", version: "3" }] }),
      isStatus(Anthropic.BadRequestError, /has no versions/),
    );
  });
});
