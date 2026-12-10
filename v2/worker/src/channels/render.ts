/**
 * Markdown helpers shared by the adapters: splitting a reply to a platform's length limit without breaking a code
 * block, and rendering Markdown to Telegram HTML and Slack mrkdwn.
 */

/**
 * Split `text` into chunks of at most `max` characters. Splits prefer a paragraph break, then a line break, then a
 * space. A fenced code block cut in two is closed at the end of one chunk and reopened (with its language) at the
 * start of the next, so each chunk renders on its own.
 */
export function splitMarkdown(text: string, max: number): string[] {
  if (max < 32) throw new Error("splitMarkdown: max must be at least 32");
  const chunks: string[] = [];
  let rest = text;
  let reopen = "";
  while (rest.length > 0) {
    const room = max - reopen.length;
    if (rest.length <= room) {
      chunks.push(reopen + rest);
      break;
    }
    const window = rest.slice(0, room - 4); // keep room for a closing fence
    let cut = window.lastIndexOf("\n\n");
    if (cut < room / 2) cut = window.lastIndexOf("\n");
    if (cut < room / 2) cut = window.lastIndexOf(" ");
    if (cut <= 0) cut = window.length;
    let piece = rest.slice(0, cut);
    rest = rest.slice(cut).replace(/^\n+/, "").replace(/^ /, "");
    const fences = (reopen + piece).match(/^```.*$/gm) ?? [];
    const open = fences.length % 2 === 1;
    if (open) {
      const opener = [...(reopen + piece).matchAll(/^```(.*)$/gm)].at(-1)?.[1] ?? "";
      piece = `${piece.replace(/\n?$/, "\n")}\`\`\``;
      chunks.push(reopen + piece);
      reopen = `\`\`\`${opener}\n`;
    } else {
      chunks.push(reopen + piece);
      reopen = "";
    }
  }
  return chunks.filter(chunk => chunk.trim().length > 0);
}

const escapeHtml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Inline Markdown (bold, italic, code, links) to Telegram's HTML subset, escaping everything else. */
function inlineToTelegramHtml(line: string): string {
  const parts: string[] = [];
  const pattern = /`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\s][^*]*)\*|_([^_\s][^_]*)_|~~([^~]+)~~|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
  let last = 0;
  for (const match of line.matchAll(pattern)) {
    parts.push(escapeHtml(line.slice(last, match.index)));
    if (match[1] !== undefined) parts.push(`<code>${escapeHtml(match[1])}</code>`);
    else if (match[2] !== undefined || match[3] !== undefined) parts.push(`<b>${escapeHtml(match[2] ?? match[3]!)}</b>`);
    else if (match[4] !== undefined || match[5] !== undefined) parts.push(`<i>${escapeHtml(match[4] ?? match[5]!)}</i>`);
    else if (match[6] !== undefined) parts.push(`<s>${escapeHtml(match[6])}</s>`);
    else parts.push(`<a href="${escapeHtml(match[8]!)}">${escapeHtml(match[7]!)}</a>`);
    last = match.index! + match[0].length;
  }
  parts.push(escapeHtml(line.slice(last)));
  return parts.join("");
}

/** Markdown to Telegram `parse_mode: "HTML"`. Headings become bold lines; fenced code becomes `<pre>`. */
export function markdownToTelegramHtml(markdown: string): string {
  const out: string[] = [];
  const lines = markdown.split("\n");
  let code: { lang: string; lines: string[] } | null = null;
  for (const line of lines) {
    const fence = /^```(.*)$/.exec(line);
    if (fence) {
      if (code) {
        const lang = code.lang.trim();
        out.push(`<pre>${lang ? `<code class="language-${escapeHtml(lang)}">` : ""}${escapeHtml(code.lines.join("\n"))}${lang ? "</code>" : ""}</pre>`);
        code = null;
      } else {
        code = { lang: fence[1] ?? "", lines: [] };
      }
      continue;
    }
    if (code) {
      code.lines.push(line);
      continue;
    }
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) out.push(`<b>${inlineToTelegramHtml(heading[1]!)}</b>`);
    else if (/^\s*[-*]\s+/.test(line)) out.push(`• ${inlineToTelegramHtml(line.replace(/^\s*[-*]\s+/, ""))}`);
    else out.push(inlineToTelegramHtml(line));
  }
  if (code) out.push(`<pre>${escapeHtml(code.lines.join("\n"))}</pre>`);
  return out.join("\n");
}

/** Markdown to Slack mrkdwn: `**b**` to `*b*`, links to `<url|text>`, and `&<>` escaped outside code. */
export function markdownToSlackMrkdwn(markdown: string): string {
  const out: string[] = [];
  let inCode = false;
  for (const line of markdown.split("\n")) {
    if (/^```/.test(line)) {
      inCode = !inCode;
      out.push("```");
      continue;
    }
    if (inCode) {
      out.push(line.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"));
      continue;
    }
    let text = line.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    text = text.replace(/^#{1,6}\s+(.*)$/, "*$1*");
    text = text.replace(/\*\*([^*]+)\*\*/g, "*$1*").replace(/__([^_]+)__/g, "*$1*");
    text = text.replace(/~~([^~]+)~~/g, "~$1~");
    text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "<$2|$1>");
    text = text.replace(/^\s*[-*]\s+/, "• ");
    out.push(text);
  }
  return out.join("\n");
}

/** Markdown to plain text (email): links keep their URL, emphasis markers go. */
export function markdownToPlainText(markdown: string): string {
  return markdown
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "$1 ($2)")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/^#{1,6}\s+/gm, "");
}

/** A card as plain Markdown, for platforms (or failures) without buttons. */
export function cardToMarkdown(card: {
  title?: string; text?: string; fields?: [string, string][]; actions?: { label: string; value: string }[]; link?: { label: string; url: string };
}): string {
  const lines: string[] = [];
  if (card.title) lines.push(`**${card.title}**`);
  if (card.text) lines.push(card.text);
  for (const [name, value] of card.fields ?? []) lines.push(`${name}: ${value}`);
  if (card.link) lines.push(`${card.link.label}: ${card.link.url}`);
  if (card.actions?.length) lines.push(`Reply with one of: ${card.actions.map(action => action.label).join(", ")}`);
  return lines.join("\n");
}
