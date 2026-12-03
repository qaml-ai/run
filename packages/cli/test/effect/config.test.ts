import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Path, Redacted } from "effect";
import { CliConfigStore, DEFAULT_URL } from "../../src/config.ts";

const store = (env: NodeJS.ProcessEnv, saved: string) => CliConfigStore.layer(env).pipe(
  Layer.provide(Layer.merge(Path.layer, FileSystem.layerNoop({
    readFile: () => Effect.succeed(new TextEncoder().encode(saved)),
  }))),
);

describe("CLI credentials", () => {
  it.effect("prefers flags and falls back through environment keys to the saved login", () =>
    Effect.gen(function*() {
      const config = yield* CliConfigStore;
      const explicit = yield* config.resolve({ apiKey: "flag-key", url: "https://flag.example" });
      expect(Redacted.value(explicit.apiKey)).toBe("flag-key");
      expect(explicit.url).toBe("https://flag.example");
      const fallback = yield* config.resolve({});
      expect(Redacted.value(fallback.apiKey)).toBe("legacy-key");
      expect(fallback.url).toBe("https://saved.example");
    }).pipe(Effect.provide(store(
      { CAMELRUN_API_KEY: "", CAMELAI_API_KEY: "legacy-key" },
      JSON.stringify({ apiKey: "saved-key", url: "https://saved.example" }),
    ))));

  it.effect("ignores malformed saved credentials", () => Effect.gen(function*() {
    const config = yield* CliConfigStore;
    expect((yield* config.resolve({ apiKey: "flag-key" })).url).toBe(DEFAULT_URL);
    expect((yield* Effect.flip(config.resolve({})))._tag).toBe("CliUsageError");
  }).pipe(Effect.provide(store({}, "{"))));
});
