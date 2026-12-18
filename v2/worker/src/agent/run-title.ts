import { redactSecretPatterns } from "../lib/secret-patterns.ts";

// Scan a bounded prefix even for raw mail. Allow another 128 units for a bot
// credential starting at the edge of the 4096-unit window.
const LOOKAHEAD = 128;
const SCAN = 4096 + LOOKAHEAD;
const SPACE = /[\s\p{Cc}\p{Bidi_Control}]+/gu;

export function emailRunTitle(subject: unknown, body: unknown): string | null {
  // Only an empty subject permits fallback. A rejected subject stays rejected.
  if (typeof subject !== "string") return runTitle(body);
  if (subject.length <= SCAN && !subject.replace(SPACE, "")) return runTitle(body);
  return runTitle(subject);
}

// Only the customer's original string, before batching or mounting files. Drop
// suspicious prompts entirely so clipping cannot leave a credential fragment.
export function runTitle(prompt: unknown, channel?: string | null): string | null {
  if (typeof prompt !== "string") return null;
  let text = prompt.slice(0, SCAN).replace(SPACE, " ").trim();
  if (redactSecretPatterns(text) !== text ||
    /(?:password|secret|token|api[_ -]?key|authorization|private key|data:|\beyJ[\w-]+\.|xox[bapcrs]-|xapp-|\d{1,20}:[\w-]{20})/i.test(text)) return null;
  // Remove only platform mentions. Addresses and other @ signs still suppress the title.
  if (channel === "slack") text = text.replace(/<(?:@[UW]|#[CG])[A-Z0-9]+(?:\|[\w.-]+)?>/g, " ");
  if (channel === "telegram") text = text.replace(/(?:^| )@[a-zA-Z0-9_]{5,32}(?= |$)/g, " ");
  text = text.replace(/ +/g, " ").trim();
  // If normalization brought the scan boundary close to the visible text,
  // a partial credential at that boundary could otherwise become the title.
  if (!text || text.includes("@") || (prompt.length > SCAN && text.length < 2 * 120 + LOOKAHEAD)) return null;
  return text.match(/^.{1,120}/u)![0].trimEnd();
}
