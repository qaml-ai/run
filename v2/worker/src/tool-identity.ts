import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { importJWK, jwtVerify, SignJWT } from "jose";
import { ServiceUnavailableError, UnauthorizedError, toApiError, type DomainError } from "./effect/errors.ts";
import { ApiError, type AgentConfig, type Env } from "./types.ts";

export type ToolApproval = { input: string; by: { id: string }; at: number };
export type ToolCallIdentity = { runId: string; callId: string; actor?: string; approval?: ToolApproval; origin?: Record<string, unknown> };

const privateSigningKey = Schema.fromJsonString(Schema.Struct({
  kty: Schema.Literal("OKP"),
  crv: Schema.Literal("Ed25519"),
  x: Schema.String,
  d: Schema.String,
  kid: Schema.NonEmptyString,
}));
const callbackClaims = Schema.Struct({ tenant: Schema.String, agent: Schema.String, req: Schema.String, tcid: Schema.String });
const unavailable = (message: string) => new ServiceUnavailableError({ code: "tool_identity_unavailable", message });
const invalidCallback = () => new UnauthorizedError({
  code: "invalid_callback_token",
  message: "The callback token is invalid or has expired",
});

class ToolIdentityCryptoError extends Schema.TaggedError<ToolIdentityCryptoError>()("ToolIdentityCryptoError", { cause: Schema.Unknown }) {}

const sign = (operation: () => Promise<string>) =>
  Effect.tryPromise({ try: operation, catch: (cause) => new ToolIdentityCryptoError({ cause }) });

const run = <A>(effect: Effect.Effect<A, DomainError | ToolIdentityCryptoError>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.mapError((error) =>
    error._tag === "ToolIdentityCryptoError" ? error.cause : toApiError(error))));

const signingKey = Effect.fn("ToolIdentity.signingKey")(function*(env: Env) {
  if (!env.TOOL_IDENTITY_ISSUER || !env.TOOL_IDENTITY_PRIVATE_JWK) {
    return yield* unavailable("Runtime tool identity is not configured");
  }
  const { kty, crv, x, d, kid } = yield* Schema.decodeUnknownEffect(privateSigningKey)(env.TOOL_IDENTITY_PRIVATE_JWK).pipe(
    Effect.mapError(() => unavailable("Invalid runtime tool signing key")),
  );
  return { issuer: env.TOOL_IDENTITY_ISSUER.replace(/\/+$/, ""), privateKey: { kty, crv, x, d, kid }, publicKey: { kty, crv, x, kid, alg: "EdDSA", use: "sig" } };
});

export function toolIdentityKeys(env: Env) {
  return { keys: [Effect.runSync(signingKey(env).pipe(Effect.mapError(toApiError))).publicKey] };
}

const signIdentity = Effect.fn("ToolIdentity.sign")(function*(env: Env, agent: AgentConfig, audience: string, call?: ToolCallIdentity) {
  const { issuer, privateKey } = yield* signingKey(env);
  return yield* sign(async () => {
    const key = await importJWK(privateKey, "EdDSA");
    return new SignJWT({
      tenant: agent.tenantId,
      agent: agent.id,
      ...(agent.definition ? { definition: agent.definition } : {}),
      ...(agent.toolIdentity?.context ? { ctx: agent.toolIdentity.context } : {}),
      ...(call ? { req: call.runId, tcid: call.callId } : {}),
      ...(call?.actor ? { act: call.actor } : {}),
      ...(call?.approval ? { approval: call.approval } : {}),
      // A channel turn: which channel and conversation, and who wrote (`from.verified` false when nothing proves it).
      ...(call?.origin ? { origin: call.origin } : {}),
    })
      .setProtectedHeader({ alg: "EdDSA", kid: privateKey.kid, typ: "JWT" })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject(agent.toolIdentity?.subject ?? agent.id)
      .setIssuedAt()
      .setExpirationTime("2 min")
      .setJti(crypto.randomUUID())
      .sign(key);
  });
});

export function signToolIdentity(env: Env, agent: AgentConfig, audience: string, call?: ToolCallIdentity) {
  return run(signIdentity(env, agent, audience, call));
}

/** The audience of a callback token: it is good for one thing, answering one parked tool call. */
export const TOOL_CALLBACK_AUDIENCE = "camelrun:tool-callback";

export type ToolCallbackClaims = { tenant: string; agent: string; runId: string; callId: string };

/** Where a webhook tool posts its late result: `<issuer>/tool-callbacks/<callId>` (the issuer is `https://host/v2`). */
export function toolCallbackUrl(env: Env, callId: string): string {
  const { issuer } = Effect.runSync(signingKey(env).pipe(Effect.mapError(toApiError)));
  return `${issuer}/tool-callbacks/${encodeURIComponent(callId)}`;
}

/**
 * A bearer token for one tool call's callback, signed with the runtime's tool identity key (the one `/v2/.well-known/jwks.json`
 * publishes), so a tool's server can verify it came from this runtime and the runtime can verify it came back from a
 * call it made. It names the tenant, agent, run and call, and expires with the park.
 */
export function signToolCallbackToken(env: Env, agent: Pick<AgentConfig, "id" | "tenantId">, call: { runId: string; callId: string }, expiresAtMs: number) {
  return run(signCallback(env, agent, call, expiresAtMs));
}

const signCallback = Effect.fn("ToolIdentity.signCallback")(function*(
  env: Env, agent: Pick<AgentConfig, "id" | "tenantId">, call: { runId: string; callId: string }, expiresAtMs: number,
) {
  const { issuer, privateKey } = yield* signingKey(env);
  return yield* sign(async () => {
    const key = await importJWK(privateKey, "EdDSA");
    return new SignJWT({ tenant: agent.tenantId, agent: agent.id, req: call.runId, tcid: call.callId })
      .setProtectedHeader({ alg: "EdDSA", kid: privateKey.kid, typ: "JWT" })
      .setIssuer(issuer)
      .setAudience(TOOL_CALLBACK_AUDIENCE)
      .setSubject(agent.id)
      .setIssuedAt()
      .setExpirationTime(Math.floor(expiresAtMs / 1000))
      .setJti(`cb:${call.callId}`)
      .sign(key);
  });
});

const verifyCallback = Effect.fn("ToolIdentity.verifyCallback")(function*(env: Env, token: string) {
  const { issuer, publicKey } = yield* signingKey(env);
  const { payload } = yield* Effect.tryPromise({
    try: async () => {
      const key = await importJWK(publicKey, "EdDSA");
      return jwtVerify(token, key, { issuer, audience: TOOL_CALLBACK_AUDIENCE, algorithms: ["EdDSA"] });
    },
    catch: (error) => error instanceof ApiError ? new ToolIdentityCryptoError({ cause: error }) : invalidCallback(),
  });
  const { tenant, agent, req, tcid } = yield* Schema.decodeUnknownEffect(callbackClaims)(payload).pipe(
    Effect.mapError(invalidCallback),
  );
  return { tenant, agent, runId: req, callId: tcid };
});

/** Verifies a callback token's signature, issuer, audience and expiry. Throws `ApiError` 401 when it does not hold. */
export function verifyToolCallbackToken(env: Env, token: string): Promise<ToolCallbackClaims> {
  return run(verifyCallback(env, token));
}
