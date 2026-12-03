import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpApiBuilder, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { CamelFsClient, type CamelFsWriteRequest } from "../../camelfs.ts";
import { WorkerEnv } from "../../effect/config.ts";
import {
  computeRepoDiff, DIFF_DEFAULT_CONTEXT_LINES, DIFF_DEFAULT_MAX_BYTES, validateRefName,
} from "../../lib/repo-diff.ts";
import { getTenantStub } from "../../tenant-do.ts";
import { ApiError, extractApiError, type AuthContext, type Env } from "../../types.ts";
import type { CamelRunApi } from "../contract.ts";
import { CamelRunAuthMiddleware, CurrentAuth, TenantScope } from "../middleware.ts";
import { apiErrors, json, legacy, optionalQuery, query, readJson } from "../support.ts";

const { Struct, optionalKey } = Schema;
const params = { repoId: Schema.String };
const read = { scope: "repo:read" } as const;
const write = { scope: "repo:write" } as const;
const repoErrors = apiErrors(404, 500, 503);
const fileErrors = apiErrors(400, 404, 500, 503);
const writeErrors = apiErrors(400, 404, 409, 500, 503);
const repo = Struct({
  repoId: Schema.String, name: Schema.String, lineage: Schema.String,
  defaultRef: Schema.String, commit: Schema.String, createdAt: Schema.Number,
});
const lease = { holder: Schema.String, epoch: Schema.Number, expiresAt: Schema.Number };
const ref = Struct({
  name: Schema.String, commit: Schema.String, tree: Schema.String, updatedAt: Schema.Number,
  lease: optionalKey(Schema.NullOr(Struct(lease))),
});
const file = {
  path: Schema.String, size: Schema.Number, mode: Schema.Number, binary: Schema.Boolean,
  content: Schema.NullOr(Schema.String), base64: Schema.NullOr(Schema.String),
};
const readAllFile = Struct({ ...file, hash: Schema.String });
const commit = { commit: Schema.String, tree: Schema.String };
const cas = { expectedCommit: optionalKey(Schema.String), holder: optionalKey(Schema.String) };
const writeBody = Struct({
  ref: optionalKey(Schema.String), ...cas, author: optionalKey(Schema.String), message: optionalKey(Schema.String),
  puts: optionalKey(Schema.Array(Struct({
    path: Schema.String, content: optionalKey(Schema.String), base64: optionalKey(Schema.String), mode: optionalKey(Schema.Number),
  }))),
  deletes: optionalKey(Schema.Array(Schema.String)),
  moves: optionalKey(Schema.Array(Struct({ from: Schema.String, to: Schema.String }))),
});
const grepBody = Struct({
  at: optionalKey(Schema.String), pattern: Schema.String, pathPrefix: optionalKey(Schema.String), maxMatches: optionalKey(Schema.Number),
});
const forkBody = Struct({ name: optionalKey(Schema.String), sourceRef: optionalKey(Schema.String), atCommit: optionalKey(Schema.String) });
const refBody = Struct({ ref: Schema.String, ...cas, commit: optionalKey(Schema.String), delete: optionalKey(Schema.Boolean) });
const leaseBody = Struct({
  ref: optionalKey(Schema.String), holder: Schema.String, ttlMs: optionalKey(Schema.Union([Schema.Number, Schema.String])),
  release: optionalKey(Schema.Boolean),
});
const restoreBody = Struct({ ref: optionalKey(Schema.String), ...cas, targetCommit: Schema.String, message: optionalKey(Schema.String) });
const diff = Struct({
  from: Schema.String, to: Schema.String, fromTree: optionalKey(Schema.String), toTree: optionalKey(Schema.String),
  identical: Schema.Boolean, truncated: Schema.Boolean,
  summary: Struct({ added: Schema.Number, modified: Schema.Number, deleted: Schema.Number, totalFiles: Schema.Number }),
  files: Schema.Array(Struct({
    path: Schema.String, status: Schema.Literals(["added", "modified", "deleted"]),
    oldHash: optionalKey(Schema.String), newHash: optionalKey(Schema.String), oldSize: optionalKey(Schema.Number), newSize: optionalKey(Schema.Number),
    additions: optionalKey(Schema.Number), deletions: optionalKey(Schema.Number), binary: optionalKey(Schema.Boolean),
    patch: optionalKey(Schema.String), truncated: optionalKey(Schema.Boolean),
  })),
});

export const ReposGroup = HttpApiGroup.make("repos").add(
  HttpApiEndpoint.post("createRepo", "/v2/repos", {
    payload: Struct({ name: optionalKey(Schema.String) }), success: repo.pipe(HttpApiSchema.status(201)), error: repoErrors,
  }).annotate(TenantScope, write),
  HttpApiEndpoint.get("listRepos", "/v2/repos", {
    success: Struct({ repos: Schema.Array(repo) }), error: apiErrors(404, 500),
  }).annotate(TenantScope, read),
  HttpApiEndpoint.get("getRepo", "/v2/repos/:repoId", {
    params, success: repo.mapFields((fields) => ({ ...fields, refs: Schema.Array(ref) })), error: apiErrors(404, 500),
  }).annotate(TenantScope, read),
  HttpApiEndpoint.delete("deleteRepo", "/v2/repos/:repoId", {
    params, success: Struct({ deleted: Schema.Literal(true) }), error: repoErrors,
  }).annotate(TenantScope, write),
  HttpApiEndpoint.get("readFile", "/v2/repos/:repoId/files", {
    params, query: optionalQuery("path", "at", "offset", "limit"), success: Struct({ commit: Schema.String, ...file }), error: fileErrors,
  }).annotate(TenantScope, read),
  HttpApiEndpoint.get("readAll", "/v2/repos/:repoId/read-all", {
    params, query: optionalQuery("at", "path"), success: Struct({ commit: Schema.String, files: Schema.Array(readAllFile) }),
    error: apiErrors(400, 404, 413, 500, 503),
  }).annotate(TenantScope, read),
  HttpApiEndpoint.post("writeFiles", "/v2/repos/:repoId/write", {
    params, payload: writeBody, success: Struct({ ...commit, changed: Schema.Array(Schema.String), totalBytes: Schema.Number }), error: writeErrors,
  }).annotate(TenantScope, write),
  HttpApiEndpoint.get("listFiles", "/v2/repos/:repoId/ls", {
    params, query: optionalQuery("at", "path", "recursive", "glob"), success: Struct({
      commit: Schema.String,
      entries: Schema.Array(Struct({
        path: Schema.String, type: Schema.Literals(["file", "dir", "symlink"]), size: Schema.Number, mode: Schema.Number, hash: Schema.String,
      })),
    }), error: fileErrors,
  }).annotate(TenantScope, read),
  HttpApiEndpoint.post("grepFiles", "/v2/repos/:repoId/grep", {
    params, payload: grepBody, success: Struct({
      commit: Schema.String,
      matches: Schema.Array(Struct({ path: Schema.String, line: Schema.Number, column: Schema.Number, text: Schema.String })),
    }), error: fileErrors,
  }).annotate(TenantScope, read),
  HttpApiEndpoint.get("getHistory", "/v2/repos/:repoId/history", {
    params, query: optionalQuery("ref", "limit"), success: Struct({
      commits: Schema.Array(Struct({
        ...commit, parents: Schema.Array(Schema.String), author: Schema.String, message: Schema.String, createdAt: Schema.Number,
      })),
    }), error: fileErrors,
  }).annotate(TenantScope, read),
  HttpApiEndpoint.post("forkRepo", "/v2/repos/:repoId/fork", {
    params, payload: forkBody, success: repo.pipe(HttpApiSchema.status(201)), error: writeErrors,
  }).annotate(TenantScope, write),
  HttpApiEndpoint.post("updateRef", "/v2/repos/:repoId/refs", {
    params, payload: refBody, success: Struct({ ref: Schema.String, ...commit }), error: writeErrors,
  }).annotate(TenantScope, write),
  HttpApiEndpoint.post("leaseRef", "/v2/repos/:repoId/lease", {
    params, payload: leaseBody, success: Struct({ ref: Schema.String, ...commit, ...lease }), error: writeErrors,
  }).annotate(TenantScope, write),
  HttpApiEndpoint.get("diffRepo", "/v2/repos/:repoId/diff", {
    params, query: optionalQuery("from", "to", "path", "statOnly", "maxBytes", "contextLines"), success: diff, error: fileErrors,
  }).annotate(TenantScope, read),
  HttpApiEndpoint.post("restoreRepo", "/v2/repos/:repoId/restore", {
    params, payload: restoreBody, success: Struct(commit), error: writeErrors,
  }).annotate(TenantScope, write),
).middleware(CamelRunAuthMiddleware);

const repoRoute = Effect.fn("Repos.route")(function*<A>(run: (env: Env, auth: AuthContext) => Promise<A>) {
  const env = yield* WorkerEnv;
  const auth = yield* CurrentAuth;
  return yield* legacy(() => run(env, auth));
});

const READ_ALL_MAX_FILES = 1_000;
const READ_ALL_MAX_BYTES = 16 * 1024 * 1024;
const READ_ALL_CONCURRENCY = 16;

function rethrowConflictAs409(error: unknown): never {
  const apiError = extractApiError(error);
  if (apiError && (apiError.status === 409 || ["cas_conflict", "ref_conflict", "ref_leased", "conflict"].includes(apiError.code))) {
    throw new ApiError(409, apiError.code, apiError.message);
  }
  throw error;
}

const nonEmptyString = (value: unknown) => typeof value === "string" ? value.trim() || undefined : undefined;

export const reposHandlers = (api: typeof CamelRunApi) => HttpApiBuilder.group(api, "repos", (handlers) => handlers
  .handleRaw("createRepo", ({ request }) => repoRoute(async (env, auth) => {
    const body = await readJson(request).catch(() => ({})) as { name?: string };
    return json(await getTenantStub(env, auth.tenantId).createRepo({ name: body.name }), 201);
  }))
  .handle("listRepos", () => repoRoute(async (env, auth) => {
    return json({ repos: await getTenantStub(env, auth.tenantId).listRepos() });
  }))
  .handle("getRepo", ({ params: { repoId } }) => repoRoute(async (env, auth) => {
    const repo = await getTenantStub(env, auth.tenantId).getRepo(repoId);
    const cfs = new CamelFsClient(env, auth.tenantId);
    const { refs } = await cfs.listRefs(repo.lineage).catch(() => ({ refs: [] }));
    return json({ ...repo, refs });
  }))
  .handle("deleteRepo", ({ params: { repoId } }) => repoRoute(async (env, auth) => {
    return json(await getTenantStub(env, auth.tenantId).deleteRepo(repoId));
  }))
  .handle("readFile", ({ params: { repoId }, request }) => repoRoute(async (env, auth) => {
    const repo = await getTenantStub(env, auth.tenantId).getRepo(repoId);
    const cfs = new CamelFsClient(env, auth.tenantId);
    const path = query(request, "path") ?? "";
    if (!path) throw new ApiError(400, "invalid_request", "`path` query parameter is required");
    const at = query(request, "at") || repo.defaultRef;
    const offset = query(request, "offset");
    const limit = query(request, "limit");
    return json(await cfs.read(repo.lineage, {
      at, path, offset: offset ? Number(offset) : undefined, limit: limit ? Number(limit) : undefined,
    }));
  }))
  .handle("readAll", ({ params: { repoId }, request }) => repoRoute(async (env, auth) => {
    const repo = await getTenantStub(env, auth.tenantId).getRepo(repoId);
    const cfs = new CamelFsClient(env, auth.tenantId);
    const at = query(request, "at") || repo.defaultRef;
    const path = query(request, "path") || "";
    const listed = await cfs.ls(repo.lineage, { at, path, recursive: true });
    const entries = listed.entries.filter((entry) => entry.type === "file");
    if (entries.length > READ_ALL_MAX_FILES) {
      throw new ApiError(413, "repo_too_many_files", `Repository has ${entries.length} files (limit ${READ_ALL_MAX_FILES})`);
    }
    const totalBytes = entries.reduce((sum, entry) => sum + entry.size, 0);
    if (totalBytes > READ_ALL_MAX_BYTES) {
      throw new ApiError(413, "repo_too_large", `Repository total size ${totalBytes} exceeds ${READ_ALL_MAX_BYTES} bytes`);
    }
    const files: Array<typeof readAllFile.Type> = new Array(entries.length);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(READ_ALL_CONCURRENCY, entries.length) }, async () => {
      while (cursor < entries.length) {
        const index = cursor++;
        const entry = entries[index]!;
        const { size, mode, binary, content, base64 } = await cfs.read(repo.lineage, { at: listed.commit, path: entry.path });
        files[index] = { path: entry.path, size, mode, hash: entry.hash, binary, content, base64 };
      }
    });
    await Promise.all(workers);
    return json({ commit: listed.commit, files });
  }))
  .handleRaw("writeFiles", ({ params: { repoId }, request }) => repoRoute(async (env, auth) => {
    const tenant = getTenantStub(env, auth.tenantId);
    const repo = await tenant.getRepo(repoId);
    const cfs = new CamelFsClient(env, auth.tenantId);
    const body = await readJson(request) as Omit<CamelFsWriteRequest, "ref" | "durability"> & { ref?: string };
    const out = await cfs.write(repo.lineage, {
      ref: body.ref || repo.defaultRef,
      expectedCommit: body.expectedCommit, holder: body.holder,
      author: body.author || `tenant:${auth.tenantId}`, message: body.message || "api write",
      puts: body.puts, deletes: body.deletes, moves: body.moves,
    });
    await tenant.updateRepoCommit(repo.repoId, out.commit);
    return json(out);
  }))
  .handle("listFiles", ({ params: { repoId }, request }) => repoRoute(async (env, auth) => {
    const repo = await getTenantStub(env, auth.tenantId).getRepo(repoId);
    const cfs = new CamelFsClient(env, auth.tenantId);
    return json(await cfs.ls(repo.lineage, {
      at: query(request, "at") || repo.defaultRef,
      path: query(request, "path") || "",
      recursive: query(request, "recursive") !== "0",
      glob: query(request, "glob") || undefined,
    }));
  }))
  .handleRaw("grepFiles", ({ params: { repoId }, request }) => repoRoute(async (env, auth) => {
    const repo = await getTenantStub(env, auth.tenantId).getRepo(repoId);
    const cfs = new CamelFsClient(env, auth.tenantId);
    const body = await readJson(request) as typeof grepBody.Type;
    return json(await cfs.grep(repo.lineage, {
      at: body.at || repo.defaultRef, pattern: body.pattern, pathPrefix: body.pathPrefix, maxMatches: body.maxMatches,
    }));
  }))
  .handle("getHistory", ({ params: { repoId }, request }) => repoRoute(async (env, auth) => {
    const repo = await getTenantStub(env, auth.tenantId).getRepo(repoId);
    const cfs = new CamelFsClient(env, auth.tenantId);
    const limit = query(request, "limit");
    return json(await cfs.history(repo.lineage, { ref: query(request, "ref") || repo.defaultRef, limit: limit ? Number(limit) : 20 }));
  }))
  .handleRaw("forkRepo", ({ params: { repoId }, request }) => repoRoute(async (env, auth) => {
    const tenant = getTenantStub(env, auth.tenantId);
    const repo = await tenant.getRepo(repoId);
    const body = await readJson(request).catch(() => ({})) as typeof forkBody.Type;
    const cfs = new CamelFsClient(env, auth.tenantId);
    const forked = await cfs.forkLineage(repo.lineage, { sourceRef: body.sourceRef || repo.defaultRef, atCommit: body.atCommit });
    return json(await tenant.createRepo({
      name: body.name || `${repo.name}-fork`, existingLineage: forked.lineage, defaultRef: forked.ref, commit: forked.commit,
    }), 201);
  }))
  .handleRaw("updateRef", ({ params: { repoId }, request }) => repoRoute(async (env, auth) => {
    const tenant = getTenantStub(env, auth.tenantId);
    const repo = await tenant.getRepo(repoId);
    const body = await readJson(request).catch(() => ({})) as Partial<Record<keyof typeof refBody.Type, unknown>>;
    const ref = validateRefName(body.ref);
    const isDelete = Boolean(body.delete);
    const commit = nonEmptyString(body.commit);
    if (!isDelete && !commit) throw new ApiError(400, "invalid_request", "`commit` is required unless `delete` is true");
    const expectedCommit = nonEmptyString(body.expectedCommit);
    const holder = nonEmptyString(body.holder);
    const cfs = new CamelFsClient(env, auth.tenantId);
    try {
      const out = await cfs.updateRef(repo.lineage, {
        ref, ...(commit ? { commit } : {}), ...(expectedCommit ? { expectedCommit } : {}),
        ...(holder ? { holder } : {}), ...(isDelete ? { delete: true } : {}),
      });
      if (!isDelete && out.ref === repo.defaultRef && out.commit) await tenant.updateRepoCommit(repo.repoId, out.commit);
      return json(out);
    } catch (error) {
      rethrowConflictAs409(error);
    }
  }))
  .handleRaw("leaseRef", ({ params: { repoId }, request }) => repoRoute(async (env, auth) => {
    const repo = await getTenantStub(env, auth.tenantId).getRepo(repoId);
    const body = await readJson(request).catch(() => ({})) as Partial<Record<keyof typeof leaseBody.Type, unknown>>;
    const ref = body.ref !== undefined ? validateRefName(body.ref) : repo.defaultRef;
    const holder = nonEmptyString(body.holder);
    if (!holder) throw new ApiError(400, "invalid_request", "`holder` is required");
    let ttlMs: number | undefined;
    if (body.ttlMs !== undefined) {
      const parsedTtl = Number(body.ttlMs);
      if (!Number.isFinite(parsedTtl) || parsedTtl <= 0) throw new ApiError(400, "invalid_request", "`ttlMs` must be a positive number");
      ttlMs = Math.floor(parsedTtl);
    }
    const cfs = new CamelFsClient(env, auth.tenantId);
    try {
      const out = await cfs.leaseRef(repo.lineage, {
        ref, holder, ...(ttlMs !== undefined ? { ttlMs } : {}), ...(body.release ? { release: true } : {}),
      });
      return json(out);
    } catch (error) {
      rethrowConflictAs409(error);
    }
  }))
  .handle("diffRepo", ({ params: { repoId }, request }) => repoRoute(async (env, auth) => {
    const repo = await getTenantStub(env, auth.tenantId).getRepo(repoId);
    const from = query(request, "from")?.trim() ?? "";
    if (!from) throw new ApiError(400, "invalid_request", "`from` query parameter is required");
    const to = query(request, "to")?.trim() || repo.defaultRef;
    const path = query(request, "path") || undefined;
    const statRaw = (query(request, "statOnly") ?? "").trim().toLowerCase();
    const maxBytesRaw = query(request, "maxBytes");
    const maxBytes = maxBytesRaw ? Number(maxBytesRaw) : DIFF_DEFAULT_MAX_BYTES;
    if (!Number.isFinite(maxBytes) || maxBytes < 0) {
      throw new ApiError(400, "invalid_request", "`maxBytes` must be a non-negative integer");
    }
    const contextLinesRaw = query(request, "contextLines");
    const contextLines = contextLinesRaw ? Number(contextLinesRaw) : DIFF_DEFAULT_CONTEXT_LINES;
    if (!Number.isFinite(contextLines) || contextLines < 0 || contextLines > 20) {
      throw new ApiError(400, "invalid_request", "`contextLines` must be between 0 and 20");
    }
    const cfs = new CamelFsClient(env, auth.tenantId);
    return json(await computeRepoDiff(cfs, repo.lineage, {
      from, to, defaultRef: repo.defaultRef, path, statOnly: statRaw === "1" || statRaw === "true", maxBytes, contextLines,
    }));
  }))
  .handleRaw("restoreRepo", ({ params: { repoId }, request }) => repoRoute(async (env, auth) => {
    const tenant = getTenantStub(env, auth.tenantId);
    const repo = await tenant.getRepo(repoId);
    const body = await readJson(request) as typeof restoreBody.Type;
    const targetCommit = nonEmptyString(body.targetCommit);
    if (!targetCommit) throw new ApiError(400, "invalid_request", "`targetCommit` is required");
    const targetRef = body.ref?.trim() || repo.defaultRef;
    const expectedCommit = nonEmptyString(body.expectedCommit);
    const holder = nonEmptyString(body.holder);
    const cfs = new CamelFsClient(env, auth.tenantId);
    if (expectedCommit) {
      const refsRes = await cfs.listRefs(repo.lineage, targetRef);
      const current = refsRes.refs.find((r) => r.name === targetRef);
      if (!current || current.commit !== expectedCommit) {
        throw new ApiError(409, "conflict", `Expected commit '${expectedCommit}' on ref '${targetRef}', got '${current?.commit ?? "missing"}'`);
      }
    }
    const out = await cfs.restore(repo.lineage, {
      ref: targetRef, targetCommit, ...(expectedCommit ? { expectedCommit } : {}), ...(holder ? { holder } : {}),
      author: `tenant:${auth.tenantId}`, message: body.message || "restore",
    }).catch((error: unknown) => {
      const apiError = extractApiError(error);
      if (apiError && (apiError.status === 409 || apiError.code === "cas_conflict")) {
        throw new ApiError(409, apiError.code === "ref_leased" ? "ref_leased" : "conflict", apiError.message);
      }
      throw error;
    });
    await tenant.updateRepoCommit(repo.repoId, out.commit);
    return json(out);
  })));
