import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientResponse, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import {
  SCAN_LOGIN_HASH_HEADER,
  SCAN_LOGIN_IP_HEADER,
  SCAN_LOGIN_PATH,
  SCAN_LOGIN_PROOF_HEADER,
  SCAN_LOGIN_TOKEN,
  scanLoginNotFound,
  scanLoginProof,
  scanLoginTokenHash,
  scanLoginUnavailable,
} from "../shared/scan-login.ts";
import { primaryHostname, type PublicHostsEnv } from "../shared/public-hosts.ts";

export interface ScanLoginEdgeEnv extends PublicHostsEnv {
  SCAN_LOGIN_SECRET?: string;
  V2: { fetch(request: Request): Promise<Response> };
}

class ScanLoginBindings extends Context.Service<ScanLoginBindings, ScanLoginEdgeEnv>()("camelrun/ScanLoginBindings") {}
class ScanLoginUnavailable extends Schema.TaggedError<ScanLoginUnavailable>()("ScanLoginUnavailable", {}) {}

const unavailable = () => new ScanLoginUnavailable({});
const secretConfig = Config.option(Config.Redacted("SCAN_LOGIN_SECRET"));

const login = Effect.fn("ScanLoginEdge.login")(function*(request: Request, env: ScanLoginEdgeEnv) {
  const url = new URL(request.url);
  const configured = yield* secretConfig.parse(ConfigProvider.fromUnknown({ SCAN_LOGIN_SECRET: env.SCAN_LOGIN_SECRET }));
  const secret = Option.isSome(configured) ? Redacted.value(configured.value).trim() : "";
  const host = primaryHostname(env);
  if (!secret || !host || url.origin !== `https://${host}`) return scanLoginNotFound();

  const token = url.searchParams.size === 1 ? url.searchParams.get("t") : null;
  // A same-zone Worker subrequest may derive CF-Connecting-IP from a caller-controlled x-real-ip.
  const ip = request.headers.has("cf-worker") ? "" : (request.headers.get("cf-connecting-ip") ?? "");
  const headers = yield* Effect.tryPromise({
    try: async () => {
      const hash = token && SCAN_LOGIN_TOKEN.test(token) ? await scanLoginTokenHash(secret, token) : "";
      return {
        [SCAN_LOGIN_IP_HEADER]: ip,
        [SCAN_LOGIN_HASH_HEADER]: hash,
        [SCAN_LOGIN_PROOF_HEADER]: await scanLoginProof(secret, ip, hash),
      };
    },
    catch: unavailable,
  });

  // A fresh request keeps the query, Referer, cookies and client-supplied proof at the edge.
  const response = yield* HttpClient.get(new URL(SCAN_LOGIN_PATH, url.origin), { headers }).pipe(
    Effect.provideService(FetchHttpClient.Fetch, (target, init) => env.V2.fetch(new Request(target, init))),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    Effect.mapError(unavailable),
  );
  const web = HttpClientResponse.toWeb(response);
  if (Option.isNone(web)) return yield* unavailable();
  return web.value;
});

const isScanLogin = (request: Request) => request.method === "GET" && new URL(request.url).pathname === SCAN_LOGIN_PATH;
const runLogin = (request: Request, env: ScanLoginEdgeEnv) => login(request, env).pipe(
  Effect.withTracerEnabled(false),
  Effect.provide(FetchHttpClient.layer),
);

export async function handleScanLoginEdge(request: Request, env: ScanLoginEdgeEnv): Promise<Response> {
  if (!isScanLogin(request)) return scanLoginNotFound();
  // Preserve the binding's response. Exception messages may contain credential URLs.
  return Effect.runPromise(runLogin(request, env)).catch(scanLoginUnavailable);
}

const loginRoute = HttpRouter.add("GET", SCAN_LOGIN_PATH, incoming => Effect.gen(function*() {
  const request = yield* HttpServerRequest.toWeb(incoming);
  const env = yield* ScanLoginBindings;
  return HttpServerResponse.fromWeb(yield* runLogin(request, env));
}).pipe(Effect.catchCause(() => Effect.sync(() => HttpServerResponse.fromWeb(scanLoginUnavailable())))), {
  uninterruptible: true,
});
const { handler } = HttpRouter.toWebHandler(
  loginRoute.pipe(Layer.provideMerge(Layer.succeed(References.TracerEnabled, false))),
  { disableLogger: true },
);

export default {
  async fetch(request: Request, env: ScanLoginEdgeEnv): Promise<Response> {
    if (!isScanLogin(request)) return scanLoginNotFound();
    return handler(request, Context.make(ScanLoginBindings, env)).catch(scanLoginUnavailable);
  },
};
