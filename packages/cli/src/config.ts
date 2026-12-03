import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { Config, ConfigProvider, Effect, FileSystem, Layer, Option, Path, Redacted, Schema } from "effect";
import * as Context from "effect/Context";
import type { PlatformError } from "effect/PlatformError";

/** Where the CLI talks to, and with which key. */
export interface Credentials { url: string; apiKey: Redacted.Redacted<string> }
export const DEFAULT_URL = "https://run.camelai.com";

export class CliUsageError extends Schema.TaggedError<CliUsageError>()("CliUsageError", {
  message: Schema.String,
}) {}

export class CliConfigError extends Schema.TaggedError<CliConfigError>()("CliConfigError", {
  message: Schema.String,
}) {}

const environment = Config.all({
  apiKey: Config.option(Config.Redacted("CAMELRUN_API_KEY")),
  legacyApiKey: Config.option(Config.Redacted("CAMELAI_API_KEY")),
  url: Config.String("CAMELRUN_URL").pipe(Config.withDefault("")),
});

const decodeSaved = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({
  url: Schema.optionalKey(Schema.String),
  apiKey: Schema.optionalKey(Schema.RedactedFromValue(Schema.String)),
})));
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

function fileError(cause: unknown) {
  return new CliConfigError({ message: cause instanceof Error ? cause.message : String(cause) });
}

const makeStore = (env: NodeJS.ProcessEnv) => Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* environment.parse(ConfigProvider.fromEnvRecord(env)).pipe(
    Effect.mapError(() => new CliConfigError({ message: "Could not read the camelRun environment settings" })),
  );
  /** Where `camelrun login` keeps the key. Uses $CAMELRUN_CONFIG, then $XDG_CONFIG_HOME/camelrun, then ~/.config/camelrun. */
  const file = env.CAMELRUN_CONFIG || path.join(env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "camelrun", "credentials.json");
  const readSaved = fs.readFile(file).pipe(
    Effect.flatMap(bytes => decodeSaved(utf8.decode(bytes))),
    Effect.orElseSucceed((): Partial<Credentials> => ({})),
  );
  return {
    /** Flags first, then CAMELRUN_API_KEY (or CAMELAI_API_KEY, as the console names it) / CAMELRUN_URL, then what `camelrun login` saved. */
    resolve: Effect.fn("CliConfigStore.resolve")(function*(flags: { apiKey?: string; url?: string }) {
      const saved = yield* readSaved;
      const apiKey = flags.apiKey ? Redacted.make(flags.apiKey)
        : [Option.getOrUndefined(config.apiKey), Option.getOrUndefined(config.legacyApiKey), saved.apiKey]
          .find(key => key && Redacted.value(key));
      if (!apiKey) return yield* new CliUsageError({
        message: "No API key: run `camelrun login`, or set CAMELRUN_API_KEY. Create one (cr_live_…) at https://run.camelai.com/console",
      });
      return { apiKey, url: flags.url || config.url || saved.url || DEFAULT_URL };
    }),
    save: Effect.fn("CliConfigStore.save")(function*(credentials: Credentials) {
      const data = JSON.stringify({ apiKey: Redacted.value(credentials.apiKey), url: credentials.url }, null, 2) + "\n";
      yield* fs.makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 });
      yield* fs.writeFileString(file, data, { mode: 0o600 });
      yield* fs.chmod(file, 0o600);
      return file;
    }, Effect.mapError((error: PlatformError) => fileError(error.reason.cause ?? error))),
    forget: Effect.fn("CliConfigStore.forget")(function*() {
      const had = yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false));
      // Node's rm rejects directories, including empty ones.
      yield* Effect.tryPromise({ try: () => rm(file, { force: true }), catch: fileError });
      return had ? file : undefined;
    }),
  };
});

export class CliConfigStore extends Context.Service<CliConfigStore, Effect.Success<ReturnType<typeof makeStore>>>()("camelrun/cli/ConfigStore") {
  static layer(env: NodeJS.ProcessEnv) {
    return Layer.effect(this, makeStore(env));
  }
}
