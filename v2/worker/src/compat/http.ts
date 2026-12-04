import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import { FindMyWay, HttpRouter, HttpServerRequest, type HttpServerResponse } from "effect/http";
import { getAgentStub } from "../agent-do.ts";
import { waitForAgentDeletion, type AgentDeletionStatus } from "../agent-deletion.ts";
import { randomId } from "../crypto.ts";
import { modelImageInput } from "../pi/models.ts";
import { getTenantStub } from "../tenant-do.ts";
import type { AuthContext, Env } from "../types.ts";
import type { Json } from "./schema.ts";
export { decodeJsonObject, requestWithBearer, strictBearer } from "./request.ts";

export type InternalFetch = (req: Request, env: Env, ctx: ExecutionContext) => Response | Promise<Response>;
export type TenantStub = ReturnType<typeof getTenantStub>;
export type AuthorizeParams = Omit<Parameters<TenantStub["compatAuthorize"]>[0], "tokenHash" | "scope">;
export type Authorized = Awaited<ReturnType<TenantStub["compatAuthorize"]>>;

export interface FacadeContext {
  env: Env;
  exec: ExecutionContext;
  auth: AuthContext;
  bearer: string;
  origin: string;
  tenant: TenantStub;
  internal: InternalFetch;
}

export function facadeContext(
  request: Pick<FacadeContext, "env" | "exec"> & { url: URL },
  auth: AuthContext,
  bearer: string,
  internal: InternalFetch,
  tenant = getTenantStub(request.env, auth.tenantId),
): FacadeContext {
  return { env: request.env, exec: request.exec, auth, bearer, origin: request.url.origin, tenant, internal };
}

/** Calls the worker's own API as the same tenant credential. */
export async function internalJson<T>(
  ctx: Pick<FacadeContext, "env" | "exec" | "origin" | "bearer" | "internal">,
  method: string,
  path: string,
  body: unknown,
  failure: (status: number, error?: { code?: string; message?: string }) => Error,
): Promise<T> {
  const request = new Request(`${ctx.origin}${path}`, {
    method,
    headers: { authorization: `Bearer ${ctx.bearer}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const response = await ctx.internal(request, ctx.env, ctx.exec);
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!response.ok) {
    const error = (parsed as { error?: { code?: string; message?: string } } | null)?.error;
    throw failure(response.status, error);
  }
  return parsed as T;
}

type RouteMethod = Parameters<typeof HttpRouter.route>[0];
type RouterLayerRequirement = HttpRouter.HttpRouter | HttpRouter.Request<
  "Requires" | "GlobalRequires" | "Error" | "GlobalError", unknown
>;

export function addRoute<E, R>(
  routes: HttpRouter.Route<E, Exclude<R, HttpRouter.Provided>>[],
  method: RouteMethod,
  path: HttpRouter.PathInput,
  handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
): void {
  // A disconnected client must not interrupt multi-step writes between Durable Object calls.
  const options = { uninterruptible: true };
  routes.push(HttpRouter.route(method, path, handler, options));
  if (method === "GET") routes.push(HttpRouter.route("HEAD", path, handler, options));
}

export const routeParams = Effect.gen(function*() {
  const http = yield* HttpServerRequest.HttpServerRequest;
  const params = yield* HttpRouter.params;
  return { http, params };
});

export function compatWebHandler<A, E, R extends RouterLayerRequirement, I, S>(
  layer: Layer.Layer<A, E, R>,
  service: Context.Key<I, S>,
  state: (req: Request, env: Env, exec: ExecutionContext) => S,
  config?: Partial<FindMyWay.RouterConfig>,
) {
  const { handler } = HttpRouter.toWebHandler<A, E, R, never, I, I>(layer, {
    disableLogger: true,
    routerConfig: { ...FindMyWay.strictConfig, maxParamLength: Infinity, ...config },
  });
  // The router makes context optional only for `I = never`; supplying the context works in both cases.
  const handle = handler as (req: Request, context: Context.Context<I>) => Promise<Response>;
  return (req: Request, env: Env, exec: ExecutionContext) => handle(req, Context.make(service, state(req, env, exec)));
}

export function getDoc<D extends Json>(ctx: Pick<FacadeContext, "tenant">, namespace: string, id: string): Promise<D | null> {
  return ctx.tenant.compatGet(namespace, id) as Promise<D | null>;
}

export function putDoc(
  ctx: Pick<FacadeContext, "tenant">,
  namespace: string,
  id: string,
  doc: Json,
  opts?: { parent?: string | null; ifAbsent?: boolean; createdAt?: number },
) {
  return ctx.tenant.compatPut(namespace, id, doc, opts?.parent ?? null, { ifAbsent: opts?.ifAbsent, createdAt: opts?.createdAt });
}

/** Complete as much of the agent's deletion as the synchronous facade request can observe. */
export async function deleteSessionAgent(
  request: (method: string, path: string) => Promise<AgentDeletionStatus>,
  path: string,
  isMissing: (error: unknown) => boolean,
  failed: (message: string) => Error,
): Promise<void> {
  const accepted = await request("DELETE", path).catch((error: unknown) => {
    if (!isMissing(error)) throw error;
    return null;
  });
  if (!accepted) return;
  const done = await waitForAgentDeletion(accepted, (url) => request("GET", url));
  if (done.status === "failed") {
    throw failed(`The session's teardown failed (${done.error?.message ?? "unknown"}); retry the delete.`);
  }
}

type AgentStub = ReturnType<typeof getAgentStub>;

export async function connectAgentEvents(stub: AgentStub, notices = false): Promise<WebSocket | null> {
  const url = notices ? "https://agent.internal/ws?notices=compat" : "https://agent.internal/ws";
  const response = await stub.fetch(url, { headers: { Upgrade: "websocket" } });
  return response.status === 101 ? (response.webSocket ?? null) : null;
}

export async function sessionModelImageInput({ env, tenant }: Pick<FacadeContext, "env" | "tenant">, model: string) {
  const providers = await tenant.listProviders().catch(() => []);
  return modelImageInput(model, env, Object.fromEntries(providers.map(({ provider, models }) => [provider, models])));
}

export async function readAgentState(stub: AgentStub) {
  const [state, pendingRuns] = await Promise.all([stub.getRunState(), stub.getRunsWithPendingInputs()]);
  const pending = pendingRuns.flatMap((run) =>
    (run.inputs ?? []).filter((input) => input.status === "pending").map(({ id, runId, toolCallId, kind, prompt }) =>
      ({ id, runId, toolCallId, kind, prompt })));
  return { runs: state.runs, activeRunId: state.activeRunId, pending };
}

const HISTORY_PAGE = 500;
/** Forward listings read at most 100,000 messages per call. */
export async function readAgentHistory(stub: AgentStub, after = 0, usage?: true) {
  const messages: Awaited<ReturnType<AgentStub["getHistory"]>>["messages"] = [];
  for (let page = 0; page < 200; page++) {
    const result = await stub.getHistory({ after, limit: HISTORY_PAGE, ...(usage ? { usage } : {}) });
    for (const message of result.messages) messages.push(message);
    if (result.messages.length < HISTORY_PAGE || result.nextAfter <= after) break;
    after = result.nextAfter;
  }
  return messages;
}

/** The fields common to lists with id cursors. */
export function listIds(data: readonly Json[]) {
  return {
    first_id: (data[0]?.id as string | undefined) ?? null,
    last_id: (data.at(-1)?.id as string | undefined) ?? null,
  };
}

export function limitQuery(raw: string | null | undefined, fallback: number, max: number, invalid: () => Error): number {
  if (raw == null) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > max) throw invalid();
  return value;
}

type DocQuery = NonNullable<Parameters<TenantStub["compatList"]>[1]>;

/** Reads opaque-cursor pages until the filtered page fills or the existing scan limit is reached. */
export async function scanDocs<T>(
  tenant: TenantStub,
  namespace: string,
  query: DocQuery & { limit: number },
  select: (doc: Json) => T | undefined,
) {
  const data: T[] = [];
  let after = query.after;
  for (let i = 0; i < 20 && data.length < query.limit; i++) {
    const page = await tenant.compatList(namespace, { ...query, after, limit: query.limit - data.length });
    for (const doc of page.docs) {
      const selected = select(doc);
      if (selected !== undefined) data.push(selected);
    }
    after = page.next ?? undefined;
    if (!after) break;
  }
  return { data, next: after ?? null };
}

export const SPARE_ID = "next";
export const AGENT_ID_RE = /^agt_[A-Za-z0-9_-]{1,64}$/;

/** Keeps a warmed Durable Object for the next session creation. */
export async function refillSpare(
  { env, tenant }: Pick<FacadeContext, "env" | "tenant">,
  namespace: string,
  warmedId: string | null,
  warmedCall: Promise<unknown> | null,
  failureEvent: string,
): Promise<void> {
  try {
    if (warmedId && warmedCall) await warmedCall;
    const agentId = warmedId ?? randomId("agt", 8);
    await getAgentStub(env, agentId).warm(true);
    await tenant.compatPut(namespace, SPARE_ID, { agentId });
  } catch (err) {
    console.warn(JSON.stringify({ event: failureEvent, error: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300) }));
  }
}

/** Elapsed milliseconds per step for a Server-Timing response header. */
export class ServerTiming {
  private readonly steps: Array<[string, number]> = [];
  private last = Date.now();
  mark(name: string): void {
    const now = Date.now();
    this.steps.push([name, now - this.last]);
    this.last = now;
  }
  headers(): Record<string, string> {
    return { "Server-Timing": this.steps.map(([name, ms]) => `${name};dur=${ms}`).join(", ") };
  }
}
