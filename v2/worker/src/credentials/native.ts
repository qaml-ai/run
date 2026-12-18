/**
 * Native proxied credentials (`/v2/credentials/:key`): a tenant-level, keyed resource whose value the sandbox never
 * sees. Attached to a definition or an agent (`credentials: [{ credential, env?, git? }]`), a credential becomes an
 * environment variable holding a placeholder, and the egress gateway puts the value in its place only on HTTPS
 * requests to the credential's `allowedHosts`, in the parts of the request its `inject` allows
 * (`lib/egress-secrets.ts`); the response is passed on unmodified.
 *
 * Storage (the tenant's TenantDO `compat_docs`):
 * - `v2.credential` / `crd_…`: the record. AWS roles store only ARN and issuer in place of a secret.
 *   Other credentials have a value sealed with VAULT_SECRET bound to
 *   `vault-credential:<tenant>:v2:<crd id>` (`credentialAad`). The id is minted at create and never reused, so a
 *   DELETE followed by a PUT of the same key is a new credential: VMs bound to the old one keep getting a 502.
 * - `v2.credential_key` / `<key>`: the key's claim (`ifAbsent`), naming the record id.
 * - `v2.credential_tombstone` / `crd_…`: a deleted record's hosts (no value), so a request to another host passes its
 *   placeholder on as it is rather than learning that the credential is gone.
 * - `v2.credential_audit` / `cra_…` (parent: the key): admin events (create, update, rotate, delete, attach,
 *   detach). Never a value; per-request usage goes to Analytics Engine instead (credentials/resolver.ts).
 *
 * Writes are compare-and-set on the record's `updated_at` and sealed value (`TenantDO.vaultCredentialCas`), so a
 * policy-only PUT never writes back a value the re-seal sweep replaced meanwhile (`lib/vault-reseal-sites.ts`).
 */
import {
  CREDENTIAL_KEY_RE,
  GIT_USERNAME_RE,
  MAX_EGRESS_SECRETS,
  MAX_GIT_HOSTS,
  NATIVE_CREDENTIAL_ID_RE,
  egressSecretsKey,
  isEgressPlaceholder,
  newEgressPlaceholder,
  nativeEnvNameProblem,
  type EgressSecretBinding,
} from "../lib/egress-secrets.ts";
import { hostMatches, isDenylist, normalizeHostPattern, sandboxAllowedHosts, type NetworkPolicy } from "../lib/network-policy.ts";
import { credentialHostRuleProblem } from "../lib/public-suffix.ts";
import type { getTenantStub } from "../tenant-do.ts";
import { assertScope, CREDENTIAL_SCOPES } from "../lib/scopes.ts";
import { ApiError, type AgentUpsertInput, type AuthContext, type Env } from "../types.ts";
import { awsEndpoint } from "./aws-sign.ts";
import { awsOidc, newAwsRole, type AwsRole } from "./aws-role.ts";
import { sealCredentialValue } from "./store.ts";

type TenantStub = ReturnType<typeof getTenantStub>;

export const NS_CREDENTIAL = "v2.credential";
export const NS_CREDENTIAL_KEY = "v2.credential_key";
export const NS_CREDENTIAL_TOMBSTONE = "v2.credential_tombstone";
export const NS_CREDENTIAL_AUDIT = "v2.credential_audit";

/** A native credential's value: 8 to 8192 characters. */
export const MIN_VALUE_CHARS = 8;
export const MAX_VALUE_CHARS = 8192;
/** `allowedHosts` per credential: matched linearly on every request that carries the placeholder. */
export const MAX_NATIVE_HOSTS = 100;
/** Credentials per tenant: the re-seal sweep and the list scale with it. */
export const MAX_CREDENTIALS_PER_TENANT = 1000;
const MAX_DESCRIPTION_CHARS = 1000;
const MAX_METADATA_KEYS = 16;
const CAS_ATTEMPTS = 5;

export interface NativeInject {
  header: boolean;
  query: boolean;
  body: boolean;
  basic: boolean;
}

export interface NativeCredentialRecord {
  /** Internal, immutable (`crd_…`): what bindings and the seal name. */
  id: string;
  key: string;
  /** The default sandbox variable (an attachment may rename it). */
  env_name: string;
  allowed_hosts: string[];
  inject: NativeInject;
  description: string | null;
  metadata: Record<string, string>;
  created_at: number;
  updated_at: number;
  /** When the value last changed. */
  rotated_at: number;
  /** AWS role records store no secret. The role and issuer are immutable. */
  aws?: AwsRole;
  sealed: string | null;
}

export interface NativeCtx {
  env: Env;
  tenantId: string;
  tenant: TenantStub;
}

export type AuditAction = "create" | "update" | "rotate" | "delete" | "attach" | "detach";

export interface CredentialAuditEvent {
  id: string;
  at: number;
  /** Who: the API key id, or the auth kind (admin). */
  actor: string;
  action: AuditAction;
  credential: string;
  credentialId: string;
  /** attach/detach: `agent:<key>` or `definition:<slug>`. */
  scope?: string;
  /** update/rotate: the fields that changed (names only). */
  fields?: string[];
  /** attach/detach: the sandbox variable. */
  env?: string;
}

const invalid = (message: string) => new ApiError(400, "invalid_request", message);

export function parseCredentialPageParams(opts: { limit?: number | string; cursor?: string }): { limit: number; after?: string } {
  let limit: number;
  if (opts.limit === undefined) {
    limit = 50;
  } else if (typeof opts.limit === "string") {
    if (!/^\d{1,4}$/.test(opts.limit)) throw invalid("limit must be a positive integer");
    limit = Math.min(100, Math.max(1, Number(opts.limit)));
  } else {
    if (!Number.isSafeInteger(opts.limit) || opts.limit < 1) throw invalid("limit must be a positive integer");
    limit = Math.min(100, opts.limit);
  }
  if (opts.cursor !== undefined && !/^\d{1,16}:[A-Za-z0-9_-]{1,140}$/.test(opts.cursor)) {
    throw invalid("cursor is malformed");
  }
  return { limit, ...(opts.cursor ? { after: opts.cursor } : {}) };
}

function randomAlnum(n: number): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  let out = "";
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

export function newCredentialId(): string {
  return `crd_${randomAlnum(24)}`;
}

export function actorOf(auth: Pick<AuthContext, "kind" | "keyId">): string {
  return auth.keyId ? `${auth.kind === "oauth" ? "oauth" : "key"}:${auth.keyId}` : auth.kind;
}

/** A key from the URL: `^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`. */
export function parseCredentialKey(raw: string | undefined): string {
  const key = (raw ?? "").trim();
  if (!CREDENTIAL_KEY_RE.test(key)) throw invalid("A credential key is 1 to 128 letters, digits, '_' and '-', starting with a letter or digit");
  return key;
}

/**
 * `allowedHosts`: 1 to 100 host names (`*.example.com` for subdomains). No scheme, port, path, IP address, internal
 * name, public suffix, or wildcard over one (`lib/public-suffix.ts`). Unrestricted credentials do not exist natively.
 */
export function parseAllowedHosts(raw: unknown, field = "allowedHosts"): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_NATIVE_HOSTS) {
    throw invalid(`\`${field}\` must hold 1 to ${MAX_NATIVE_HOSTS} host names (a native credential always names where its value may go)`);
  }
  const out = new Set<string>();
  for (const h of raw) {
    const host = normalizeHostPattern(h);
    if (!host) throw invalid(`\`${field}\`: '${String(h).slice(0, 100)}' is not a host name (use 'api.example.com' or '*.example.com'; no scheme, port, path or IP address)`);
    const problem = credentialHostRuleProblem(host);
    if (problem) throw invalid(`\`${field}\`: '${host}' ${problem}`);
    out.add(host);
  }
  return [...out].sort();
}

/** `inject`: a nonempty subset of header, query, body, basic. Default `["header"]`. */
export function parseInject(raw: unknown): NativeInject {
  if (raw === undefined) return { header: true, query: false, body: false, basic: false };
  const allowed = ["header", "query", "body", "basic"];
  if (!Array.isArray(raw) || raw.length === 0 || raw.some((v) => typeof v !== "string" || !allowed.includes(v))) {
    throw invalid("`inject` must be a nonempty array of 'header', 'query', 'body' and 'basic'");
  }
  return { header: raw.includes("header"), query: raw.includes("query"), body: raw.includes("body"), basic: raw.includes("basic") };
}

export function injectList(i: NativeInject): string[] {
  return (["header", "query", "body", "basic"] as const).filter((k) => i[k]);
}

function parseValue(raw: unknown): string {
  if (typeof raw !== "string" || raw.length < MIN_VALUE_CHARS || raw.length > MAX_VALUE_CHARS || /[\r\n\0]/.test(raw)) {
    throw invalid(`\`value\` must be a string of ${MIN_VALUE_CHARS} to ${MAX_VALUE_CHARS} characters without line breaks or NUL`);
  }
  return raw;
}

function parseEnvName(raw: unknown, field: string): string {
  const problem = nativeEnvNameProblem(raw);
  if (problem) throw invalid(`\`${field}\` ${problem}`);
  return raw as string;
}

function parseMetadata(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw invalid("`metadata` must be an object of strings");
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_METADATA_KEYS) throw invalid(`\`metadata\` holds at most ${MAX_METADATA_KEYS} keys`);
  for (const [k, v] of entries) {
    if (typeof v !== "string" || k.length > 64 || v.length > 512) throw invalid("`metadata` keys are up to 64 characters and values strings of up to 512");
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

export interface CredentialPutInput {
  awsRoleArn?: string;
  value?: string;
  envName?: string;
  allowedHosts?: string[];
  inject?: NativeInject;
  description?: string | null;
  metadata?: Record<string, string>;
}

/** The body of `PUT /v2/credentials/:key`. Unknown fields are refused (a typo must not drop a policy). */
export function parseCredentialPut(body: Record<string, unknown>): CredentialPutInput {
  const known = new Set(["value", "awsRoleArn", "envName", "allowedHosts", "inject", "description", "metadata"]);
  for (const k of Object.keys(body)) if (!known.has(k)) throw invalid(`\`${k.slice(0, 64)}\` is not a credential field`);
  const out: CredentialPutInput = {};
  if (body.awsRoleArn !== undefined) {
    const arn = body.awsRoleArn;
    if (typeof arn !== "string" || arn.length > 2048 || !/^arn:aws:iam::[0-9]{12}:role\/(?:[A-Za-z0-9+=,.@_-]+\/)*[A-Za-z0-9+=,.@_-]{1,64}$/.test(arn)) {
      throw invalid("awsRoleArn must be an AWS IAM role ARN");
    }
    out.awsRoleArn = arn;
  }
  if (body.value !== undefined) out.value = parseValue(body.value);
  if (body.envName !== undefined) out.envName = parseEnvName(body.envName, "envName");
  if (body.allowedHosts !== undefined) out.allowedHosts = parseAllowedHosts(body.allowedHosts);
  if (body.inject !== undefined) out.inject = parseInject(body.inject);
  if (body.description !== undefined) {
    if (body.description !== null && (typeof body.description !== "string" || body.description.length > MAX_DESCRIPTION_CHARS)) {
      throw invalid(`\`description\` must be a string of at most ${MAX_DESCRIPTION_CHARS} characters, or null`);
    }
    out.description = body.description as string | null;
  }
  if (body.metadata !== undefined) out.metadata = parseMetadata(body.metadata);
  return out;
}

/** A credential as every read shows it: never the value, the sealed value or a placeholder. */
export function renderCredential(c: NativeCredentialRecord): Record<string, unknown> {
  return {
    key: c.key,
    id: c.id,
    envName: c.env_name,
    allowedHosts: c.allowed_hosts,
    inject: injectList(c.inject),
    ...(c.aws && { awsRoleArn: c.aws.arn, awsOidc: awsOidc(c.aws, c.id) }),
    description: c.description,
    metadata: c.metadata,
    createdAt: c.created_at,
    updatedAt: c.updated_at,
    rotatedAt: c.rotated_at,
  };
}

/** The current record of `key`, or null. */
export async function findCredential(ctx: NativeCtx, key: string): Promise<NativeCredentialRecord | null> {
  const claim = await ctx.tenant.compatGet(NS_CREDENTIAL_KEY, key);
  const id = claim && typeof claim.credential_id === "string" ? claim.credential_id : null;
  if (!id) return null;
  const doc = await ctx.tenant.compatGet(NS_CREDENTIAL, id);
  const rec = (doc?.credential ?? null) as NativeCredentialRecord | null;
  return rec && rec.key === key ? rec : null;
}

export async function getCredential(ctx: NativeCtx, key: string): Promise<NativeCredentialRecord> {
  const rec = await findCredential(ctx, key);
  if (!rec) throw new ApiError(404, "credential_not_found", `Credential '${key}' not found`);
  return rec;
}

/** Records of several keys (null where absent), in order. Two reads, whatever the number. */
export async function findCredentials(ctx: NativeCtx, keys: string[]): Promise<Array<NativeCredentialRecord | null>> {
  if (keys.length === 0) return [];
  const claims = await ctx.tenant.compatGetMany(NS_CREDENTIAL_KEY, keys);
  const ids = claims.map((c) => (c && typeof c.credential_id === "string" ? c.credential_id : null));
  const present = ids.filter((id): id is string => id !== null);
  const docs = present.length ? await ctx.tenant.compatGetMany(NS_CREDENTIAL, present) : [];
  const byId = new Map<string, NativeCredentialRecord>();
  present.forEach((id, i) => {
    const rec = (docs[i]?.credential ?? null) as NativeCredentialRecord | null;
    if (rec) byId.set(id, rec);
  });
  return keys.map((key, i) => {
    const rec = ids[i] ? byId.get(ids[i]!) ?? null : null;
    return rec && rec.key === key ? rec : null;
  });
}

export async function listCredentials(ctx: NativeCtx, opts: { limit: number; after?: string }): Promise<{ credentials: NativeCredentialRecord[]; next: string | null }> {
  const page = await ctx.tenant.compatList(NS_CREDENTIAL, { limit: opts.limit, after: opts.after, order: "asc" });
  return { credentials: page.docs.map((d) => d.credential as NativeCredentialRecord), next: page.next };
}

async function countCredentials(ctx: NativeCtx): Promise<number> {
  let n = 0;
  let after: string | undefined;
  for (let i = 0; i < 20; i++) {
    const page = await ctx.tenant.compatList(NS_CREDENTIAL_KEY, { limit: 100, after, order: "asc" });
    n += page.docs.length;
    if (!page.next) break;
    after = page.next;
  }
  return n;
}

/** Appends an admin event (never a value). */
export async function recordAudit(ctx: NativeCtx, event: Omit<CredentialAuditEvent, "id" | "at">): Promise<void> {
  const id = `cra_${randomAlnum(20)}`;
  await ctx.tenant.compatPut(NS_CREDENTIAL_AUDIT, id, { event: { id, at: Date.now(), ...event } }, event.credential);
}

export async function listAudit(ctx: NativeCtx, key: string, opts: { limit: number; after?: string }): Promise<{ events: CredentialAuditEvent[]; next: string | null }> {
  const page = await ctx.tenant.compatList(NS_CREDENTIAL_AUDIT, { parent: key, limit: opts.limit, after: opts.after, order: "desc" });
  return { events: page.docs.map((d) => d.event as CredentialAuditEvent), next: page.next };
}

interface CasTenant {
  vaultCredentialCas(ns: string, id: string, expectedUpdatedAt: number, credential: Record<string, unknown>, parent: string | null, expectedSealed?: Array<string | null>): Promise<boolean>;
}

/** CAS through the TenantDO; an object on code from before native credentials refuses the namespace (503, retry). */
async function cas(ctx: NativeCtx, expected: NativeCredentialRecord, next: NativeCredentialRecord): Promise<boolean> {
  try {
    return await (ctx.tenant as unknown as CasTenant).vaultCredentialCas(NS_CREDENTIAL, expected.id, expected.updated_at, next as unknown as Record<string, unknown>, null, [expected.sealed, null, null]);
  } catch (err) {
    if (err instanceof Error && /not a vault credential namespace/.test(err.message)) {
      throw credentialsUnconfirmed("The account's object");
    }
    throw err;
  }
}

/**
 * Creates or updates `key`. A new key needs `value` or `awsRoleArn`, `envName` and `allowedHosts`; an existing one changes only what
 * the body names (`value` rotates). Returns the record and what changed.
 */
export async function putCredential(
  ctx: NativeCtx,
  key: string,
  input: CredentialPutInput,
  actor: string,
  opts: { createOnly?: boolean; oauth?: boolean } = {},
): Promise<{ record: NativeCredentialRecord; created: boolean }> {
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    const existing = await findCredential(ctx, key);
    if (existing && opts.createOnly) throw new ApiError(409, "credential_exists", `Credential '${key}' already exists`);
    if (existing && input.awsRoleArn !== undefined && input.awsRoleArn !== existing.aws?.arn) {
      throw invalid("Cannot change credential kind or AWS role. Create a new credential");
    }
    if (existing?.aws || input.awsRoleArn) {
      if (input.value !== undefined || input.inject !== undefined) throw invalid("AWS roles cannot have value or inject");
      if (input.allowedHosts?.some(h => !awsEndpoint(h))) {
        throw invalid("AWS roles require exact CloudTrail, GuardDuty, CloudWatch (monitoring) or S3 API hosts");
      }
    }
    if (!existing) {
      if (input.value === undefined && !input.awsRoleArn) throw new ApiError(400, "credential_value_required", `Credential '${key}' does not exist: a new credential needs \`value\` or \`awsRoleArn\``);
      if (input.envName === undefined) throw invalid("A new credential needs `envName` (the sandbox variable that holds its placeholder)");
      if (input.allowedHosts === undefined) throw invalid("A new credential needs `allowedHosts` (where its value may go)");
      if ((await countCredentials(ctx)) >= MAX_CREDENTIALS_PER_TENANT) {
        throw new ApiError(409, "credential_limit", `An account holds at most ${MAX_CREDENTIALS_PER_TENANT} credentials`);
      }
      const id = newCredentialId();
      const now = Date.now();
      const record: NativeCredentialRecord = {
        id,
        key,
        env_name: input.envName,
        allowed_hosts: input.allowedHosts,
        inject: input.awsRoleArn ? { header: false, query: false, body: false, basic: false } : input.inject ?? parseInject(undefined),
        description: input.description ?? null,
        metadata: input.metadata ?? {},
        created_at: now,
        updated_at: now,
        rotated_at: now,
        ...(input.awsRoleArn
          ? { aws: await newAwsRole(ctx.env, ctx.tenant, input.awsRoleArn), sealed: null }
          : { sealed: await sealCredentialValue(ctx.env, ctx.tenantId, "v2", id, input.value!) }),
      };
      // The key's claim and the record in one transaction (a claim left without its record is taken over).
      const created = await atomic(() => (ctx.tenant as unknown as AtomicTenant).nativeCredentialCreate(key, record as unknown as Record<string, unknown> & { id: string }));
      if (!created) continue; // Another create won the key: read it and update instead.
      await recordAudit(ctx, { actor, action: "create", credential: key, credentialId: id });
      return { record, created: true };
    }
    const fields: string[] = [];
    const next: NativeCredentialRecord = { ...existing, updated_at: Math.max(Date.now(), existing.updated_at + 1) };
    if (input.envName !== undefined && input.envName !== existing.env_name) (next.env_name = input.envName, fields.push("envName"));
    if (input.allowedHosts !== undefined && input.allowedHosts.join(",") !== existing.allowed_hosts.join(",")) (next.allowed_hosts = input.allowedHosts, fields.push("allowedHosts"));
    if (input.inject !== undefined && injectList(input.inject).join(",") !== injectList(existing.inject).join(",")) (next.inject = input.inject, fields.push("inject"));
    if (input.description !== undefined && input.description !== existing.description) (next.description = input.description, fields.push("description"));
    if (input.metadata !== undefined && JSON.stringify(input.metadata) !== JSON.stringify(existing.metadata)) (next.metadata = input.metadata, fields.push("metadata"));
    if (input.value !== undefined) {
      next.sealed = await sealCredentialValue(ctx.env, ctx.tenantId, "v2", existing.id, input.value);
      next.rotated_at = next.updated_at;
      fields.push("value");
    }
    // A connected app can rotate but may not redirect the existing value to a new destination or location.
    if (opts.oauth && input.value === undefined && (fields.includes("allowedHosts") || fields.includes("inject"))) {
      if (existing.aws) throw invalid("Changing AWS allowedHosts requires a tenant API key");
      throw invalid("Changing allowedHosts or inject over OAuth requires a replacement value");
    }
    if (fields.length === 0) return { record: existing, created: false };
    if (await cas(ctx, existing, next)) {
      await recordAudit(ctx, { actor, action: input.value !== undefined ? "rotate" : "update", credential: key, credentialId: existing.id, fields });
      return { record: next, created: false };
    }
  }
  throw new ApiError(409, "credential_changed", `Credential '${key}' changed while it was being written; retry`);
}

/**
 * Deletes `key`: the record goes, its hosts stay as a tombstone (no value), the key is free for a new credential. One
 * transaction, and only while the key still names the record read here (a concurrent re-create is never orphaned).
 */
export async function deleteCredential(ctx: NativeCtx, key: string, actor: string): Promise<void> {
  const rec = await getCredential(ctx, key);
  const tombstone = { id: rec.id, key, allowed_hosts: rec.allowed_hosts, deleted_at: Date.now() };
  const deleted = await atomic(() => (ctx.tenant as unknown as AtomicTenant).nativeCredentialDelete(key, rec.id, tombstone));
  if (!deleted) throw new ApiError(409, "credential_changed", `Credential '${key}' changed while it was being deleted; retry`);
  await recordAudit(ctx, { actor, action: "delete", credential: key, credentialId: rec.id });
}

interface AtomicTenant {
  nativeCredentialCreate(key: string, record: Record<string, unknown> & { id: string }): Promise<boolean>;
  nativeCredentialDelete(key: string, id: string, tombstone: Record<string, unknown>): Promise<boolean>;
}

/** A TenantDO on code from before these methods does not have them: 503, retry (never a non-atomic fallback). */
async function atomic(fn: () => Promise<boolean>): Promise<boolean> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof Error && /nativeCredential(Create|Delete)|does not (exist|implement)|not a function|no such method/i.test(err.message)) {
      throw credentialsUnconfirmed("The account's object");
    }
    throw err;
  }
}

// ---- Attachments ----

/** One attachment as written on a definition or an agent (`credentials: [...]`). */
export interface CredentialAttachment {
  /** The credential key; null removes an inherited variable (`env` required). */
  credential: string | null;
  /** The sandbox variable (default: the credential's `envName`). */
  env?: string;
  /** A git credential helper for the credential's exact hosts (turns on Basic substitution for this binding). */
  git?: { username: string };
}

/** Validates an attachment list (null or [] clears). A variable named twice in one list is a 400. */
export function normalizeCredentialAttachments(raw: unknown, field = "credentials"): CredentialAttachment[] | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || raw.length > MAX_EGRESS_SECRETS) throw invalid(`\`${field}\` must be an array of at most ${MAX_EGRESS_SECRETS} attachments`);
  if (raw.length === 0) return null;
  const out: CredentialAttachment[] = [];
  const envs = new Set<string>();
  const keysWithoutEnv = new Set<string>();
  raw.forEach((a, i) => {
    const at = `${field}[${i}]`;
    if (typeof a === "string") a = { credential: a };
    if (!a || typeof a !== "object" || Array.isArray(a)) throw invalid(`\`${at}\` must be { credential, env?, git? }`);
    const r = a as Record<string, unknown>;
    for (const k of Object.keys(r)) if (!["credential", "env", "git"].includes(k)) throw invalid(`\`${at}.${k.slice(0, 64)}\` is not an attachment field`);
    if (r.credential !== null && (typeof r.credential !== "string" || !CREDENTIAL_KEY_RE.test(r.credential))) throw invalid(`\`${at}.credential\` must be a credential key or null`);
    const env = r.env === undefined ? undefined : parseEnvName(r.env, `${at}.env`);
    if (r.credential === null && env === undefined) throw invalid(`\`${at}\`: { credential: null } removes an inherited variable and needs \`env\``);
    let git: CredentialAttachment["git"];
    if (r.git !== undefined) {
      const g = r.git as Record<string, unknown> | null;
      if (r.credential === null) throw invalid(`\`${at}.git\` needs a credential`);
      if (!g || typeof g !== "object" || Array.isArray(g) || Object.keys(g).some((k) => k !== "username")) throw invalid(`\`${at}.git\` must be { username }`);
      if (typeof g.username !== "string" || !GIT_USERNAME_RE.test(g.username)) throw invalid(`\`${at}.git.username\` must be 1 to 64 letters, digits and . _ @ + -`);
      git = { username: g.username };
    }
    if (env !== undefined) {
      if (envs.has(env)) throw invalid(`\`${field}\` names variable '${env}' twice`);
      envs.add(env);
    } else {
      if (keysWithoutEnv.has(r.credential as string)) throw invalid(`\`${field}\` attaches '${String(r.credential)}' twice under its default variable`);
      keysWithoutEnv.add(r.credential as string);
    }
    out.push({ credential: r.credential as string | null, ...(env !== undefined ? { env } : {}), ...(git ? { git } : {}) });
  });
  return out;
}

/** What one resolved variable binds. */
interface ResolvedEntry {
  env: string;
  record: NativeCredentialRecord;
  git?: { username: string };
}

/**
 * True when the network policy lets the sandbox reach at least one host `rule` names. Under a denylist that is every
 * rule but an exact host the list blocks, or a wildcard a blocked wildcard covers (`*.a.example.com` under
 * `*.example.com`).
 */
export function credentialHostReachable(rule: string, network: NetworkPolicy | null | undefined): boolean {
  if (!network) return true;
  if (isDenylist(network)) {
    const blocked = network.blockedHosts.map((h) => h.toLowerCase());
    if (!rule.startsWith("*.")) return !hostMatches(rule, blocked);
    const suffix = rule.slice(1);
    return !blocked.some((p) => p.startsWith("*.") && suffix.endsWith(p.slice(1)));
  }
  const allowed = sandboxAllowedHosts(network);
  if (!rule.startsWith("*.")) {
    return allowed.some((p) => (p.startsWith("*.") ? rule.endsWith(p.slice(1)) && rule.length > p.length - 1 : p === rule));
  }
  const suffix = rule.slice(1); // ".example.com"
  return allowed.some((p) => (p.startsWith("*.") ? p.endsWith(suffix) || suffix.endsWith(p.slice(1)) : p.endsWith(suffix) && p.length > suffix.length));
}

/**
 * The native bindings of an agent: the definition's attachments, then the agent's over them by variable name (an
 * agent's `{ env, credential: null }` removes an inherited one). Unknown keys are `404 credential_not_found`; under an
 * allowlist a credential none of whose hosts the sandbox can reach is `400 credential_hosts_unreachable`; a variable
 * also in `sandbox.env` is `400 credential_env_conflict`. A variable bound before to the same record (and git helper)
 * keeps its placeholder, so the VM is reused.
 */
export async function resolveNativeBindings(
  ctx: NativeCtx,
  lists: { definition?: CredentialAttachment[] | null; agent?: CredentialAttachment[] | null },
  opts: { network?: NetworkPolicy | null; sandboxEnv?: Record<string, string> | null; previous?: readonly EgressSecretBinding[] },
): Promise<EgressSecretBinding[]> {
  const all = [...(lists.definition ?? []), ...(lists.agent ?? [])];
  const keys = [...new Set(all.map((a) => a.credential).filter((k): k is string => k !== null))];
  const records = await findCredentials(ctx, keys);
  const byKey = new Map<string, NativeCredentialRecord>();
  keys.forEach((k, i) => {
    if (!records[i]) throw new ApiError(404, "credential_not_found", `Credential '${k}' not found`);
    byKey.set(k, records[i]!);
  });
  const merged = new Map<string, ResolvedEntry | null>();
  for (const list of [lists.definition ?? [], lists.agent ?? []]) {
    const seen = new Set<string>();
    for (const a of list) {
      const rec = a.credential === null ? null : byKey.get(a.credential)!;
      const env = a.env ?? rec!.env_name;
      if (seen.has(env)) throw invalid(`\`credentials\` names variable '${env}' twice`);
      seen.add(env);
      merged.set(env, rec ? { env, record: rec, ...(a.git ? { git: a.git } : {}) } : null);
    }
  }
  const entries = [...merged.values()].filter((e): e is ResolvedEntry => e !== null);
  if (entries.length > MAX_EGRESS_SECRETS) throw invalid(`An agent binds at most ${MAX_EGRESS_SECRETS} credentials (these are ${entries.length})`);
  const prev = new Map((opts.previous ?? []).filter((b) => b.facade === "v2").map((b) => [b.name, b]));
  const out: EgressSecretBinding[] = [];
  for (const e of entries) {
    if (opts.sandboxEnv && Object.hasOwn(opts.sandboxEnv, e.env)) {
      throw new ApiError(400, "credential_env_conflict", `Variable '${e.env}' is both a credential and in \`sandbox.env\``);
    }
    if (!e.record.allowed_hosts.some((h) => credentialHostReachable(h, opts.network))) {
      throw new ApiError(400, "credential_hosts_unreachable", `Credential '${e.record.key}': none of its allowedHosts is reachable under the agent's network policy (add one to network.allowedHosts)`);
    }
    let git: EgressSecretBinding["git"];
    if (e.git) {
      if (e.record.aws) throw invalid("An AWS role cannot be a git credential");
      const hosts = e.record.allowed_hosts.filter((h) => !h.startsWith("*.")).filter((h) => credentialHostReachable(h, opts.network));
      if (hosts.length === 0 || hosts.length > MAX_GIT_HOSTS) {
        throw new ApiError(400, "credential_git_hosts", `Credential '${e.record.key}': a git helper needs 1 to ${MAX_GIT_HOSTS} exact (non-wildcard) reachable allowedHosts (it has ${hosts.length})`);
      }
      git = { username: e.git.username, hosts: [...hosts].sort() };
    }
    const before = prev.get(e.env);
    const keep = before && before.credentialId === e.record.id && JSON.stringify(before.git ?? null) === JSON.stringify(git ?? null) && isEgressPlaceholder(before.placeholder);
    out.push({
      name: e.env,
      placeholder: keep ? before!.placeholder : newEgressPlaceholder(),
      facade: "v2",
      credentialId: e.record.id,
      key: e.record.key,
      ...(git ? { git } : {}),
    });
  }
  for (const b of out) if (!NATIVE_CREDENTIAL_ID_RE.test(b.credentialId)) throw new Error("malformed native credential id");
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** The attach/detach events between two bindings sets (by variable and record). */
export function attachmentChanges(before: readonly EgressSecretBinding[], after: readonly EgressSecretBinding[]): Array<{ action: "attach" | "detach"; binding: EgressSecretBinding }> {
  const id = (b: EgressSecretBinding) => `${b.name}\n${b.credentialId}`;
  const a = new Set(after.filter((b) => b.facade === "v2").map(id));
  const p = new Set(before.filter((b) => b.facade === "v2").map(id));
  return [
    ...before.filter((b) => b.facade === "v2" && !a.has(id(b))).map((binding) => ({ action: "detach" as const, binding })),
    ...after.filter((b) => b.facade === "v2" && !p.has(id(b))).map((binding) => ({ action: "attach" as const, binding })),
  ];
}

/**
 * A delegated child's bindings (pi `delegate`, swarm workers): an inline child (no definition) inherits its parent's;
 * a definition child gets its definition's native credentials and its parent's session (facade) bindings, which
 * belong to the whole session. A child named for a definition that is gone gets no native credentials (never its
 * parent's as if it were inline). The child's AgentDO gives each its own placeholder (`egressSecretsRebind`).
 *
 * The parent's own GitHub repositories (`parentRepoIds`, its `githubRepos` ids: `kind: "github"` bindings that look
 * like session bindings) are the parent's credentials, never a definition child's. An inline child, which works in
 * the parent's clones, keeps them without `ghEnv` (GH_TOKEN/GITHUB_TOKEN stays with the token's owner, and the child
 * can attach repos of its own, whose first token takes `ghEnv`: lib/github-repos.ts).
 *
 * A definition child keeps `kind: "github"` session bindings only when the parent is a CMA session
 * (`keepSessionGitHub`: its `delegateRoster`): elsewhere such a binding is some ancestor's `githubRepos` (an inline
 * child that inherited its parent's repos, then started a swarm or workflow worker, no longer knows their ids).
 */
export async function childEgressSecrets(
  ctx: NativeCtx,
  parent: readonly EgressSecretBinding[] | undefined,
  definition: { credentials?: unknown } | null | undefined,
  network: NetworkPolicy | null | undefined,
  sandboxEnv?: Record<string, string> | null,
  parentRepoIds: readonly string[] = [],
  keepSessionGitHub = false,
): Promise<EgressSecretBinding[] | null> {
  const owned = new Set(parentRepoIds);
  const isParentRepo = (b: EgressSecretBinding) => b.kind === "github" && owned.has(b.credentialId);
  if (!definition) {
    const inherited = (parent ?? []).map((b) => {
      if (!isParentRepo(b) || !b.ghEnv) return b;
      const { ghEnv: _gh, ...plain } = b;
      return plain;
    });
    if (sandboxEnv) {
      const clash = inherited.find((b) => Object.hasOwn(sandboxEnv, b.name));
      if (clash) throw new ApiError(400, "credential_env_conflict", `Variable '${clash.name}' is both a credential and in \`sandbox.env\``);
    }
    return inherited.length ? inherited : null;
  }
  const own = normalizeCredentialAttachments(definition.credentials, "definition.credentials");
  const native = own ? await resolveNativeBindings(ctx, { definition: own }, { network, sandboxEnv: sandboxEnv ?? null }) : [];
  const facade = (parent ?? []).filter(
    (b) => b.facade !== "v2" && !isParentRepo(b) && (keepSessionGitHub || b.kind !== "github") && !native.some((n) => n.name === b.name),
  );
  const all = combineBindings(facade, native);
  return all.length ? all : null;
}

/**
 * Facade (session vault) bindings beside native ones: a variable bound by both is `400 credential_env_conflict`, and
 * an agent binds at most `MAX_EGRESS_SECRETS`. Sorted by name.
 */
export function combineBindings(base: readonly EgressSecretBinding[], native: readonly EgressSecretBinding[]): EgressSecretBinding[] {
  const taken = new Set(base.map((b) => b.name));
  const clash = native.find((b) => taken.has(b.name));
  if (clash) throw new ApiError(400, "credential_env_conflict", `Variable '${clash.name}' is bound twice (a session vault credential and a native credential)`);
  const combined = [...base, ...native];
  if (combined.length > MAX_EGRESS_SECRETS) throw invalid(`An agent binds at most ${MAX_EGRESS_SECRETS} credentials (these are ${combined.length})`);
  return combined.sort((a, b) => a.name.localeCompare(b.name));
}

/** True when `list` attaches at least one credential (a `{ credential: null }` removal does not). */
export function attachesCredential(list: readonly CredentialAttachment[] | null | undefined): boolean {
  return Boolean(list?.some((a) => a.credential !== null));
}

export function referencesMcpCredential(input: AgentUpsertInput): boolean {
  return Boolean(input.mcpServers?.some(s => s?.auth?.type === "credential"));
}

/** OAuth read is metadata only. Keep the existing API-key attachment grant. */
export function assertCredentialConfig(auth: AuthContext, input: AgentUpsertInput, definition?: string): void {
  if (input.credentials === undefined && !referencesMcpCredential(input)) return;
  if (auth.kind === "oauth") {
    assertScope(auth, "credential:write", definition
      ? `Definition '${definition}' attaches credentials: request credential:write`
      : "OAuth sessions cannot manage native credentials without credential:write");
  } else {
    assertScope(auth, CREDENTIAL_SCOPES);
  }
}

/** The 503 of an object on code from before native credentials: retry once the rollout is through. */
export function credentialsUnconfirmed(what = "The agent's object"): ApiError {
  return new ApiError(503, "sandbox_policy_unconfirmed", `${what} runs code from before native credentials; refused rather than run without them. Retry: a rollout may be in progress`);
}

/**
 * Throws 503 unless the AgentDO stored exactly the bindings and attachments it was sent. GitHub repositories' bindings
 * (`kind: "github"`) are left out of the comparison: the object owns them, following `githubRepos` (lib/github-repos.ts),
 * whatever it was sent.
 */
export function assertCredentialsConfirmed(config: { egressSecrets?: EgressSecretBinding[]; credentials?: unknown }, bindings: readonly EgressSecretBinding[] | undefined, attachments: unknown): void {
  const own = (list: readonly EgressSecretBinding[] | undefined) => (list ?? []).filter((b) => b.kind !== "github");
  const bindingsOk = bindings === undefined || egressSecretsKey(own(config.egressSecrets)) === egressSecretsKey(own(bindings));
  const want = Array.isArray(attachments) && attachments.length ? attachments : null;
  const attachmentsOk = attachments === undefined || JSON.stringify(config.credentials ?? null) === JSON.stringify(want);
  if (!bindingsOk || !attachmentsOk) {
    throw new ApiError(503, "sandbox_policy_unconfirmed", "The agent's object did not confirm its credentials; refused rather than run without them. Retry: a rollout may be in progress");
  }
}

/**
 * The bindings of an agent made from a definition outside `PUT /v2/agents/:key` (Hosted MCP's `upsert_agent`, channel
 * agents): the definition's credentials under the agent's own attachments, beside its facade bindings, as that route
 * resolves them. Undefined when neither the definition nor the agent binds a native credential (nothing to send).
 */
export async function definitionAgentBindings(
  ctx: NativeCtx,
  definitionCredentials: unknown,
  state: { egressSecrets?: EgressSecretBinding[]; credentials?: unknown; network?: NetworkPolicy | null; sandbox?: { env?: Record<string, string> } | null; githubRepos?: ReadonlyArray<{ id: string }> } | null,
  policy: { network?: NetworkPolicy | null; sandbox?: { env?: Record<string, string> } | null },
): Promise<EgressSecretBinding[] | undefined> {
  const definition = normalizeCredentialAttachments(definitionCredentials, "definition.credentials") ?? [];
  const own = normalizeCredentialAttachments(state?.credentials, "credentials");
  const hadNative = Boolean(own?.length) || Boolean(state?.egressSecrets?.some((b) => b.facade === "v2"));
  if (!attachesCredential(definition) && !hadNative) return undefined;
  const native = await resolveNativeBindings(ctx, { definition, agent: own }, {
    network: policy.network !== undefined ? policy.network : state?.network,
    sandboxEnv: (policy.sandbox !== undefined ? policy.sandbox : state?.sandbox)?.env ?? null,
    previous: state?.egressSecrets,
  });
  // The agent's own repos' bindings are its AgentDO's to keep (agent/lifecycle.ts), and counted there.
  const ownRepos = new Set((state?.githubRepos ?? []).map((r) => r.id));
  return combineBindings((state?.egressSecrets ?? []).filter((b) => b.facade !== "v2" && !(b.kind === "github" && ownRepos.has(b.credentialId))), native);
}
