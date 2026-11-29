import { computeRawHmacHex } from "../crypto.ts";
import { ApiError, type Env } from "../types.ts";

type BlobSecrets = Pick<Env, "CAMELFS_INTERNAL_SECRET" | "VAULT_SECRET">;

/** V2-L1: never hand a container the signing key or a platform-wide capability. */
export async function deriveCamelfsBlobCapability(env: BlobSecrets, lineage: string): Promise<string> {
  const secret = env.CAMELFS_INTERNAL_SECRET?.trim() || (env.VAULT_SECRET
    ? await computeRawHmacHex("camelfs-blob-v2-key", env.VAULT_SECRET)
    : "");
  if (!secret) throw new ApiError(503, "camelfs_not_configured", "camelFS blob signing key is not configured");
  return computeRawHmacHex(`camelfs-blob-v2:${lineage}`, secret);
}

export async function verifyCamelfsBlobCapability(env: BlobSecrets, lineage: string, provided: string): Promise<boolean> {
  const expected = await deriveCamelfsBlobCapability(env, lineage);
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}
