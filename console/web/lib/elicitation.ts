/**
 * What an MCP server asks a person for in the middle of a run: a form to fill in, or a page to open (a sign-in). The
 * server wrote every word of it, so nothing here is trusted. `other` is a request the console doesn't know.
 */
export type Elicitation =
  | { mode: "form"; schema: Record<string, unknown> }
  | { mode: "url"; url?: string }
  | { mode: "other" };

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

export function elicitation(prompt: Record<string, unknown> | undefined): Elicitation | undefined {
  const asked = prompt?.elicitation;
  if (asked === undefined) return;
  if (!isRecord(asked)) return { mode: "other" };
  const { mode, url, requestedSchema } = asked;
  if (mode === "url") return { mode, ...(typeof url === "string" && { url }) };
  // MCP: a request without a mode is a form.
  if ((mode === "form" || mode === undefined) && isRecord(requestedSchema)) return { mode: "form", schema: requestedSchema };
  return { mode: "other" };
}

export const HIDDEN_LINK = "(link hidden)";
/** "https://…", "www.…", or a bare address with a path or query ("linear.app/oauth?state=…"). A site's name alone stays. */
const LINK = /:\/\/|\bwww\.|[\p{L}\d-]\.[\p{L}\d-]{2,}(?::\d+)?[/?#]\S/iu;

/** The text with every link taken out, `url` above all: a sign-in page may be shown only to the person it's for. */
export function withoutLinks(text: string, url?: string): string {
  const address = url?.replace(/^[a-z][a-z\d+.-]*:\/\//i, "") ?? "";
  const path = address.replace(/^[^/?#]*/, "");
  const secret = (part: string) => (address.length > 3 && /[/?#]/.test(address) && part.includes(address)) || (path.length > 3 && part.includes(path));
  const clean = text.replace(/\S+/g, word => LINK.test(word) || secret(word) ? HIDDEN_LINK : word);
  // An address broken up in a way the words above missed: say nothing rather than part of it.
  return secret(clean.replace(/\s+/g, "")) ? "" : clean;
}

const nonempty = (value: unknown) => typeof value === "string" ? value.trim() : "";

/**
 * The question in a pending input, for anyone who can see the session. A form's or an agent's question is as written;
 * a sign-in's loses its links, since only the person it's for may have the page.
 */
export function questionOf(prompt: Record<string, unknown> | undefined): string {
  const asked = elicitation(prompt);
  const inner = isRecord(prompt?.elicitation) ? nonempty(prompt.elicitation.message) : "";
  const text = nonempty(prompt?.question) || nonempty(prompt?.message) || inner;
  return !asked || asked.mode === "form" ? text : withoutLinks(text, asked.mode === "url" ? asked.url : undefined);
}
