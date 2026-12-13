/**
 * Redaction of what a page logs and sends before the model sees it (`browser_console`, `browser_network`): known
 * credential values verbatim, secret-named headers, credential-looking query values, and common token shapes.
 */
import { redactUrl } from "../lib/redact.ts";

const SECRET_HEADER_RE = /^(authorization|proxy-authorization|cookie|set-cookie|x-browser-use-api-key|x-api-key|api-key|x-auth-token|x-csrf-token|x-xsrf-token)$|token|secret|session|password|apikey|api_key/i;

const TOKEN_PATTERNS: RegExp[] = [
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, // JWT
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(sk|pk|rk)_(live|test)_[A-Za-z0-9]{8,}\b/g, // Stripe-style keys
  /\bsk-[A-Za-z0-9_-]{16,}\b/g, // OpenAI-style keys
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, // GitHub tokens
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key ids
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, // Slack tokens
];

export const REDACTED = "***";

export class Redactor {
  private readonly secrets: string[];
  constructor(secrets: string[]) {
    // Longest first, so a value containing another is replaced whole.
    this.secrets = [...new Set(secrets.filter((s) => s.length >= 4))].sort((a, b) => b.length - a.length);
  }

  knownSecrets(input: string): string {
    let out = input;
    for (const s of this.secrets) if (out.includes(s)) out = out.split(s).join(REDACTED);
    return out;
  }

  text(input: string): string {
    let out = this.knownSecrets(input);
    for (const re of TOKEN_PATTERNS) out = out.replace(re, (m) => (/^(Bearer|Basic)\s/i.test(m) ? `${m.split(/\s+/)[0]} ${REDACTED}` : REDACTED));
    return out;
  }

  url(input: string): string {
    const masked = redactUrl(input);
    return this.text(typeof masked === "string" ? masked : REDACTED);
  }

  headers(headers: Record<string, unknown> | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers ?? {})) out[k] = SECRET_HEADER_RE.test(k) ? REDACTED : this.text(String(v));
    return out;
  }
}
