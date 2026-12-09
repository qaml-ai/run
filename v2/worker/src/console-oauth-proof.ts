/**
 * Security review R2 (2026-12-08): `POST /v2/admin/console/oauth-login` hands back the account's console API key, so
 * the admin key alone must not be enough to sign in as someone. The ingress sends the provider's own proof of the
 * sign-in it just completed (Google's ID token, or the GitHub access token it was issued), and the identity is read
 * from the provider here, not from the request body:
 * - Google: the ID token's RS256 signature against Google's published keys, its issuer, our client id as audience, a
 *   recent `iat`, and `email_verified`.
 * - GitHub: `POST /applications/{GITHUB_CLIENT_ID}/token` with our app's client id and secret proves the token was issued
 *   to camelRun's own OAuth app (a token some other app obtained for the same person is refused), and names the user;
 *   then `GET /user` and `/user/emails` with the token.
 *
 * `CONSOLE_OAUTH_PROOF=required` refuses a sign-in without proof. Until then (the expand step of the rollout: the
 * ingress sends proof first), a request without proof keeps the old behavior and is logged.
 */
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from "jose";
import { ApiError, type Env } from "./types.ts";
import { fetchChecked } from "./lib/reliable.ts";

type ProofEnv = Pick<Env, "CONSOLE_OAUTH_PROOF" | "GOOGLE_CLIENT_ID" | "GOOGLE_ISSUER" | "GITHUB_API_URL" | "GITHUB_CLIENT_ID" | "GITHUB_CLIENT_SECRET">;

export type ProvenOAuthIdentity = {
  provider: "github" | "google";
  externalId: string;
  email: string | null;
  emailVerified: boolean;
  verifiedEmails: string[];
  emailVerificationUnavailable: boolean;
  login: string | null;
  name: string | null;
};

const GOOGLE_DEFAULT_ISSUER = "https://accounts.google.com";
/** A Google ID token proves a sign-in that just happened, not one from an hour ago. */
const GOOGLE_ID_TOKEN_MAX_AGE = "10 minutes";

export function consoleOAuthProofRequired(env: ProofEnv): boolean {
  return env.CONSOLE_OAUTH_PROOF === "required";
}

function refused(): ApiError {
  return new ApiError(403, "provider_proof_invalid", "The sign-in provider did not confirm this identity. Sign in again.");
}

function unavailable(provider: string): ApiError {
  return new ApiError(503, "provider_verification_unavailable", `${provider} could not confirm this sign-in right now. Retry shortly.`);
}

async function getJson(url: string, init: RequestInit, provider: string): Promise<{ status: number; body: unknown }> {
  let response: Awaited<ReturnType<typeof fetchChecked>>;
  try {
    // A provider outage (5xx, 429, a transport failure or the deadline) is retryable; any other status is an answer.
    response = await fetchChecked(url, {
      label: `console OAuth proof (${provider})`, timeoutMs: 10_000, maxBytes: 1 << 20,
      init: { ...init, redirect: "manual" }, okStatuses: (status) => status < 500 && status !== 429,
    });
  } catch {
    throw unavailable(provider);
  }
  if (response.status < 200 || response.status >= 300) return { status: response.status, body: null };
  let body: unknown = null;
  try { body = response.json(); } catch { body = null; }
  return { status: response.status, body };
}

async function verifyGoogle(env: ProofEnv, idToken: string): Promise<ProvenOAuthIdentity | null> {
  const clientId = env.GOOGLE_CLIENT_ID?.trim();
  if (!clientId) {
    if (consoleOAuthProofRequired(env)) {
      throw new ApiError(503, "console_oauth_unconfigured", "GOOGLE_CLIENT_ID is not set on the API Worker");
    }
    return null;
  }
  const issuer = (env.GOOGLE_ISSUER ?? GOOGLE_DEFAULT_ISSUER).replace(/\/+$/, "");
  const discovery = await getJson(`${issuer}/.well-known/openid-configuration`, { headers: { Accept: "application/json" } }, "Google");
  const jwksUri = (discovery.body as { jwks_uri?: unknown } | null)?.jwks_uri;
  if (discovery.status !== 200 || typeof jwksUri !== "string") throw unavailable("Google");
  const keys = await getJson(jwksUri, { headers: { Accept: "application/json" } }, "Google");
  if (keys.status !== 200 || !keys.body || typeof keys.body !== "object") throw unavailable("Google");
  let claims: Record<string, unknown>;
  try {
    const verified = await jwtVerify(idToken, createLocalJWKSet(keys.body as JSONWebKeySet), {
      issuer: [issuer, issuer.replace(/^https?:\/\//, "")],
      audience: clientId,
      algorithms: ["RS256"],
      maxTokenAge: GOOGLE_ID_TOKEN_MAX_AGE,
    });
    claims = verified.payload as Record<string, unknown>;
  } catch {
    throw refused();
  }
  if ((claims.azp !== undefined && claims.azp !== clientId) || typeof claims.sub !== "string" || !claims.sub ||
      claims.email_verified !== true || typeof claims.email !== "string" || !claims.email) {
    throw refused();
  }
  return {
    provider: "google", externalId: claims.sub, email: claims.email, emailVerified: true, verifiedEmails: [claims.email],
    emailVerificationUnavailable: false, login: claims.email, name: typeof claims.name === "string" ? claims.name : claims.email,
  };
}

async function verifyGithub(env: ProofEnv, accessToken: string): Promise<ProvenOAuthIdentity> {
  const api = (env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/+$/, "");
  const clientId = env.GITHUB_CLIENT_ID?.trim(), clientSecret = env.GITHUB_CLIENT_SECRET;
  let appUserId: number | null = null;
  if (clientId && clientSecret) {
    // The token must be one GitHub issued to our OAuth app, not any token for the same person.
    const check = await getJson(`${api}/applications/${encodeURIComponent(clientId)}/token`, {
      method: "POST",
      headers: { Authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`, Accept: "application/vnd.github+json",
        "Content-Type": "application/json", "User-Agent": "camelrun-v2-worker" },
      body: JSON.stringify({ access_token: accessToken }),
    }, "GitHub");
    const grant = check.body as { app?: { client_id?: unknown }; user?: { id?: unknown } } | null;
    if (check.status !== 200 || grant?.app?.client_id !== clientId || typeof grant.user?.id !== "number") throw refused();
    appUserId = grant.user.id;
  } else if (consoleOAuthProofRequired(env)) {
    throw new ApiError(503, "console_oauth_unconfigured", "GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET are not set on the API Worker");
  } else {
    console.warn(JSON.stringify({ event: "console_oauth_github_app_unchecked" }));
  }
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: "application/vnd.github+json", "User-Agent": "camelrun-v2-worker" };
  const user = await getJson(`${api}/user`, { headers }, "GitHub");
  const profile = user.body as { id?: unknown; login?: unknown; name?: unknown } | null;
  if (user.status !== 200 || typeof profile?.id !== "number" || typeof profile.login !== "string" || !profile.login) throw refused();
  if (appUserId !== null && appUserId !== profile.id) throw refused();
  // As at the ingress: without GitHub's email list only an existing provider identity may sign in.
  let emails: Array<{ email?: unknown; primary?: unknown; verified?: unknown }> = [];
  let emailVerificationUnavailable = false;
  try {
    const list = await getJson(`${api}/user/emails`, { headers }, "GitHub");
    if (list.status !== 200 || !Array.isArray(list.body) || list.body.some(item => !item || typeof item !== "object")) {
      throw new Error("Invalid GitHub email response");
    }
    emails = list.body as typeof emails;
  } catch {
    emailVerificationUnavailable = true;
  }
  const verifiedEmails = emails.filter(e => e.verified === true && typeof e.email === "string").map(e => e.email as string);
  const primary = emails.find(e => e.primary === true && e.verified === true && typeof e.email === "string")?.email as string | undefined;
  return {
    provider: "github", externalId: String(profile.id), email: primary ?? null, emailVerified: Boolean(primary), verifiedEmails,
    emailVerificationUnavailable, login: profile.login, name: typeof profile.name === "string" && profile.name ? profile.name : profile.login,
  };
}

/**
 * The provider-confirmed identity of an OAuth console sign-in, or null when the request carries no proof and proof is
 * not required (or, for Google, this Worker has no client id to check it against and proof is not required). A proof
 * that does not verify is always refused.
 */
export async function verifyConsoleOAuthProof(env: ProofEnv, provider: "github" | "google", proof: unknown): Promise<ProvenOAuthIdentity | null> {
  if (proof === undefined || proof === null) {
    if (consoleOAuthProofRequired(env)) {
      throw new ApiError(401, "provider_proof_required", "Console sign-in needs the provider's proof of the sign-in");
    }
    return null;
  }
  const value = proof as { googleIdToken?: unknown; githubAccessToken?: unknown };
  if (provider === "google") {
    if (typeof value.googleIdToken !== "string" || !value.googleIdToken) throw refused();
    return verifyGoogle(env, value.googleIdToken);
  }
  if (typeof value.githubAccessToken !== "string" || !value.githubAccessToken) throw refused();
  return verifyGithub(env, value.githubAccessToken);
}
