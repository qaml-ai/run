/**
 * The Skills API (`/v1/skills`, `/v1/skills/{id}/versions`) over camelRun tenant skills (`/v2/skills`).
 *
 * Shapes are the non-beta ones (`anthropic-version: 2026-10-21`, `client.skills` and, from SDK 1.14.0, also
 * `client.beta.skills`): `Skill`, `SkillVersion`, `DeletedSkill`, `DeletedSkillVersion`. A request that asks for the
 * `skills-2025-10-02` beta shapes is refused.
 *
 * Mapping:
 *   skill    → facade document `cma.skill` (the `Skill` object and its immutable `name`)
 *   version  → facade document `cma.skill_version` (parent: the skill id) + its own camelRun tenant skill, slug
 *              `cma/<name>/<version id>`. camelRun skills keep only their newest content, so each version is a
 *              separate slug that is written once and never overwritten: a pinned version runs exactly that content.
 *   agent    → `skills: [{ type: "custom", skill_id, version }]` resolves, when a session is created, to the slug of
 *              that version (`latest`: the skill's newest version at that moment), in the session agent's `skills`.
 *              A `skill_id` that is not a facade skill is a camelRun skill slug (or glob) as before, unpinned only.
 *
 * Uploads are checked as Anthropic documents them (SKILL.md at the root of one top-level directory, frontmatter
 * `name` and `description`), then as camelRun stores skills (UTF-8 text files, at most 512 KiB and 50 files besides
 * SKILL.md, path segments of letters, digits, `.`, `_` and `-`). Every refusal names its rule.
 */
import type { Context, Hono } from "hono";
import { parseSkillFrontmatter, SKILL_MAX_BYTES, SKILL_MAX_FILES, utf8ByteLength, validateSkillFilePath } from "../../skills.ts";
import type { Env } from "../../types.ts";
import { isMissingRpcMethod } from "../../tenant-rpc.ts";
import { zipStored } from "../../lib/zip.ts";
import { CompatError, invalid, notFound, notSupported } from "./errors.ts";
import type { Json } from "./mapping.ts";

export const NS_SKILL = "cma.skill";
export const NS_SKILL_VERSION = "cma.skill_version";
/** Anthropic's upload limit (all files, uncompressed). camelRun's own store limit (`SKILL_MAX_BYTES`) is lower. */
export const ANTHROPIC_SKILL_MAX_BYTES = 30 * 1024 * 1024;
/** Multipart framing on top of the files: boundaries, headers, `display_name`. */
const MULTIPART_OVERHEAD_BYTES = 1024 * 1024;
const NAME_RE = /^[a-z0-9-]{1,64}$/;
const RESERVED_WORDS = ["anthropic", "claude"];
const XML_TAG_RE = /<[^>]*>/;
const ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";
/** Facade skill ids: lowercase, so a version id is a valid camelRun slug segment. */
export const SKILL_ID_RE = /^skill_01[a-z0-9]{22}$/;
const VERSION_ID_RE = /^skver_01[a-z0-9]{22}$/;

type Tenant = {
  compatGet(namespace: string, id: string): Promise<Record<string, unknown> | null>;
  compatPut(namespace: string, id: string, doc: Record<string, unknown>, parent?: string | null): Promise<unknown>;
  compatList(
    namespace: string,
    opts?: { parent?: string | null; limit?: number; after?: string; order?: "asc" | "desc" },
  ): Promise<{ docs: Array<Record<string, unknown>>; next: string | null }>;
  compatDelete(namespace: string, id: string): Promise<boolean>;
  compatDeleteSkillVersion(params: {
    skillNamespace: string;
    versionNamespace: string;
    skillId: string;
    versionId: string;
    now: string;
  }): Promise<
    | { status: "deleted"; version: Record<string, unknown>; skill: Record<string, unknown> }
    | { status: "not_found" }
    | { status: "last_version" }
  >;
};

/** What the skill routes need from a facade request. */
export interface SkillDeps {
  tenant: Tenant;
  /** Calls the worker's own `/v2` routes as the caller. */
  v2: <T = Json>(method: string, path: string, body?: unknown) => Promise<T>;
}

interface SkillDoc extends Json {
  skill: Json;
  /** The skill's immutable `name` (SKILL.md frontmatter): every version must have it. */
  name: string;
}

interface VersionDoc extends Json {
  version: Json;
  /** The camelRun tenant skill that holds this version's files. */
  slug: string;
}

function lowerId(prefix: "skill" | "skver"): string {
  const bytes = new Uint8Array(22);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const b of bytes) out += ID_ALPHABET[b % ID_ALPHABET.length];
  return `${prefix}_01${out}`;
}

/** The camelRun tenant skill slug of one version. */
export function versionSlug(name: string, versionId: string): string {
  return `cma/${name}/${versionId}`;
}

// ---- Upload parsing ----

export interface ParsedUpload {
  name: string;
  description: string;
  markdown: string;
  files: Record<string, string>;
  displayName: string | null;
}

/** Whether the request asks for the `skills-2025-10-02` beta shapes, which camelRun does not serve. */
function rejectBetaShapes(c: Context<{ Bindings: Env }>): void {
  const beta = c.req.header("anthropic-beta") ?? "";
  if (beta.split(",").some((b) => b.trim() === "skills-2025-10-02")) {
    throw notSupported(
      "the skills-2025-10-02 beta shapes (display_title, latest_version); drop the anthropic-beta header (client.skills, or client.beta.skills from SDK 1.14.0) for the current shapes",
    );
  }
}

async function readForm(c: Context<{ Bindings: Env }>): Promise<FormData> {
  const req = c.req.raw;
  const max = ANTHROPIC_SKILL_MAX_BYTES + MULTIPART_OVERHEAD_BYTES;
  const tooLarge = () => new CompatError(413, "request_too_large", `Skill upload exceeds ${ANTHROPIC_SKILL_MAX_BYTES} bytes`);
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) throw tooLarge();
  const type = req.headers.get("content-type") ?? "";
  if (!/^multipart\/form-data/i.test(type)) throw invalid("Send the skill as multipart/form-data with one 'files[]' part per file");
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (req.body) {
    const reader = req.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => {});
        throw tooLarge();
      }
      chunks.push(value);
    }
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const ch of chunks) {
    buf.set(ch, off);
    off += ch.byteLength;
  }
  try {
    return await new Response(buf, { headers: { "content-type": type } }).formData();
  } catch {
    throw invalid("Send the skill as multipart/form-data with one 'files[]' part per file");
  }
}

/** A file part's name as a relative path: `dir/SKILL.md`, `SKILL.md`, `dir/scripts/run.py`. */
function cleanPath(raw: string): string {
  const p = raw.replace(/^\.\/+/, "");
  if (!p || p.startsWith("/") || p.includes("\\") || p.split("/").some((s) => s === "" || s === "." || s === "..")) {
    throw invalid(`files: '${raw.slice(0, 200)}' is not a relative file path`);
  }
  return p;
}

function checkName(name: string, where: string): void {
  if (!NAME_RE.test(name)) {
    throw invalid(`${where}: '${name.slice(0, 80)}' must be at most 64 characters of lowercase letters, numbers and hyphens`);
  }
  const reserved = RESERVED_WORDS.find((w) => name.includes(w));
  if (reserved) throw invalid(`${where}: '${name}' contains the reserved word '${reserved}'`);
}

/**
 * Parses and validates an upload: Anthropic's rules first (layout, SKILL.md frontmatter, `display_name`, 30 MB), then
 * what a camelRun skill can hold.
 */
export async function parseSkillUpload(c: Context<{ Bindings: Env }>, opts: { allowDisplayName: boolean }): Promise<ParsedUpload> {
  const form = await readForm(c);
  const parts: Array<{ path: string; file: File }> = [];
  let displayName: string | null = null;
  for (const [key, value] of form.entries()) {
    if (key === "files[]" || key === "files") {
      if (typeof value === "string") throw invalid("files: each part must be a file, not a text field");
      parts.push({ path: cleanPath(value.name), file: value });
    } else if (key === "display_name" && opts.allowDisplayName) {
      if (typeof value !== "string") throw invalid("display_name: expected a string");
      displayName = value;
    } else {
      throw invalid(`Failed to parse request body: unknown field "${key}"`);
    }
  }
  if (parts.length === 0) throw invalid("files: upload at least one file, including SKILL.md");
  const uploadBytes = parts.reduce((n, p) => n + p.file.size, 0);
  if (uploadBytes > ANTHROPIC_SKILL_MAX_BYTES) {
    throw new CompatError(413, "request_too_large", `Skill upload is ${uploadBytes} bytes; the limit is ${ANTHROPIC_SKILL_MAX_BYTES} bytes (uncompressed)`);
  }

  // Layout: SKILL.md at the upload root, or every file inside one top-level directory with SKILL.md at its root.
  const seen = new Set<string>();
  for (const p of parts) {
    if (seen.has(p.path)) throw invalid(`files: '${p.path}' is uploaded twice`);
    seen.add(p.path);
  }
  let root = "";
  if (!seen.has("SKILL.md")) {
    const tops = new Set(parts.map((p) => (p.path.includes("/") ? p.path.split("/")[0]! : "")));
    if (tops.size !== 1 || tops.has("")) {
      throw invalid("files: all files must be in the same top-level directory, with a SKILL.md at the root of that directory (or SKILL.md at the root of the upload)");
    }
    root = [...tops][0]!;
    if (!seen.has(`${root}/SKILL.md`)) throw invalid(`files: '${root}/SKILL.md' is missing; a skill needs a SKILL.md at the root of its directory`);
  }
  const rel = (path: string) => (root ? path.slice(root.length + 1) : path);

  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let markdown = "";
  const files: Record<string, string> = {};
  let storedBytes = 0;
  for (const p of parts) {
    const path = rel(p.path);
    let text: string;
    try {
      text = decoder.decode(await p.file.arrayBuffer());
    } catch {
      throw invalid(`files: '${p.path}' is not UTF-8 text; camelRun skills hold text files only`);
    }
    if (path === "SKILL.md") {
      markdown = text;
      storedBytes += utf8ByteLength(text);
      continue;
    }
    try {
      validateSkillFilePath(path);
    } catch {
      throw invalid(`files: '${p.path}': camelRun skill file paths are up to 256 characters of '/'-separated segments of letters, digits, '.', '_' and '-'`);
    }
    files[path] = text;
    storedBytes += utf8ByteLength(path) + utf8ByteLength(text);
  }

  if (!/^﻿?---[ \t]*\r?\n/.test(markdown)) {
    throw invalid("SKILL.md must start with YAML frontmatter (---) declaring name and description");
  }
  const fm = parseSkillFrontmatter(markdown);
  const name = fm.name?.trim() || root;
  if (!name) throw invalid("SKILL.md frontmatter: name is required when SKILL.md is at the root of the upload");
  checkName(name, fm.name ? "SKILL.md frontmatter name" : "skill directory name");
  const description = fm.description?.trim() ?? "";
  if (!description) throw invalid("SKILL.md frontmatter: description is required and must not be empty");
  if (description.length > 1024) throw invalid("SKILL.md frontmatter: description must be at most 1024 characters");
  if (XML_TAG_RE.test(description)) throw invalid("SKILL.md frontmatter: description must not contain XML tags");

  if (displayName !== null) {
    if (!displayName.trim() || displayName.length > 255 || /[\r\n]/.test(displayName)) {
      throw invalid("display_name must be a single line of 1-255 characters");
    }
  }

  // What camelRun's skill store holds (`skills.ts`): checked here so the refusal names it.
  const refs = Object.keys(files).length;
  if (refs > SKILL_MAX_FILES) {
    throw invalid(`A camelRun skill holds at most ${SKILL_MAX_FILES} files besides SKILL.md (this upload has ${refs})`);
  }
  if (storedBytes > SKILL_MAX_BYTES) {
    throw new CompatError(
      413,
      "request_too_large",
      `A camelRun skill holds at most ${SKILL_MAX_BYTES} bytes of files (this upload has ${storedBytes}); Anthropic's 30 MB limit is not available here`,
    );
  }
  return { name, description, markdown, files, displayName };
}

// ---- Objects ----

async function loadSkill(deps: SkillDeps, id: string): Promise<SkillDoc> {
  const doc = SKILL_ID_RE.test(id) ? ((await deps.tenant.compatGet(NS_SKILL, id)) as SkillDoc | null) : null;
  if (!doc) throw notFound("Skill", id);
  return doc;
}

async function loadVersion(deps: SkillDeps, skill: SkillDoc, version: string): Promise<VersionDoc> {
  const id = version === "latest" ? String(skill.skill.latest_version_id) : version;
  const doc = VERSION_ID_RE.test(id) ? ((await deps.tenant.compatGet(NS_SKILL_VERSION, id)) as VersionDoc | null) : null;
  if (!doc || doc.version.skill_id !== skill.skill.id) throw notFound("Skill version", version);
  return doc;
}

/** Writes the version's files as its own camelRun skill, then its facade document. */
async function putVersion(deps: SkillDeps, skillId: string, upload: ParsedUpload, now: string): Promise<VersionDoc> {
  const id = lowerId("skver");
  const slug = versionSlug(upload.name, id);
  await deps.v2("PUT", `/v2/skills/${slug}`, {
    name: upload.name,
    description: upload.description,
    markdown: upload.markdown,
    files: upload.files,
  });
  const doc: VersionDoc = {
    version: { id, created_at: now, description: upload.description, name: upload.name, skill_id: skillId, type: "skill_version" },
    slug,
  };
  try {
    await deps.tenant.compatPut(NS_SKILL_VERSION, id, doc, skillId);
  } catch (err) {
    await deps.v2("DELETE", `/v2/skills/${slug}`).catch(() => {});
    throw err;
  }
  return doc;
}

async function newestVersion(deps: SkillDeps, skillId: string, limit = 1): Promise<VersionDoc[]> {
  const page = await deps.tenant.compatList(NS_SKILL_VERSION, { parent: skillId, limit, order: "desc" });
  return page.docs as VersionDoc[];
}

async function deleteVersionDoc(deps: SkillDeps, doc: VersionDoc): Promise<void> {
  await deps.v2("DELETE", `/v2/skills/${doc.slug}`);
  await deps.tenant.compatDelete(NS_SKILL_VERSION, String(doc.version.id));
}

// ---- Agent skill references ----

/**
 * Checks an agent's `skills` against this tenant's skills and returns the camelRun skill selectors a session runs
 * with: a facade skill's version slug (`latest`: its newest version now), or a camelRun slug/glob as given. Refuses a
 * missing skill or version, and a pinned version of a camelRun slug (camelRun skills keep one version).
 */
export async function resolveSkillRefs(
  deps: { tenant: Pick<Tenant, "compatGet">; camelSkillExists: (slug: string) => Promise<boolean> },
  skills: unknown,
): Promise<string[]> {
  const refs = (Array.isArray(skills) ? skills : []) as Json[];
  return Promise.all(refs.map(async (ref, i) => {
    const id = String(ref.skill_id);
    const version = typeof ref.version === "string" ? ref.version : "latest";
    const doc = SKILL_ID_RE.test(id) ? ((await deps.tenant.compatGet(NS_SKILL, id)) as SkillDoc | null) : null;
    if (doc) {
      const versionId = version === "latest" ? String(doc.skill.latest_version_id) : version;
      const v = VERSION_ID_RE.test(versionId) ? ((await deps.tenant.compatGet(NS_SKILL_VERSION, versionId)) as VersionDoc | null) : null;
      if (!v || v.version.skill_id !== id) throw notFound("Skill version", `${id}@${version}`);
      return v.slug;
    }
    // Not a facade skill: an Anthropic-style id must name an existing camelRun skill of that slug, else it is missing.
    if (id.startsWith("skill_") && !(await deps.camelSkillExists(id))) {
      throw notFound("Skill", id);
    }
    if (version !== "latest") {
      throw notSupported(
        `skills[${i}]: version '${version.slice(0, 64)}' of camelRun skill '${id.slice(0, 128)}' (a /v2/skills slug has no versions; upload it with POST /v1/skills to pin versions)`,
      );
    }
    return id;
  }));
}

// ---- Routes ----

type C = Context<{ Bindings: Env }>;
type Route<X> = (scope: string | readonly string[], handler: (c: C, x: X) => Promise<Response>) => (c: C) => Promise<Response>;

function limitOf(c: C): number {
  const raw = c.req.query("limit");
  if (raw === undefined) return 20;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 1000) throw invalid("limit must be 1..1000");
  return n;
}

function pageOf(c: C): string | undefined {
  const page = c.req.query("page");
  if (!page) return undefined;
  if (page.length > 300) throw invalid("Invalid page cursor");
  return page;
}

/**
 * Mounts `/v1/skills*`. Writes take a full-access key, as `/v2/skills` does (they write camelRun tenant skills);
 * reads take `read`.
 */
export function mountSkillRoutes<X>(
  app: Hono<{ Bindings: Env }>,
  opts: { route: Route<X>; read: string; write: string; deps: (x: X) => SkillDeps },
): void {
  const { route, read, write } = opts;
  const deps = (c: C, x: X) => {
    rejectBetaShapes(c);
    return opts.deps(x);
  };
  const id = (c: C) => c.req.param("id") ?? "";

  app.post("/v1/skills", route(write, async (c, x) => {
    const d = deps(c, x);
    const upload = await parseSkillUpload(c, { allowDisplayName: true });
    const now = new Date().toISOString();
    const skillId = lowerId("skill");
    const version = await putVersion(d, skillId, upload, now);
    const skill = {
      id: skillId,
      created_at: now,
      display_name: upload.displayName ?? upload.name,
      latest_version_id: version.version.id,
      source: { type: "custom" },
      type: "skill",
      updated_at: now,
    };
    await d.tenant.compatPut(NS_SKILL, skillId, { skill, name: upload.name } satisfies SkillDoc);
    return c.json(skill);
  }));
  app.get("/v1/skills", route(read, async (c, x) => {
    const d = deps(c, x);
    const source = c.req.query("source");
    if (source === "anthropic") throw notSupported("Anthropic prebuilt skills (source=anthropic); camelRun lists custom skills only");
    if (source !== undefined && source !== "" && source !== "custom") throw invalid(`source: unknown value '${source.slice(0, 64)}' (expected 'custom' or 'anthropic')`);
    const page = await d.tenant.compatList(NS_SKILL, { limit: limitOf(c), after: pageOf(c), order: "desc" });
    return c.json({ data: page.docs.map((s) => s.skill), next_page: page.next });
  }));
  app.get("/v1/skills/:id", route(read, async (c, x) => c.json((await loadSkill(deps(c, x), id(c))).skill)));
  app.delete("/v1/skills/:id", route(write, async (c, x) => {
    const d = deps(c, x);
    const skill = await loadSkill(d, id(c));
    const skillId = String(skill.skill.id);
    // As at Anthropic (non-beta): deleting a skill deletes all of its versions.
    for (;;) {
      const batch = await newestVersion(d, skillId, 100);
      for (const v of batch) await deleteVersionDoc(d, v);
      if (batch.length < 100) break;
    }
    await d.tenant.compatDelete(NS_SKILL, skillId);
    return c.json({ id: skillId, type: "skill_deleted" });
  }));

  app.post("/v1/skills/:id/versions", route(write, async (c, x) => {
    const d = deps(c, x);
    const skill = await loadSkill(d, id(c));
    const upload = await parseSkillUpload(c, { allowDisplayName: false });
    if (upload.name !== skill.name) {
      throw invalid(`The skill's name is '${skill.name}'; a new version's SKILL.md must declare the same name (got '${upload.name}')`);
    }
    const now = new Date().toISOString();
    const version = await putVersion(d, String(skill.skill.id), upload, now);
    skill.skill = { ...skill.skill, latest_version_id: version.version.id, updated_at: now };
    await d.tenant.compatPut(NS_SKILL, String(skill.skill.id), skill);
    return c.json(version.version);
  }));
  app.get("/v1/skills/:id/versions", route(read, async (c, x) => {
    const d = deps(c, x);
    const skill = await loadSkill(d, id(c));
    // Newest first, as the non-beta API lists them.
    const page = await d.tenant.compatList(NS_SKILL_VERSION, { parent: String(skill.skill.id), limit: limitOf(c), after: pageOf(c), order: "desc" });
    return c.json({ data: page.docs.map((v) => v.version), next_page: page.next });
  }));
  app.get("/v1/skills/:id/versions/:version", route(read, async (c, x) => {
    const d = deps(c, x);
    const skill = await loadSkill(d, id(c));
    // `latest` resolves to the newest version, as at Anthropic.
    return c.json((await loadVersion(d, skill, c.req.param("version") ?? "")).version);
  }));
  app.delete("/v1/skills/:id/versions/:version", route(write, async (c, x) => {
    const d = deps(c, x);
    const skill = await loadSkill(d, id(c));
    const raw = c.req.param("version") ?? "";
    if (raw === "latest") throw notFound("Skill version", raw);
    const version = await loadVersion(d, skill, raw);
    // The minimum count, the delete and moving `latest` are one TenantDO transaction: two concurrent deletes of a
    // skill's two versions are one success and one refusal, never a skill with no version (#1447).
    let result: Awaited<ReturnType<Tenant["compatDeleteSkillVersion"]>>;
    try {
      result = await d.tenant.compatDeleteSkillVersion({
        skillNamespace: NS_SKILL,
        versionNamespace: NS_SKILL_VERSION,
        skillId: String(skill.skill.id),
        versionId: String(version.version.id),
        now: new Date().toISOString(),
      });
    } catch (err) {
      if (isMissingRpcMethod(err, "compatDeleteSkillVersion")) {
        // The account's object still runs code from before this method (deferred updates, up to a day). The old
        // two-step delete is the race this method closes, so it is not used: nothing was changed.
        throw new CompatError(503, "overloaded_error", "Deleting a skill version isn't available on this account for a short while (an update is rolling out); nothing was changed. Retry shortly");
      }
      throw err;
    }
    if (result.status === "not_found") throw notFound("Skill version", raw);
    if (result.status === "last_version") {
      throw invalid("A skill must keep at least one version: upload a replacement version first, or delete the skill");
    }
    // The version is gone from the facade; its files are removed now. A failure is reported, not ignored: the version
    // stays deleted and its camelRun skill can be removed with DELETE /v2/skills/<slug>.
    const slug = String((result.version as VersionDoc).slug);
    try {
      await d.v2("DELETE", `/v2/skills/${slug}`);
    } catch (err) {
      if (!(err instanceof CompatError && err.status === 404)) {
        throw new CompatError(
          500,
          "api_error",
          `Skill version '${String(version.version.id)}' was deleted, but its files (camelRun skill '${slug}') could not be removed: ${err instanceof Error ? err.message : String(err)}. Remove them with DELETE /v2/skills/${slug}`,
        );
      }
    }
    return c.json({ id: version.version.id, type: "skill_version_deleted" });
  }));
  // Download: the version's files as a zip, under one top-level directory named for the skill (`<name>/SKILL.md`, as
  // an upload lays them out). Stored, not compressed: a camelRun skill is at most 512 KiB of text.
  app.get("/v1/skills/:id/versions/:version/content", route(read, async (c, x) => {
    const d = deps(c, x);
    const skill = await loadSkill(d, id(c));
    const version = await loadVersion(d, skill, c.req.param("version") ?? "");
    const record = await d.v2<{ markdown: string; files?: Record<string, string> }>("GET", `/v2/skills/${version.slug}`);
    const files = [
      { path: `${skill.name}/SKILL.md`, content: record.markdown },
      ...Object.entries(record.files ?? {})
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([path, content]) => ({ path: `${skill.name}/${path}`, content })),
    ];
    return new Response(zipStored(files), {
      headers: {
        "content-type": "application/zip",
        "content-disposition": `attachment; filename="${skill.name}-${String(version.version.id)}.zip"`,
      },
    });
  }));
  app.all("/v1/skills/*", route(read, async () => {
    throw notSupported("this Skills API route");
  }));
}
