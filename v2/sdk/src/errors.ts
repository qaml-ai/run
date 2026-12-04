import { Effect, Schema } from "effect";
import { CamelRunError, type RunRecord } from "./types.ts";

export class CamelRunFailure extends Schema.TaggedError<CamelRunFailure>()("CamelRunFailure", {
  message: Schema.String,
  code: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.Number),
  run: Schema.optionalKey(Schema.Unknown),
  cause: Schema.optionalKey(Schema.Unknown),
}) {
  declare readonly run?: RunRecord;

  static fromCamelRunError(error: CamelRunError): CamelRunFailure {
    return new CamelRunFailure({
      message: error.message, code: error.code, status: error.status, run: error.run, cause: error.cause,
    });
  }

  toCamelRunError(): CamelRunError {
    return new CamelRunError(this.message, { code: this.code, status: this.status, run: this.run, cause: this.cause });
  }
}

export function runCamelRun<A>(
  effect: Effect.Effect<A, CamelRunFailure>,
  toRejection: (error: CamelRunFailure) => unknown = (error) => error.toCamelRunError(),
): Promise<A> {
  return Effect.runPromise(Effect.mapError(effect, toRejection));
}
