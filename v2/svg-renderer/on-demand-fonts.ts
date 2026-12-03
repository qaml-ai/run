import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { FetchHttpClient, HttpClient } from "effect/http";
import type { OnDemandScriptId } from "./fonts/coverage.ts";

/**
 * Loader for the CJK fonts that are too large to bundle (Noto Sans SC/KR, ~8 and ~5 MB). Sources, in order: the
 * FONT_BUCKET R2 object, the edge cache, then pinned CDN mirrors. Every source has its own deadline and a render
 * waits at most `waitMs` for a font; a load that fails or times out is remembered for `failureMemoMs` so a slow or
 * broken source cannot make every CJK render in the isolate wait again. One load per font is shared by concurrent
 * renders and handed to `waitUntil`, so it finishes even if the request that started it is cancelled; a shared load
 * that is still unsettled past `loadMs` is treated as dead and the next render starts a fresh one.
 */
export const ON_DEMAND_FONT_TIMEOUTS = {
  /** Deadline for the R2 `get` plus body read. */
  r2Ms: 2_500,
  /** Deadline per CDN mirror (covering both response headers and body). */
  cdnMs: 3_000,
  /**
   * Deadline for one whole load across all sources (R2 + edge cache + 2 CDN mirrors + headroom); also the age past
   * which a shared load counts as dead. Long enough that the second mirror still gets a full window if R2 and mirror 1 hang.
   */
  loadMs: 12_000,
  /** Longest a single render waits for a font before drawing its text as "?". */
  waitMs: 4_000,
  /** How long a failed load is remembered before the next render tries again. */
  failureMemoMs: 60_000,
} satisfies Record<string, number>;

export type OnDemandFontTimeouts = Record<keyof typeof ON_DEMAND_FONT_TIMEOUTS, number>;

export interface OnDemandFontSpec {
  r2Key: string;
  urls: readonly string[];
}

export interface OnDemandFontBucket {
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
}

export interface OnDemandFontRequest {
  bucket?: OnDemandFontBucket;
  waitUntil?: (task: Promise<unknown>) => void;
}

export interface OnDemandFontDeps {
  fetch: (url: string, init: { signal: AbortSignal }) => Promise<Response>;
  cache?: () => Cache | undefined;
  now?: () => number;
  log?: (event: string, fields: Record<string, unknown>) => void;
  timeouts?: Partial<OnDemandFontTimeouts>;
}

type FontBytes = Uint8Array<ArrayBuffer>;

interface InFlightLoad {
  startedAt: number;
  task: Promise<FontBytes | undefined>;
}

const asError = (cause: unknown) => cause instanceof Error ? cause : new Error(String(cause));
const read = <A>(task: () => Promise<A>) => Effect.tryPromise({ try: task, catch: asError });
const withDeadline = <A, E, R>(task: Effect.Effect<A, E, R>, ms: number, label: string) => task.pipe(
  Effect.timeout(ms),
  Effect.mapError(error => Cause.isTimeoutError(error) ? new Error(`${label} timed out after ${ms} ms`) : asError(error)),
);

export class OnDemandFontLoader {
  private readonly cache = new Map<OnDemandScriptId, FontBytes>();
  private readonly inFlight = new Map<OnDemandScriptId, InFlightLoad>();
  private readonly failedAt = new Map<OnDemandScriptId, number>();
  private readonly timeouts: OnDemandFontTimeouts;
  private readonly now: () => number;
  private readonly log: (event: string, fields: Record<string, unknown>) => void;
  private readonly specs: Record<OnDemandScriptId, OnDemandFontSpec>;
  private readonly deps: Partial<OnDemandFontDeps>;

  constructor(specs: Record<OnDemandScriptId, OnDemandFontSpec>, deps: Partial<OnDemandFontDeps>) {
    this.specs = specs;
    this.deps = deps;
    this.timeouts = { ...ON_DEMAND_FONT_TIMEOUTS, ...deps.timeouts };
    this.now = deps.now ?? (() => Date.now());
    this.log = deps.log ?? ((event, fields) => console.warn(JSON.stringify({ event, ...fields })));
  }

  /** Font bytes already in isolate memory, if any. */
  cached(id: OnDemandScriptId): FontBytes | undefined {
    return this.cache.get(id);
  }

  /** True while a recent failure keeps renders from trying this font again. */
  failureRemembered(id: OnDemandScriptId): boolean {
    const failed = this.failedAt.get(id);
    return failed !== undefined && this.now() - failed < this.timeouts.failureMemoMs;
  }

  loading(id: OnDemandScriptId): boolean {
    return this.inFlight.has(id);
  }

  /**
   * Returns the font if it is cached or arrives within `waitMs`; `undefined` otherwise (the render then draws that
   * script as "?"). Never throws. The load keeps running after the wait cap so a later render finds it cached.
   */
  async acquire(id: OnDemandScriptId, request: OnDemandFontRequest = {}): Promise<FontBytes | undefined> {
    const cached = this.cache.get(id);
    if (cached) return cached;
    if (this.failureRemembered(id)) return undefined;

    let load = this.inFlight.get(id);
    if (load && this.now() - load.startedAt > this.timeouts.loadMs) {
      // The shared load outlived its own deadline without settling (its request was cancelled before it could),
      // so it is dead: forget it and start again.
      this.log("svg_font_load_restarted", { font: id, ageMs: this.now() - load.startedAt });
      this.inFlight.delete(id);
      load = undefined;
    }
    const { task } = load ?? this.start(id, request);
    return Effect.runPromise(Effect.timeoutOrElse(Effect.promise(() => task), {
      duration: this.timeouts.waitMs,
      orElse: () => Effect.succeed(undefined),
    }));
  }

  private start(id: OnDemandScriptId, request: OnDemandFontRequest): InFlightLoad {
    const startedAt = this.now();
    const load: InFlightLoad = { startedAt, task: Promise.resolve(undefined) };
    const fetch = this.deps.fetch;
    const fetchBytes = this.fetchBytes(id, request.bucket).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.tap(bytes => Effect.sync(() => {
        // Populate the isolate cache and clear any failure memo even if `loadMs` expired just before the fetch settled.
        this.cache.set(id, bytes);
        this.failedAt.delete(id);
      })),
    );
    const fetchTask = Effect.runPromise(fetch ? fetchBytes.pipe(
      Effect.provideService(FetchHttpClient.Fetch, (url, init) => fetch(String(url), { signal: init!.signal! })),
    ) : fetchBytes);
    // Keep the underlying fetch handled and protected by waitUntil so late mirror bytes finishing after `loadMs`
    // still populate the isolate cache instead of being cut off when `load.task` settles at `loadMs`.
    const fetchSettled = fetchTask.catch(() => undefined);

    load.task = Effect.runPromise(withDeadline(read(() => fetchTask), this.timeouts.loadMs, `font ${id} load`).pipe(
      Effect.catch(error => Effect.sync(() => {
        if (!this.cache.has(id)) {
          this.failedAt.set(id, this.now());
        }
        this.log("svg_font_load_failed", {
          font: id,
          durationMs: this.now() - startedAt,
          error: error.message,
        });
        return undefined;
      })),
      Effect.ensuring(Effect.sync(() => {
        if (this.inFlight.get(id) === load) this.inFlight.delete(id);
      })),
    ));
    this.inFlight.set(id, load);
    request.waitUntil?.(Promise.all([load.task, fetchSettled]));
    return load;
  }

  private fetchBytes(id: OnDemandScriptId, bucket: OnDemandFontBucket | undefined) {
    return Effect.gen({ self: this }, function*() {
      const spec = this.specs[id];
      const sourceErrors: string[] = [];
      const fallback = <A, R>(label: string, task: Effect.Effect<A, Error, R>) => Effect.catch(task, error => {
        sourceErrors.push(`${label}: ${error.message}`);
        return Effect.succeed(undefined);
      });

      // 1. The R2 bucket, when bound and seeded.
      if (bucket) {
        const bytes = yield* fallback("r2", withDeadline(read(async () => {
          const object = await bucket.get(spec.r2Key);
          const bytes = object && new Uint8Array(await object.arrayBuffer());
          if (bytes?.byteLength) return bytes;
          throw new Error("missing");
        }), this.timeouts.r2Ms, `R2 ${spec.r2Key}`));
        if (bytes) return bytes;
      }

      // 2. The edge cache.
      const cacheKey = `https://svg-fonts.camelrun.internal/${spec.r2Key}`;
      const cached = yield* fallback("cache", Effect.gen({ self: this }, function*() {
        const cache = yield* Effect.try({ try: () => this.deps.cache?.(), catch: asError });
        if (!cache) return;
        const hit = yield* withDeadline(read(() => cache.match(cacheKey)), this.timeouts.r2Ms, "edge cache");
        if (!hit?.ok) return { cache };
        const body = yield* withDeadline(read(() => hit.arrayBuffer()), this.timeouts.r2Ms, "edge cache body");
        return { cache, bytes: body.byteLength ? new Uint8Array(body) : undefined };
      }));
      if (cached?.bytes) return cached.bytes;

      // 3. Pinned immutable CDN mirrors, filling the edge cache on success.
      const edgeCache = cached?.cache;
      for (const url of spec.urls) {
        const bytes = yield* fallback(url, this.fetchMirror(url).pipe(Effect.tap(bytes => Effect.try({
          try: () => {
            void edgeCache?.put(cacheKey, new Response(bytes, {
              headers: { "content-type": "font/otf", "cache-control": "public, max-age=31536000, immutable" },
            })).catch(() => {});
          },
          catch: asError,
        }))));
        if (bytes) return bytes;
      }
      return yield* Effect.fail(new Error(sourceErrors.join("; ") || "no font source configured"));
    });
  }

  private fetchMirror(url: string) {
    return Effect.flatMap(Scope.make(), scope => Effect.gen({ self: this }, function*() {
      const client = HttpClient.withScope(yield* HttpClient.HttpClient);
      const ms = this.timeouts.cdnMs;
      // Abort the transport at the deadline. An injected fetch that ignores its signal can still settle later.
      yield* Effect.forkChild(Effect.sleep(ms).pipe(Effect.andThen(Scope.close(scope, Exit.void))));
      const started = this.now();
      const response = yield* client.get(url);
      if (response.status < 200 || response.status >= 300) return yield* Effect.fail(new Error(`HTTP ${response.status}`));
      const remaining = Math.max(1, ms - Math.max(0, this.now() - started));
      const body = yield* withDeadline(response.arrayBuffer, remaining, `${url} body`);
      if (body.byteLength === 0) return yield* Effect.fail(new Error("empty body"));
      return new Uint8Array(body);
    }).pipe(Scope.use(scope)));
  }
}
