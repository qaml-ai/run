import { makeExternalSpan } from "@effect/opentelemetry/OtelTracer";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as OtlpExporter from "effect/observability/OtlpExporter";
import * as OtlpSerialization from "effect/observability/OtlpSerialization";
import * as OtlpTracer from "effect/observability/OtlpTracer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { CurrentLogAnnotations } from "effect/References";
import * as Tracer from "effect/Tracer";
import type { Env } from "../types.ts";

const MASK = "[redacted]";
const CREDENTIAL_NAME = String.raw`(?:authorization|cookie|api[_.-]?key|admin[_.-]?key|(?:access|refresh|id|agent|sealed|session|bearer)?[_.-]?token|secret|password|passwd|credential|signature)`;
const secretField = new RegExp(`(?:^|[_.-])${CREDENTIAL_NAME}$`, "i");
const credentialAssignment = new RegExp(
  String.raw`((?:\b|(?<=_))${CREDENTIAL_NAME}["']?[ \t]*[:=][ \t]*)(?:(?:bearer|basic)[ \t]+)?(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"',;&<>]+)`,
  "gi",
);
const urlField = /(?:^|[_.-])(?:url|uri)(?:[_.-](?:full|original))?$/i;
const noSecrets: readonly string[] = [];
const EntrypointSecrets = Context.Reference<readonly string[]>("camelrun/TelemetrySecrets", { defaultValue: () => noSecrets });

function isSecretField(key: string): boolean {
  return secretField.test(key.replace(/([a-z0-9])([A-Z])/g, "$1_$2"));
}

function scrubUrl(raw: string): string {
  try {
    // Userinfo, paths, query strings and fragments can all carry credentials.
    if (raw.startsWith("//")) return `//${new URL(`https:${raw}`).host}`;
    const { origin } = new URL(raw);
    return origin === "null" ? MASK : origin;
  } catch {
    return MASK;
  }
}

function makeSanitizer(secrets: readonly string[] = []) {
  const knownSecrets = [...secrets].sort((a, b) => b.length - a.length);

  function text(value: string): string {
    let safe = value;
    for (const secret of knownSecrets) safe = safe.replaceAll(secret, MASK);
    return safe
      .replace(/(?:\b(?:https?|wss?|postgres(?:ql)?):|(?<![:/\w]))\/\/[^\s<>"'`\\]+/gi, scrubUrl)
      .replace(/(\b(?:authorization|cookie|x-admin-key)[ \t]*:[ \t]*)[^\r\n]*/gi, `$1${MASK}`)
      .replace(/\b(?:bearer|basic)\s+[^\s,"';<>]+/gi, MASK)
      .replace(credentialAssignment, `$1${MASK}`)
      .replace(/\b(?:cr_(?:live|test)_|agt_tok_|sk[-_]|rk[-_]|gh[pousr]_|github_pat_|xox[abprs]-|whsec_)[\w.-]+/gi, MASK)
      .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, MASK);
  }

  function field(key: string, input: unknown, ancestors = new WeakSet<object>()): unknown {
    if (isSecretField(key)) return MASK;
    if (typeof input === "string" && urlField.test(key.replace(/([a-z0-9])([A-Z])/g, "$1_$2"))) {
      return text(scrubUrl(input));
    }
    return sanitize(input, ancestors);
  }

  function sanitize(value: unknown, ancestors: WeakSet<object>): unknown {
    if (typeof value === "string") return text(value);
    if (typeof value === "bigint") return String(value);
    if (typeof value === "symbol" || typeof value === "function") return "[unsupported]";
    if (value === null || typeof value !== "object") return value;
    if (Redacted.isRedacted(value)) return MASK;
    if (value instanceof Request) return { method: text(value.method), url: text(scrubUrl(value.url)) };
    if (value instanceof URL) return text(scrubUrl(value.href));
    if (ancestors.has(value)) return "[circular]";

    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        const first = Object.getOwnPropertyDescriptor(value, "0")?.value;
        const secretPair = value.length === 2 && typeof first === "string" && isSecretField(first);
        return Array.from({ length: value.length }, (_, index) => index === 1 && secretPair
          ? MASK
          : sanitize(Object.getOwnPropertyDescriptor(value, index)?.value, ancestors));
      }

      if (value instanceof Headers) {
        const headers: Record<string, string> = Object.create(null);
        value.forEach((header, key) => { headers[text(key)] = isSecretField(key) ? MASK : text(header); });
        return headers;
      }

      // Copy data properties only. JSON serialization must never call user getters or toJSON.
      const copy: Record<string, unknown> = Object.create(null);
      for (const [key, property] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
        if (!property.enumerable && !(value instanceof Error && (key === "message" || key === "stack" || key === "cause"))) continue;
        if ("value" in property) copy[text(key)] = field(key, property.value, ancestors);
      }
      return copy;
    } finally {
      ancestors.delete(value);
    }
  }

  function value(input: unknown, key?: string): unknown {
    try {
      return key === undefined ? sanitize(input, new WeakSet()) : field(key, input);
    } catch {
      return "[unserializable]";
    }
  }

  return { text, value };
}

const consoleMethod = {
  All: "log", Trace: "debug", Debug: "debug", Info: "info", Warn: "warn", Error: "error", Fatal: "error", None: "log",
} as const;

function validSpanIds(span: Pick<Tracer.AnySpan, "traceId" | "spanId">): boolean {
  return /^(?!0+$)[\da-f]{32}$/i.test(span.traceId) && /^(?!0+$)[\da-f]{16}$/i.test(span.spanId);
}

function loggerLayer(configuredSecrets = noSecrets): Layer.Layer<never> {
  const fallback = makeSanitizer(configuredSecrets);
  const logger = Logger.make<unknown, void>(({ cause, date, fiber, logLevel, message }) => {
    const secrets = fiber.getRef(EntrypointSecrets);
    const sanitize = secrets.length === 0 ? fallback : makeSanitizer([...secrets, ...configuredSecrets]);
    const span = Context.getOrUndefined(fiber.context, Tracer.ParentSpan);
    const context = span && validSpanIds(span) ? span : undefined;
    const args: ReadonlyArray<unknown> = Array.isArray(message) ? message : [message];
    const entry = {
      level: logLevel.toUpperCase(),
      timestamp: date.toISOString(),
      message: sanitize.value(args.length === 1 ? args[0] : args),
      annotations: sanitize.value(fiber.getRef(CurrentLogAnnotations)),
      trace_id: context?.traceId,
      span_id: context?.spanId,
      cause: cause.reasons.length > 0 ? sanitize.value(cause.reasons) : undefined,
    };
    fiber.getRef(Console.Console)[consoleMethod[logLevel]](JSON.stringify(entry));
  });
  return Layer.succeed(Logger.CurrentLoggers, new Set([logger]));
}

/** Console logging and native Effect spans. Exporters are enabled only by explicit options. */
export const TelemetryLayer = loggerLayer();

export interface TelemetryOptions {
  readonly otlp?: {
    /** Full OTLP/HTTP traces endpoint, including its path. */
    readonly url: string;
    readonly headers?: Readonly<Record<string, string | Redacted.Redacted<string>>>;
    readonly serviceName?: string;
  };
}

/** Installs JSON logging and, when configured, scoped OTLP/HTTP JSON trace export via fetch. */
export function makeTelemetryLayer(options?: TelemetryOptions): Layer.Layer<never> {
  if (options?.otlp === undefined) return TelemetryLayer;
  const { url, headers: configuredHeaders, serviceName = "camelrun-v2" } = options.otlp;
  const headers: Record<string, string> = Object.fromEntries(Object.entries(configuredHeaders ?? {}).map(([name, value]) => [
    name, typeof value === "string" ? value : Redacted.value(value),
  ] as const));
  const secrets = Object.values(headers).filter(Boolean);

  const tracer = Effect.gen(function* () {
    const entrypointSecrets = yield* EntrypointSecrets;
    const sanitize = makeSanitizer([...entrypointSecrets, ...secrets]);
    const delegate = yield* OtlpTracer.make({ url, headers, resource: { serviceName: sanitize.text(serviceName) } });

    function attributes(input: Readonly<Record<string, unknown>>): Record<string, unknown> {
      const safe = sanitize.value(input);
      return typeof safe === "object" && safe !== null ? safe as Record<string, unknown> : {};
    }

    function links(input: ReadonlyArray<Tracer.SpanLink>): Array<Tracer.SpanLink> {
      return input
        .filter(({ span }) => validSpanIds(span))
        .map(({ span, attributes: data }) => ({ span, attributes: attributes(data) }));
    }

    return Tracer.make({
      span(options) {
        const span = delegate.span({
          ...options,
          name: sanitize.text(options.name),
          parent: Option.filter(options.parent, validSpanIds),
          links: links(options.links),
        });
        const { attribute, event, addLinks, end } = span;
        span.attribute = (key, value) => attribute.call(span, sanitize.text(key), sanitize.value(value, key));
        span.event = (name, time, data) => event.call(span, sanitize.text(name), time, data && attributes(data));
        span.addLinks = (items) => addLinks.call(span, links(items));
        // The exporter renders failures as exception messages and stacks. Supply only safe data.
        span.end = (time, exit) => {
          if (!Exit.isFailure(exit)) return end.call(span, time, exit);
          const reasons = exit.cause.reasons.map((reason) => {
            if (Cause.isFailReason(reason)) return Cause.makeFailReason(sanitize.value(reason.error));
            if (Cause.isDieReason(reason)) return Cause.makeDieReason(sanitize.value(reason.defect));
            return reason;
          });
          end.call(span, time, Exit.failCause(Cause.fromReasons(reasons)));
        };
        return span;
      },
    });
  }).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  );
  return Layer.effect(Tracer.Tracer, tracer).pipe(
    Layer.provide(OtlpExporter.layerFlusher),
    Layer.provide(OtlpSerialization.layerJson),
    Layer.provide(FetchHttpClient.layer),
    Layer.provideMerge(loggerLayer(secrets)),
  );
}

/** Applies telemetry at a Worker or Durable Object entrypoint. */
export function withTelemetry<A, E, R>(
  env: Env,
  effect: Effect.Effect<A, E, R>,
  options?: {
    readonly layer?: Layer.Layer<never>;
    readonly parent?: Parameters<typeof makeExternalSpan>[0];
  },
): Effect.Effect<A, E, R> {
  const parent = options?.parent;
  const traced = parent && validSpanIds(parent) ? Effect.withParentSpan(effect, makeExternalSpan(parent)) : effect;
  const provided = Effect.provide(traced, options?.layer ?? TelemetryLayer);
  const secrets = [env.ADMIN_SECRET, env.VAULT_SECRET].filter(Boolean);
  return secrets.length === 0 ? provided : Effect.provideService(provided, EntrypointSecrets, secrets);
}

/** Runs a promise-based Worker, Durable Object, or Workflow entrypoint in a telemetry scope. */
export function runTaskWithTelemetry<A>(env: Env, name: string, run: () => PromiseLike<A>): Promise<A> {
  const task = Effect.tryPromise({ try: run, catch: (error) => error });
  return Effect.runPromise(withTelemetry(env, task.pipe(Effect.withSpan(name))));
}
