import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpBody, HttpClient, HttpClientRequest, type HttpMethod } from "effect/http";
import { EgressHttpClient } from "../effect/egress.ts";

type VoiceProviderRequestOptions = {
  headers: Record<string, string>;
  method?: HttpMethod.HttpMethod;
  body?: BodyInit;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
};

export const voiceProviderRequest = Effect.fn("VoiceProvider.request")(function*(
  url: string,
  { headers, method = "GET", body, timeoutMs, fetchImpl }: VoiceProviderRequestOptions,
) {
  const egress = yield* EgressHttpClient;
  const request = HttpClientRequest.make(method)(url, {
    headers,
    body: body === undefined ? undefined : HttpBody.raw(body),
  });
  const fetchRequest = fetchImpl ?? (yield* FetchHttpClient.Fetch);
  // Custom fetch adapters receive the provider's original header names.
  const send: typeof fetch = (input, init) => fetchRequest(input, { ...init, headers });
  const { response, bytes } = yield* egress.fetchWithPolicy(request, {
    attemptTimeoutMs: timeoutMs,
    totalTimeoutMs: timeoutMs,
    maxResponseBytes: Infinity,
  }).pipe(
    Effect.provideService(FetchHttpClient.Fetch, send),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.withTracerEnabled(false),
  );
  return { status: response.status, text: new TextDecoder().decode(bytes) };
});

export const requestVoiceProvider = (...args: Parameters<typeof voiceProviderRequest>) =>
  Effect.runPromise(voiceProviderRequest(...args).pipe(Effect.provide(EgressHttpClient.layer)));

const MICROS = 1_000_000;
const micros = (usd: number) => Math.round(usd * MICROS);

/** A tool the model may call. */
export type RealtimeTool = { name: string; description: string; parameters: Record<string, unknown> };

/** Tokens one response used, as the provider counts them. */
export type RealtimeUsage = {
  inputText: number; inputAudio: number; cachedText: number; cachedAudio: number;
  outputText: number; outputAudio: number;
};

export const NO_USAGE: Readonly<RealtimeUsage> = Object.freeze({
  inputText: 0, inputAudio: 0, cachedText: 0, cachedAudio: 0, outputText: 0, outputAudio: 0,
});

/** Micro-USD per million tokens, or per minute of audio and per text input item. */
export type RealtimePrice =
  | { perMinute: number; perTextInput: number }
  | { inputText: number; cachedText: number; outputText: number; inputAudio: number; cachedAudio: number; outputAudio: number };

/** List prices, per million tokens. */
export const REALTIME_PRICES: Readonly<Record<string, RealtimePrice>> = Object.freeze({
  "openai/gpt-realtime-2.1": { inputText: micros(4), cachedText: micros(0.4), outputText: micros(24), inputAudio: micros(32), cachedAudio: micros(0.4), outputAudio: micros(64) },
  "openai/gpt-realtime-2.1-mini": { inputText: micros(0.6), cachedText: micros(0.06), outputText: micros(2.4), inputAudio: micros(10), cachedAudio: micros(0.3), outputAudio: micros(20) },
});

const ELEVENLABS_LLM_RATES: Record<string, string | undefined> = {
  "elevenlabs/gemini-2.5-flash-lite": "AGENT_PRICE_ELEVENLABS_LLM_MINUTE_USD",
  "elevenlabs/claude-haiku-5-5": "AGENT_PRICE_ELEVENLABS_HAIKU_LLM_MINUTE_USD",
  "elevenlabs/gemini-3.1-flash-lite": "AGENT_PRICE_ELEVENLABS_GEMINI_3_1_LLM_MINUTE_USD",
};

export function realtimePrice(reference: string, env: Record<string, string | undefined> = process.env): RealtimePrice | undefined {
  if (!reference.startsWith("elevenlabs/")) return REALTIME_PRICES[reference];
  // An LLM without its own configured rate is unpriced (realtime_unpriced), never billed at a catch-all rate.
  const llmRate = ELEVENLABS_LLM_RATES[reference];
  if (!llmRate) return undefined;
  const names = ["AGENT_PRICE_ELEVENLABS_AGENTS_MINUTE_USD", llmRate] as const;
  const rates = names.map(name => {
    const raw = env[name];
    if (raw === undefined || raw === "") return undefined;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0 || !Number.isSafeInteger(micros(value)) || micros(value) <= 0) {
      throw new Error(`${name} must be a positive number of USD`);
    }
    return micros(value);
  });
  if (rates.some(rate => rate === undefined)) return undefined;
  return { perMinute: rates[0]! + rates[1]!, perTextInput: 0 };
}


