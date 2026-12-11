/** The stored ciphertexts compared when updating a credential read over RPC. */
export function credentialSealedFields(c: {
  sealed?: unknown;
  oauth?: { sealed_refresh?: unknown; sealed_client_secret?: unknown } | null;
}): Array<string | null> {
  return [c.sealed, c.oauth?.sealed_refresh, c.oauth?.sealed_client_secret].map((v) =>
    typeof v === "string" ? v : null,
  );
}
