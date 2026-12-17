import { redactSecretPatterns } from "../lib/secret-patterns.ts";

// Only the customer's original string, before batching or mounting files. Drop
// suspicious prompts entirely so clipping cannot leave a credential fragment.
export function runTitle(prompt: unknown): string | null {
  if (typeof prompt !== "string") return null;
  const text = prompt.replace(/[\s\x00-\x1f\x7f]+/gu, " ").trim();
  if (!text || redactSecretPatterns(text) !== text ||
    /(?:password|secret|token|api[_ -]?key|authorization|private key|data:|@|\beyJ[\w-]+\.)/i.test(text)) return null;
  return text.match(/^.{1,120}/u)![0].trimEnd();
}
