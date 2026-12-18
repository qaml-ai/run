import { redactSecretPatterns } from "../lib/secret-patterns.ts";

// Fail closed instead of scanning a prefix. URL userinfo and JWT segments
// have no fixed maximum length, so their delimiters can fall beyond any cutoff.
const MAX_INPUT = 65_536;
const SPACE = /[\s\p{Cc}\p{Bidi_Control}]+/gu;

export function emailRunTitle(subject: unknown, body: unknown): string | null {
  // Only an empty subject permits fallback. A rejected subject stays rejected.
  const empty = typeof subject !== "string" || (subject.length <= MAX_INPUT && !subject.replace(SPACE, ""));
  return runTitle(empty ? body : subject, "email");
}

// ChannelDO.newPairingCode issues nine bytes as hex. A copied code can appear
// without a label, including on AgentDO's second pass without a channel hint.
const PAIRING_CODE = /(?:^|[^a-f0-9])[a-f0-9]{18}(?![a-f0-9])/i;

function containsPairingCode(text: string): boolean {
  if (PAIRING_CODE.test(text)) return true;
  if (!text.includes("%")) return false;
  // Count decoded hex runs in one pass without allocating a second copy.
  // Invalid escapes stay literal so they cannot hide a valid escape later.
  const hex = /[a-f0-9]/i;
  let digits = 0;
  for (let i = 0; i < text.length; i++) {
    let char = text[i]!;
    if (char === "%" && i + 2 < text.length && hex.test(text[i + 1]!) && hex.test(text[i + 2]!)) {
      char = String.fromCharCode(parseInt(text.slice(i + 1, i + 3), 16));
      i += 2;
    }
    if (hex.test(char)) digits++;
    else if (digits === 18) return true;
    else digits = 0;
  }
  return digits === 18;
}

function suspicious(text: string): boolean {
  return containsPairingCode(text) || redactSecretPatterns(text) !== text ||
    /(?:password|secret|token|api[_ -]?key|authorization|private key|data:|\beyJ[\w-]+\.|xox[abceprs]-|\bxapp-|\b(?:bot)?\d{1,20}:[\w-]{20})/i.test(text);
}

// Check the original message before stripping mentions or clipping a title.
export function runTitle(prompt: unknown, channel?: string | null): string | null {
  if (typeof prompt !== "string" || prompt.length > MAX_INPUT) return null;
  const original = prompt.replace(SPACE, " ").trim();
  if (!original || suspicious(original)) return null;
  let text = original;
  if (channel === "slack") text = text.replace(/<(?:@[UW]|#[CG])[A-Z0-9]+(?:\|[\w.-]*)?>/g, " ");
  if (channel === "telegram") {
    text = text.replace(/^(\/[a-zA-Z0-9_]{1,32})@[a-zA-Z0-9_]{5,32}(?= |$)/, "$1")
      .replace(/(?:^| )@[a-zA-Z0-9_]{5,32}[,.:;!?]?(?= |$)/g, " ");
  }
  text = text.replace(/ +/g, " ").trim();
  // Mention removal can create a credential-like phrase. Apply the same
  // checks here and in AgentDO so a stored title survives revalidation.
  if (!text || text.includes("@") || (text !== original && suspicious(text))) return null;
  const title = text.match(/^.{1,120}/u)![0].trimEnd();
  return title !== text && suspicious(title) ? null : title;
}
