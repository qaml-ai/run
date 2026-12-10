// TenantDO short-lived repository-scoped tokens (`cr_repo_...`).
// Each token is stored by SHA-256 hash only; raw tokens are returned once at mint and never persisted.
import { assertNotManuallySuspended } from "../abuse-controls.ts";
import { ApiError, type RepoTokenMode } from "../types.ts";
import { readProfileOrNull, requireProfile } from "./accounts.ts";
import type { Tenant } from "./context.ts";
import { recordOpsAuditSync } from "./ops.ts";
import { neverInitialized, scheduleJob } from "./runtime.ts";
import {
  REPO_TOKEN_DEFAULT_TTL_SECONDS,
  REPO_TOKEN_MAX_TTL_SECONDS,
  REPO_TOKEN_MIN_TTL_SECONDS,
  REPO_TOKENS_MAX_ACTIVE,
  TENANT_REPO_TOKENS_SWEEP_JOB,
  type CreateRepoTokenInput,
  type RepoTokenView,
  type RevokeRepoTokenResult,
  type TenantProfile,
  type VerifiedRepoToken,
} from "./shared.ts";

const REPO_TOKEN_MAX_LABEL_LENGTH = 128;
const REPO_TOKEN_RETAINED_REVOKED_PER_REPO = 100;
const KEY_TOUCH_THROTTLE_MS = 300_000;

type RepoTokenRow = {
  id: string;
  repo_id: string;
  mode: string;
  label: string | null;
  created_by_key_id: string | null;
  created_at: number;
  expires_at: number;
  revoked_at: number | null;
  last_used_at: number | null;
};

function mapRepoTokenRow(row: RepoTokenRow): RepoTokenView {
  return {
    id: row.id,
    repoId: row.repo_id,
    mode: row.mode as RepoTokenMode,
    label: row.label,
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    createdBy: row.created_by_key_id,
    revokedAt: row.revoked_at === null ? null : Number(row.revoked_at),
    lastUsedAt: row.last_used_at === null ? null : Number(row.last_used_at),
  };
}

function requireRepoSync(t: Tenant, repoId: string): void {
  const row = t.ctx.storage.sql
    .exec<{ id: string }>(`SELECT id FROM repos WHERE id = ?1 LIMIT 1`, repoId)
    .toArray()[0];
  if (!row) {
    throw new ApiError(404, "not_found", `Repository '${repoId}' not found`);
  }
}

export function parseRepoTokenCreateBody(body: unknown): {
  mode: RepoTokenMode;
  ttlSeconds: number;
  label: string | null;
} {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "invalid_request", "Request body must be a JSON object");
  }
  const input = body as { mode?: unknown; ttlSeconds?: unknown; label?: unknown };
  if (input.mode !== "read" && input.mode !== "write") {
    throw new ApiError(400, "invalid_request", "`mode` must be 'read' or 'write'");
  }
  let ttlSeconds = REPO_TOKEN_DEFAULT_TTL_SECONDS;
  if (input.ttlSeconds !== undefined) {
    if (
      typeof input.ttlSeconds !== "number" ||
      !Number.isInteger(input.ttlSeconds) ||
      input.ttlSeconds < REPO_TOKEN_MIN_TTL_SECONDS ||
      input.ttlSeconds > REPO_TOKEN_MAX_TTL_SECONDS
    ) {
      throw new ApiError(
        400,
        "invalid_request",
        `\`ttlSeconds\` must be an integer between ${REPO_TOKEN_MIN_TTL_SECONDS} and ${REPO_TOKEN_MAX_TTL_SECONDS}`,
      );
    }
    ttlSeconds = input.ttlSeconds;
  }
  let label: string | null = null;
  if (input.label !== undefined && input.label !== null) {
    if (typeof input.label !== "string") {
      throw new ApiError(400, "invalid_request", "`label` must be a string");
    }
    const trimmed = input.label.trim();
    if (trimmed.length > REPO_TOKEN_MAX_LABEL_LENGTH) {
      throw new ApiError(400, "invalid_request", `\`label\` must be at most ${REPO_TOKEN_MAX_LABEL_LENGTH} characters`);
    }
    if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
      throw new ApiError(400, "invalid_request", "`label` must not contain control characters");
    }
    label = trimmed || null;
  }
  return { mode: input.mode, ttlSeconds, label };
}

/** Drops expired repo tokens and bounds retained revoked metadata rows per repo. */
export function pruneExpiredRepoTokensSync(t: Tenant, now = Date.now(), repoId?: string): void {
  const sql = t.ctx.storage.sql;
  sql.exec(`DELETE FROM repo_tokens WHERE expires_at <= ?1`, now);
  if (repoId) {
    sql.exec(
      `DELETE FROM repo_tokens WHERE id IN (
         SELECT id FROM repo_tokens
         WHERE repo_id = ?1 AND revoked_at IS NOT NULL
         ORDER BY revoked_at DESC, id DESC
         LIMIT -1 OFFSET ?2
       )`,
      repoId,
      REPO_TOKEN_RETAINED_REVOKED_PER_REPO,
    );
  }
}

export async function createRepoToken(
  t: Tenant,
  input: CreateRepoTokenInput,
  now = Date.now(),
): Promise<RepoTokenView> {
  requireProfile(t);
  if (input.mode !== "read" && input.mode !== "write") {
    throw new ApiError(400, "invalid_request", "`mode` must be 'read' or 'write'");
  }
  if (
    !Number.isInteger(input.ttlSeconds) ||
    input.ttlSeconds < REPO_TOKEN_MIN_TTL_SECONDS ||
    input.ttlSeconds > REPO_TOKEN_MAX_TTL_SECONDS
  ) {
    throw new ApiError(
      400,
      "invalid_request",
      `\`ttlSeconds\` must be an integer between ${REPO_TOKEN_MIN_TTL_SECONDS} and ${REPO_TOKEN_MAX_TTL_SECONDS}`,
    );
  }

  const created = t.ctx.storage.transactionSync(() => {
    requireRepoSync(t, input.repoId);
    pruneExpiredRepoTokensSync(t, now, input.repoId);
    const activeRow = t.ctx.storage.sql
      .exec<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM repo_tokens WHERE repo_id = ?1 AND revoked_at IS NULL AND expires_at > ?2`,
        input.repoId,
        now,
      )
      .one();
    if (Number(activeRow.cnt ?? 0) >= REPO_TOKENS_MAX_ACTIVE) {
      throw new ApiError(
        409,
        "repo_token_limit",
        `Repository '${input.repoId}' already has the maximum of ${REPO_TOKENS_MAX_ACTIVE} active tokens`,
      );
    }

    const expiresAt = now + input.ttlSeconds * 1000;
    t.ctx.storage.sql.exec(
      `INSERT INTO repo_tokens (id, repo_id, token_hash, mode, label, created_by_key_id, created_at, expires_at, revoked_at, last_used_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, NULL)`,
      input.id,
      input.repoId,
      input.tokenHash,
      input.mode,
      input.label,
      input.createdByKeyId,
      now,
      expiresAt,
    );
    recordOpsAuditSync(
      t,
      [{
        action: "repo_token_minted",
        field: input.id,
        oldValue: null,
        newValue: { repoId: input.repoId, mode: input.mode, expiresAt, label: input.label },
      }],
      input.createdByKeyId ? `key:${input.createdByKeyId}` : "tenant",
      null,
      now,
    );
    return {
      id: input.id,
      repoId: input.repoId,
      mode: input.mode,
      label: input.label,
      createdAt: now,
      expiresAt,
      createdBy: input.createdByKeyId,
      revokedAt: null,
      lastUsedAt: null,
    } satisfies RepoTokenView;
  });

  if (typeof t.ctx.storage.setAlarm === "function") {
    await scheduleJob(t, TENANT_REPO_TOKENS_SWEEP_JOB, created.expiresAt);
  }
  return created;
}

export async function listRepoTokens(
  t: Tenant,
  repoId: string,
  opts?: { includeRevoked?: boolean },
  now = Date.now(),
): Promise<RepoTokenView[]> {
  requireProfile(t);
  requireRepoSync(t, repoId);
  pruneExpiredRepoTokensSync(t, now, repoId);
  const includeRevoked = opts?.includeRevoked === true;
  const rows = t.ctx.storage.sql
    .exec<RepoTokenRow>(
      `SELECT id, repo_id, mode, label, created_by_key_id, created_at, expires_at, revoked_at, last_used_at
       FROM repo_tokens
       WHERE repo_id = ?1 AND expires_at > ?2 ${includeRevoked ? "" : "AND revoked_at IS NULL"}
       ORDER BY created_at DESC, id DESC`,
      repoId,
      now,
    )
    .toArray();
  return rows.map(mapRepoTokenRow);
}

export async function revokeRepoToken(
  t: Tenant,
  repoId: string,
  tokenId: string,
  actorKeyId: string | null = null,
  now = Date.now(),
): Promise<RevokeRepoTokenResult> {
  requireProfile(t);
  return t.ctx.storage.transactionSync(() => {
    requireRepoSync(t, repoId);
    pruneExpiredRepoTokensSync(t, now, repoId);
    const row = t.ctx.storage.sql
      .exec<{ id: string; mode: string; label: string | null; revoked_at: number | null }>(
        `SELECT id, mode, label, revoked_at FROM repo_tokens WHERE id = ?1 AND repo_id = ?2 LIMIT 1`,
        tokenId,
        repoId,
      )
      .toArray()[0];
    if (!row) {
      throw new ApiError(404, "not_found", `Repository token '${tokenId}' not found`);
    }
    if (row.revoked_at !== null) {
      return {
        id: row.id,
        repoId,
        revoked: true as const,
        revokedAt: Number(row.revoked_at),
        alreadyRevoked: true,
      };
    }
    t.ctx.storage.sql.exec(
      `UPDATE repo_tokens SET revoked_at = ?1 WHERE id = ?2 AND repo_id = ?3 AND revoked_at IS NULL`,
      now,
      tokenId,
      repoId,
    );
    recordOpsAuditSync(
      t,
      [{
        action: "repo_token_revoked",
        field: tokenId,
        oldValue: { repoId, mode: row.mode, label: row.label },
        newValue: { revokedAt: now },
      }],
      actorKeyId ? `key:${actorKeyId}` : "tenant",
      null,
      now,
    );
    return {
      id: row.id,
      repoId,
      revoked: true as const,
      revokedAt: now,
      alreadyRevoked: false,
    };
  });
}

export function verifyRepoTokenSync(
  t: Tenant,
  profile: TenantProfile,
  tokenHash: string,
  now = Date.now(),
): VerifiedRepoToken | null {
  const sql = t.ctx.storage.sql;
  const row = sql
    .exec<{ id: string; repo_id: string; mode: string; expires_at: number; revoked_at: number | null; last_used_at: number | null }>(
      `SELECT id, repo_id, mode, expires_at, revoked_at, last_used_at
       FROM repo_tokens WHERE token_hash = ?1 LIMIT 1`,
      tokenHash,
    )
    .toArray()[0];
  if (!row) return null;
  if (row.revoked_at !== null) return null;
  if (Number(row.expires_at) <= now) {
    sql.exec(`DELETE FROM repo_tokens WHERE id = ?1`, row.id);
    return null;
  }
  assertNotManuallySuspended(sql);
  const repoRow = sql.exec<{ id: string }>(`SELECT id FROM repos WHERE id = ?1 LIMIT 1`, row.repo_id).toArray()[0];
  if (!repoRow) {
    sql.exec(`DELETE FROM repo_tokens WHERE id = ?1`, row.id);
    return null;
  }
  const lastTouched = t.lastKeyTouchAt?.get(row.id) ?? row.last_used_at ?? 0;
  if (now - lastTouched >= KEY_TOUCH_THROTTLE_MS) {
    t.lastKeyTouchAt?.set(row.id, now);
    const updateTouch = () => {
      try {
        sql.exec(`UPDATE repo_tokens SET last_used_at = ?1 WHERE id = ?2`, now, row.id);
      } catch {
        // Non-critical telemetry timestamp
      }
    };
    if (typeof t.ctx.waitUntil === "function") {
      t.ctx.waitUntil(Promise.resolve().then(updateTouch));
    } else {
      updateTouch();
    }
  }
  return {
    id: row.id,
    tenantId: profile.id,
    repoId: row.repo_id,
    mode: row.mode as RepoTokenMode,
  };
}

export async function verifyRepoToken(
  t: Tenant,
  tokenHash: string,
  now = Date.now(),
): Promise<VerifiedRepoToken | null> {
  if (neverInitialized(t)) return null;
  const profile = readProfileOrNull(t);
  if (!profile) return null;
  return verifyRepoTokenSync(t, profile, tokenHash, now);
}

/** Deletes all tokens belonging to `repoId` when the repository is deleted (called inside the deletion transaction). */
export function deleteRepoTokensForRepoSync(t: Tenant, repoId: string, now = Date.now()): number {
  const sql = t.ctx.storage.sql;
  const activeCount = Number(
    sql.exec<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM repo_tokens WHERE repo_id = ?1 AND revoked_at IS NULL AND expires_at > ?2`,
      repoId,
      now,
    ).one().cnt ?? 0,
  );
  sql.exec(`DELETE FROM repo_tokens WHERE repo_id = ?1`, repoId);
  if (activeCount > 0) {
    recordOpsAuditSync(
      t,
      [{ action: "repo_tokens_revoked_on_delete", field: repoId, oldValue: { activeCount }, newValue: null }],
      "tenant",
      null,
      now,
    );
  }
  return activeCount;
}

/** Alarm job: purges expired repository tokens and re-arms at the next stored expiry. */
export async function sweepExpiredRepoTokens(t: Tenant, now = Date.now()): Promise<number | null> {
  if (neverInitialized(t) || !readProfileOrNull(t)) return null;
  const sql = t.ctx.storage.sql;
  sql.exec(`DELETE FROM repo_tokens WHERE expires_at <= ?1`, now);
  const next = sql.exec<{ next_exp: number | null }>(`SELECT MIN(expires_at) AS next_exp FROM repo_tokens`).one();
  return next.next_exp === null ? null : Number(next.next_exp);
}
