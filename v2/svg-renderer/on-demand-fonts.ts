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

function withDeadline<T>(task: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
    task.then(
      value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); },
    );
  });
}

export class OnDemandFontLoader {
  private readonly cache = new Map<OnDemandScriptId, FontBytes>();
  private readonly inFlight = new Map<OnDemandScriptId, InFlightLoad>();
  private readonly failedAt = new Map<OnDemandScriptId, number>();
  private readonly timeouts: OnDemandFontTimeouts;
  private readonly now: () => number;
  private readonly log: (event: string, fields: Record<string, unknown>) => void;
  private readonly specs: Record<OnDemandScriptId, OnDemandFontSpec>;
  private readonly deps: OnDemandFontDeps;

  constructor(specs: Record<OnDemandScriptId, OnDemandFontSpec>, deps: OnDemandFontDeps) {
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
    load ??= this.start(id, request);

    let timer: ReturnType<typeof setTimeout> | undefined;
    const waitCap = new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), this.timeouts.waitMs);
    });
    try {
      return await Promise.race([load.task, waitCap]);
    } finally {
      clearTimeout(timer);
    }
  }

  private start(id: OnDemandScriptId, request: OnDemandFontRequest): InFlightLoad {
    const startedAt = this.now();
    const load: InFlightLoad = { startedAt, task: Promise.resolve(undefined) };
    const fetchTask = this.fetchBytes(id, request.bucket).then(bytes => {
      if (bytes && bytes.byteLength > 0) {
        // Populate the isolate cache and clear any failure memo even if `loadMs` expired just before the fetch settled.
        this.cache.set(id, bytes);
        this.failedAt.delete(id);
        return bytes;
      }
      return undefined;
    });
    // Keep the underlying fetch handled and protected by waitUntil so late mirror bytes finishing after `loadMs`
    // still populate the isolate cache instead of being cut off when `load.task` settles at `loadMs`.
    const fetchSettled = fetchTask.catch(() => undefined);

    load.task = withDeadline(fetchTask, this.timeouts.loadMs, `font ${id} load`)
      .then(bytes => {
        if (!bytes) throw new Error("no source returned the font");
        return bytes;
      })
      .catch((error: unknown) => {
        if (!this.cache.has(id)) {
          this.failedAt.set(id, this.now());
        }
        this.log("svg_font_load_failed", {
          font: id,
          durationMs: this.now() - startedAt,
          error: error instanceof Error ? error.message : String(error),
        });
        return undefined;
      })
      .finally(() => {
        if (this.inFlight.get(id) === load) this.inFlight.delete(id);
      });
    this.inFlight.set(id, load);
    request.waitUntil?.(Promise.all([load.task, fetchSettled]));
    return load;
  }

  private async fetchBytes(id: OnDemandScriptId, bucket: OnDemandFontBucket | undefined): Promise<FontBytes | undefined> {
    const spec = this.specs[id];
    const sourceErrors: string[] = [];

    // 1. The R2 bucket, when bound and seeded.
    if (bucket) {
      try {
        const bytes = await withDeadline(
          bucket.get(spec.r2Key).then(async object => object ? new Uint8Array(await object.arrayBuffer()) : undefined),
          this.timeouts.r2Ms,
          `R2 ${spec.r2Key}`,
        );
        if (bytes && bytes.byteLength > 0) return bytes;
        sourceErrors.push("r2: missing");
      } catch (error) {
        sourceErrors.push(`r2: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    // 2. The edge cache.
    const cacheKey = `https://svg-fonts.camelrun.internal/${spec.r2Key}`;
    let edgeCache: Cache | undefined;
    try {
      edgeCache = this.deps.cache?.();
      if (edgeCache) {
        const hit = await withDeadline(edgeCache.match(cacheKey), this.timeouts.r2Ms, "edge cache");
        if (hit && hit.ok) {
          const bytes = new Uint8Array(await withDeadline(hit.arrayBuffer(), this.timeouts.r2Ms, "edge cache body"));
          if (bytes.byteLength > 0) return bytes;
        }
      }
    } catch (error) {
      sourceErrors.push(`cache: ${error instanceof Error ? error.message : String(error)}`);
      edgeCache = undefined;
    }

    // 3. Pinned immutable CDN mirrors, filling the edge cache on success.
    for (const url of spec.urls) {
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new Error(`${url} timed out after ${this.timeouts.cdnMs} ms`)),
        this.timeouts.cdnMs,
      );
      try {
        const startedMirror = this.now();
        const response = await this.deps.fetch(url, { signal: controller.signal });
        if (!response.ok) {
          sourceErrors.push(`${url}: HTTP ${response.status}`);
          continue;
        }
        const remaining = Math.max(1, this.timeouts.cdnMs - Math.max(0, this.now() - startedMirror));
        const bytes = new Uint8Array(await withDeadline(response.arrayBuffer(), remaining, `${url} body`));
        if (bytes.byteLength === 0) {
          sourceErrors.push(`${url}: empty body`);
          continue;
        }
        if (edgeCache) {
          const stored = edgeCache.put(cacheKey, new Response(bytes, {
            headers: { "content-type": "font/otf", "cache-control": "public, max-age=31536000, immutable" },
          })).catch(() => {});
          void stored;
        }
        return bytes;
      } catch (error) {
        sourceErrors.push(`${url}: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        clearTimeout(timer);
      }
    }

    throw new Error(sourceErrors.join("; ") || "no font source configured");
  }
}
