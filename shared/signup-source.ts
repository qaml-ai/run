export interface SignupSource {
  ref?: string;
  referrer?: string;
}

const REF_RE = /^[a-z0-9][a-z0-9._/-]{0,63}$/;
const HOST_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

export function normalizeSignupSource(
  input: { ref?: unknown; from?: unknown; referrer?: unknown } | null | undefined,
  refused = false,
): SignupSource | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const rawRef = typeof input.ref === "string" ? input.ref.trim().toLowerCase() : "";
  const rawHost =
    typeof input.referrer === "string"
      ? input.referrer.trim().toLowerCase().replace(/^www\./, "")
      : typeof input.from === "string"
        ? input.from.trim().toLowerCase().replace(/^www\./, "")
        : "";
  const out: SignupSource = {};
  if (REF_RE.test(rawRef)) out.ref = rawRef;
  if (!refused && HOST_RE.test(rawHost)) out.referrer = rawHost;
  return out;
}
