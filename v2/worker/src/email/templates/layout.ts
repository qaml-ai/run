/**
 * The shared frame of camelRun's account emails (verify, reset, "you sign in with Google"): the console's palette,
 * table layout with inline styles, a dark-mode stylesheet for the clients that read one, and a plain-text twin. It
 * matches the team invite email. Everything user-derived is escaped here or by the helpers below; links are checked to
 * be absolute http(s); nothing is tracked (no pixels, no redirects, no query strings added).
 */

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

// The console's palette: paper and ink, square corners, no accent on a button.
export const LIGHT = { page: "#efede6", panel: "#f6f4ee", border: "#d5d2c9", text: "#111113", muted: "#3f3f45", button: "#111113", buttonText: "#f6f4ee" };
export const DARK = { page: "#0b0b0c", panel: "#101013", border: "#232329", text: "#f4f2ea", muted: "#b3b1aa", button: "#f4f2ea", buttonText: "#0b0b0c" };
const SANS = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace";

/** An email address is at most 254 characters; anything longer is cut, never trusted to wrap. */
export const ADDRESS_MAX = 254;

/** One line of user text: no control characters or line breaks, runs of spaces as one, at most `max` characters. */
export function oneLine(value: string | null | undefined, max: number): string {
  const line = String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * The account's address, as one line. An email is sent only to a real address, so an empty one is a bug in the caller.
 */
export function address(raw: string, what: string): string {
  const email = oneLine(raw, ADDRESS_MAX);
  if (!email) throw new Error(`${what} needs the account's email`);
  return email;
}

/** An absolute http(s) link, as the browser will read it. Anything else is a bug in the caller, never sent. */
export function checkedUrl(raw: string, what: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${what} needs an absolute URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`${what} needs an http(s) URL`);
  if (url.username || url.password) throw new Error(`${what} needs a URL without credentials`);
  return url.href;
}

/**
 * How long a link works, said the way people say it: "30 minutes", "24 hours", "7 days". Counted from now, since the
 * email is rendered as it is sent; rounding absorbs the seconds a retry adds.
 */
export function linkLifetime(expiresAt: string | number | Date, what: string, now = Date.now()): string {
  const expires = new Date(expiresAt).getTime();
  if (Number.isNaN(expires)) throw new Error(`${what} needs a valid expiry`);
  const minutes = Math.max(1, Math.round((expires - now) / 60_000));
  const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
  if (minutes < 90) return count(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (hours < 48) return count(hours, "hour");
  return count(Math.round(hours / 24), "day");
}

/** "run.camelai.com" for the footer, from the link the email carries (self-hosted consoles name their own host). */
export function siteOf(url: string): { origin: string; host: string } {
  const parsed = new URL(url);
  return { origin: parsed.origin, host: parsed.host };
}

/**
 * The account's address inside a sentence, escaped and set in ink. An address that fits a phone's line moves to the
 * next line whole instead of breaking at a hyphen; only a longer one wraps inside.
 */
export const strong = (value: string) =>
  `<strong class="cr-text" style="font-weight:600;color:${LIGHT.text};${value.length <= ADDRESS_WHOLE ? "white-space:nowrap;" : "word-break:break-word;"}">${escapeHtml(value)}</strong>`;

/** The longest address kept on one line: 30 characters fit a phone-width panel (about 250px at 15px). */
export const ADDRESS_WHOLE = 30;

export interface EmailParts {
  subject: string;
  /** The line inbox lists show after the subject. */
  preheader: string;
  /** The panel's headline, plain text (or `titleHtml` when pre-escaped). */
  title: string;
  titleHtml?: string;
  /** Paragraphs above the button, as HTML (escape user text with `escapeHtml` or `strong`). */
  paragraphs: string[];
  button: { label: string; labelHtml?: string; url: string };
  /** Plain text before "If the button doesn't work…" under the button: how long the link works, what it does. */
  note?: string;
  /** Put `note` on the same paragraph as the fallback prompt instead of a separate paragraph. */
  inlineNote?: boolean;
  /** Muted lines under the panel, plain text (or `footerHtml` when pre-escaped). */
  footer: string[];
  footerHtml?: string[];
  /** Custom trailing "about" sentence; defaults to the generic account-email line. */
  about?: string;
  /** Custom site for the trailing about link; defaults to `siteOf(button.url)`. */
  aboutSite?: { origin: string; host: string };
}

/** The HTML email: a wordmark, one panel (headline, words, one button, the plain link), then muted footer lines. */
export function renderHtml(parts: EmailParts): string {
  const t = LIGHT;
  const url = escapeHtml(parts.button.url);
  const site = parts.aboutSite ?? siteOf(parts.button.url);
  const muted = (html: string, bottom: number) =>
    `<p class="cr-muted" style="margin:0 0 ${bottom}px 0;font-family:${SANS};font-size:13px;line-height:20px;color:${t.muted};">${html}</p>`;
  // What the link does, then the fallback on a line of its own (or combined inline when requested).
  const notes = parts.inlineNote && parts.note
    ? muted(`${escapeHtml(parts.note)} If the button doesn't work, paste this into your browser:`, 8)
    : [
        ...(parts.note ? [muted(escapeHtml(parts.note), 12)] : []),
        muted("If the button doesn't work, paste this into your browser:", 8),
      ].join("\n            ");
  const paragraph = (html: string, last: boolean) =>
    `<p class="cr-text" style="margin:0 0 ${last ? 28 : 16}px 0;font-family:${SANS};font-size:15px;line-height:24px;color:${t.text};">${html}</p>`;
  const footer = (line: string, last: boolean) =>
    `<p class="cr-muted" style="margin:0 0 ${last ? 0 : 8}px 0;font-size:12px;line-height:18px;color:${t.muted};">${line}</p>`;
  const aboutText = parts.about ?? "camelRun, by camelAI, runs AI agents.";
  const about = `${escapeHtml(aboutText)} <a class="cr-muted" href="${escapeHtml(site.origin)}" target="_blank" style="color:${t.muted};">${escapeHtml(site.host)}</a>`;
  const footerLines = [...(parts.footerHtml ?? parts.footer.map(escapeHtml)), about];

  return `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(parts.subject)}</title>
<style>
  :root { color-scheme: light dark; supported-color-schemes: light dark; }
  body { margin: 0; padding: 0; width: 100% !important; -webkit-text-size-adjust: 100%; }
  a { text-decoration: underline; }
  @media (max-width: 600px) {
    .cr-panel { padding: 28px 22px !important; }
    .cr-h1 { font-size: 22px !important; line-height: 28px !important; }
    .cr-button-row { width: 100% !important; }
    .cr-button a { display: block !important; }
  }
  @media (prefers-color-scheme: dark) {
    .cr-page { background-color: ${DARK.page} !important; }
    .cr-panel { background-color: ${DARK.panel} !important; border-color: ${DARK.border} !important; }
    .cr-text { color: ${DARK.text} !important; }
    .cr-muted { color: ${DARK.muted} !important; }
    .cr-button { background-color: ${DARK.button} !important; }
    .cr-button a { color: ${DARK.buttonText} !important; }
  }
  [data-ogsc] .cr-page { background-color: ${DARK.page} !important; }
  [data-ogsc] .cr-panel { background-color: ${DARK.panel} !important; border-color: ${DARK.border} !important; }
  [data-ogsc] .cr-text { color: ${DARK.text} !important; }
  [data-ogsc] .cr-muted { color: ${DARK.muted} !important; }
  [data-ogsb] .cr-button { background-color: ${DARK.button} !important; }
  [data-ogsc] .cr-button a { color: ${DARK.buttonText} !important; }
</style>
</head>
<body class="cr-page" style="margin:0;padding:0;background-color:${t.page};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${escapeHtml(parts.preheader)}&#8199;&#847;&#8199;&#847;&#8199;&#847;&#8199;&#847;&#8199;&#847;&#8199;&#847;</div>
<table role="presentation" class="cr-page" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${t.page};">
  <tr>
    <td align="center" style="padding:40px 16px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;">
        <tr>
          <td style="padding:0 0 20px 0;font-family:${SANS};">
            <span class="cr-text" style="font-family:${SANS};font-size:17px;line-height:22px;font-weight:700;color:${t.text};letter-spacing:-0.01em;">camelRun</span>
          </td>
        </tr>
        <tr>
          <td class="cr-panel" style="background-color:${t.panel};border:1px solid ${t.border};padding:36px 36px 32px 36px;">
            <h1 class="cr-text cr-h1" style="margin:0 0 12px 0;font-family:${SANS};font-size:24px;line-height:30px;font-weight:600;color:${t.text};letter-spacing:-0.01em;">${parts.titleHtml ?? escapeHtml(parts.title)}</h1>
            ${parts.paragraphs.map((html, index) => paragraph(html, index === parts.paragraphs.length - 1)).join("\n            ")}
            <table role="presentation" class="cr-button-row" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 28px 0;">
              <tr>
                <td class="cr-button" align="center" bgcolor="${t.button}" style="background-color:${t.button};">
                  <a href="${url}" target="_blank" style="display:inline-block;padding:13px 22px;font-family:${SANS};font-size:15px;line-height:20px;font-weight:600;color:${t.buttonText};text-decoration:none;">${parts.button.labelHtml ?? escapeHtml(parts.button.label)}</a>
                </td>
              </tr>
            </table>
            ${notes}
            <p style="margin:0;font-family:${MONO};font-size:11px;line-height:17px;word-break:break-all;"><a class="cr-muted" href="${url}" target="_blank" style="color:${t.muted};">${url}</a></p>
          </td>
        </tr>
        <tr>
          <td style="padding:20px 0 0 0;font-family:${SANS};">
            ${footerLines.map((line, index) => footer(line, index === footerLines.length - 1)).join("\n            ")}
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;
}

/**
 * The plain-text twin: the same words in the same order, the link on a line of its own, blank lines between blocks
 * (never two in a row).
 */
export function renderText(parts: { title?: string; paragraphs: string[]; button: { label: string; url: string }; note?: string; footer: string[]; about?: string; aboutSite?: { origin: string } }): string {
  const site = parts.aboutSite ?? siteOf(parts.button.url);
  const about = parts.about ?? "camelRun, by camelAI, runs AI agents.";
  return [
    ...(parts.title ? [parts.title, ""] : []),
    ...parts.paragraphs.flatMap(line => [line, ""]),
    `${parts.button.label}:`,
    parts.button.url,
    "",
    parts.note ?? "",
    "",
    ...parts.footer.flatMap(line => [line, ""]),
    `${about} ${site.origin}`,
  ].filter((line, index, lines) => line !== "" || (index > 0 && lines[index - 1] !== "")).join("\n");
}
