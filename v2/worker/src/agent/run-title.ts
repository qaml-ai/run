import { redactSecretPatterns } from "../lib/secret-patterns.ts";

// Fail closed instead of scanning a prefix. URL userinfo and JWT segments
// have no fixed maximum length, so their delimiters can fall beyond any cutoff.
const MAX_INPUT = 8192;
const SPACE = /[\s\p{Cc}\p{Bidi_Control}]+/gu;

export function emailRunTitle(subject: unknown, body: unknown): string | null {
  // Only an empty subject permits fallback. A rejected subject stays rejected.
  if (typeof subject !== "string") return runTitle(body);
  if (subject.length <= MAX_INPUT && !subject.replace(SPACE, "")) return runTitle(body);
  return runTitle(subject);
}

function suspicious(text: string): boolean {
  return redactSecretPatterns(text) !== text ||
    /(?:password|secret|token|api[_ -]?key|authorization|private key|data:|\beyJ[\w-]+\.|xox[abceprs]-|\bxapp-|\b(?:bot)?\d{1,20}:[\w-]{20})/i.test(text);
}

// Check the original message before stripping mentions or clipping a title.
export function runTitle(prompt: unknown, channel?: string | null): string | null {
  if (typeof prompt !== "string" || prompt.length > MAX_INPUT) return null;
  const original = prompt.replace(SPACE, " ").trim();
  if (!original || suspicious(original)) return null;
  let text = original;
  if (channel === "slack") text = text.replace(/<(?:@[UW]|#[CG])[A-Z0-9]+(?:\|[\w.-]*)?>/g, " ");
  if (channel === "telegram") text = text.replace(/(?:^| )@[a-zA-Z0-9_]{5,32}[,.:;!?]?(?= |$)/g, " ");
  text = text.replace(/ +/g, " ").trim();
  // Mention removal can create a credential-like phrase. Apply the same
  // checks here and in AgentDO so a stored title survives revalidation.
  if (!text || text.includes("@") || (text !== original && suspicious(text))) return null;
  const title = text.match(/^.{1,120}/u)![0].trimEnd();
  return title !== text && suspicious(title) ? null : title;
}
