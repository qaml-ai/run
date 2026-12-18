/** AWS web identity uses the deployment's ES256 issuer and rotation slots. Only the TenantDO
 * exchanges tokens. No AWS key material is written to storage or returned through the public API. */
import type { AwsCredentials } from "../compat/agentcore/sigv4.ts";
import { fetchChecked, singleFlight } from "../lib/reliable.ts";
import { ApiError, type Env } from "../types.ts";
import { signAwsIdentity, usableWagJwks } from "../wag-issuer.ts";
import { issuerFor, WagNotConfiguredError, type WagIssuerStore } from "./wag.ts";

export interface AwsRole {
  arn: string;
  issuer: string;
}

export async function newAwsRole(env: Env, tenant: WagIssuerStore, arn: string): Promise<AwsRole> {
  let issuer: string;
  try {
    issuer = await issuerFor(env, tenant);
  } catch (error) {
    if (!(error instanceof WagNotConfiguredError)) throw error;
    throw new ApiError(503, "wag_unavailable", "AWS roles require a configured workload issuer");
  }
  const url = new URL(issuer);
  if (url.protocol !== "https:" || url.port) throw new ApiError(503, "wag_unavailable", "AWS roles require an HTTPS issuer on port 443");
  await usableWagJwks(env);
  return { arn, issuer };
}

// Unlike a WAG (wimse://…/agent/…), the subject pins an immutable native credential.
// Deleting it and creating another under the same key requires a new trust condition.
export function awsOidc(role: AwsRole, id: string) {
  return { issuer: role.issuer, audience: "sts.amazonaws.com", subject: `aws:credential:${id}` };
}

type Session = Required<AwsCredentials> & { expires: number };
const REFRESH_MS = 60_000;

async function exchange(env: Env, role: AwsRole, id: string): Promise<Session> {
  const token = await signAwsIdentity(env, awsOidc(role, id));
  const body = new URLSearchParams({
    Action: "AssumeRoleWithWebIdentity", Version: "2011-06-15",
    RoleArn: role.arn, RoleSessionName: `camelrun-${id}`, DurationSeconds: "900",
    WebIdentityToken: token,
  });
  const response = await fetchChecked("https://sts.us-east-1.amazonaws.com/", {
    label: "AWS web identity", timeoutMs: 10_000, maxBytes: 64 * 1024, errorBodyBytes: 0,
    init: { method: "POST", redirect: "manual", body: body.toString(), headers: { "content-type": "application/x-www-form-urlencoded" } },
  });
  const xml = /<Credentials>([\s\S]*?)<\/Credentials>/.exec(response.text())?.[1] ?? "";
  const field = (tag: string) => new RegExp(`<${tag}>([^<\\s]+)</${tag}>`).exec(xml)?.[1];
  const accessKeyId = field("AccessKeyId");
  const secretAccessKey = field("SecretAccessKey");
  const sessionToken = field("SessionToken");
  const expires = Date.parse(field("Expiration") ?? "");
  if (!accessKeyId || !secretAccessKey || !sessionToken || !(expires > Date.now() + REFRESH_MS)) throw new Error("Invalid STS session");
  return { accessKeyId, secretAccessKey, sessionToken, expires };
}

/** One cache per TenantDO. Credential ids and role ARNs are immutable. Host policy is read
 * before every use, including hits. Hibernation loses the cache and simply renews early. */
export class AwsSessions {
  private sessions = new Map<string, Session>();
  private pending = singleFlight<string, Session>();

  async get(env: Env, role: AwsRole, id: string): Promise<Session> {
    const now = Date.now();
    const hit = this.sessions.get(id);
    if (hit && hit.expires > now + REFRESH_MS) return hit;
    return this.pending.run(id, async () => {
      for (const [key, session] of this.sessions) if (session.expires <= now + REFRESH_MS) this.sessions.delete(key);
      const fresh = await exchange(env, role, id);
      this.sessions.set(id, fresh);
      return fresh;
    });
  }
}
