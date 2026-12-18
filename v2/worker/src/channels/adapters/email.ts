import { runTitle } from "../../agent/run-title.ts";
import type { Email } from "postal-mime";
import { CHANNEL_CONTRACT, SendError, type ChannelAdapter, type Ctx, type InboundEvent, type Target } from "../contract.ts";
import { cardToMarkdown, markdownToPlainText } from "../render.ts";

/**
 * Email channels on Cloudflare Email Service (started from v1's src/core/channels/email.ts).
 *
 * Inbound: Email Routing hands each message for a channel address (`<local>@<CHANNEL_EMAIL_DOMAIN>`, by a catch-all
 * or literal rule "Send to a Worker", or forwarded from the tenant's own domain) to the Worker's `email()` handler
 * (worker/src/channels/email-inbound.ts). The handler stores the raw message and hands the ChannelDO its key; this
 * adapter parses it (postal-mime) and threads it by Message-ID, In-Reply-To and References.
 *
 * Who sent it: Cloudflare checks SPF, DKIM and DMARC before it runs the Worker and prepends an
 * `Authentication-Results: mx.cloudflare.net; …` field. Only the first such field counts, and only with that
 * authserv-id (a sender can put any header lower down). A sender is `verified: true` when DMARC passed, or when SPF
 * and DKIM both passed for the From domain; anything else is `verified: false`.
 *
 * Outbound: replies go through the `send_email` binding's builder with In-Reply-To and References set. Cloudflare
 * assigns the Message-ID (it cannot be set), so the one it returns is recorded for the thread, and a re-send would
 * be a second message: email sends are not idempotent.
 */

/** What of a message's text the agent gets. */
const MAX_TEXT = 20_000;
/** References kept per thread: the root and the most recent. */
const MAX_REFERENCES = 20;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const AUTHSERV_ID = "mx.cloudflare.net";

export const EMAIL_MANIFEST = {
  contract: CHANNEL_CONTRACT,
  id: "email",
  version: "1.0.0",
  label: "Email",
  egressHosts: [],
  secrets: [],
  capabilities: {
    threads: true,
    edit: false,
    typing: false,
    buttons: false,
    files: { in: true, out: true, maxOutBytes: 20 * 1024 * 1024, maxInBytes: MAX_ATTACHMENT_BYTES },
    maxTextLength: 200_000,
    streaming: "none",
    proactive: "any",
    idempotentSend: false,
    typingIntervalMs: 0,
  },
  rateLimits: [{ scope: "bot", perSecond: 2, burst: 5 }],
  ack: { deadlineMs: 30_000 },
  scopes: ["thread", "user", "shared", "key"],
  access: ["owner", "allowlist", "workspace", "anyone"],
} as const satisfies ChannelAdapter["manifest"];

export const oneLine = (value: string) => value.replace(/[\r\n]+/g, " ").trim();
/** Message-IDs in a header, without their angle brackets. */
export const messageIds = (value: string | undefined | null) => [...(value ?? "").matchAll(/<([^<>\s]+)>/g)].map(match => match[1]!);
export const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1).toLowerCase();
const aligned = (domain: string | undefined, from: string) => Boolean(domain) && (from === domain || from.endsWith(`.${domain}`) || domain!.endsWith(`.${from}`));

export interface AuthVerdict {
  available: boolean;
  spf?: string;
  dkim?: string;
  dmarc?: string;
  spfDomain?: string;
  /** DMARC's `header.from`, when Cloudflare names it. */
  dmarcDomain?: string;
  dkimDomains: string[];
}

/**
 * Read Cloudflare's verdicts from the first Authentication-Results field (RFC 8601), only if its authserv-id is
 * `mx.cloudflare.net`. Any other first field means the results are unavailable; later fields are never searched.
 */
export function readAuthenticationResults(headers: { key: string; value: string }[]): AuthVerdict {
  const first = headers.find(header => header.key.toLowerCase() === "authentication-results");
  const none: AuthVerdict = { available: false, dkimDomains: [] };
  if (!first) return none;
  const value = first.value.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
  const [authserv, ...rest] = value.split(";").map(part => part.trim());
  if ((authserv ?? "").split(/\s+/)[0]?.toLowerCase() !== AUTHSERV_ID) return none;
  const verdict: AuthVerdict = { available: true, dkimDomains: [] };
  for (const clause of rest) {
    const method = /^(spf|dkim|dmarc)\s*=\s*([a-z]+)/i.exec(clause);
    if (!method) continue;
    const name = method[1]!.toLowerCase() as "spf" | "dkim" | "dmarc";
    const result = method[2]!.toLowerCase();
    if (name === "dkim") {
      if (result === "pass") {
        const d = /header\.(?:d|i)\s*=\s*@?([^\s;]+)/i.exec(clause)?.[1]?.toLowerCase();
        if (d) verdict.dkimDomains.push(d.slice(d.lastIndexOf("@") + 1));
      }
      // One passing signature is enough for "pass".
      if (verdict.dkim !== "pass") verdict.dkim = result;
    } else if (name === "spf") {
      verdict.spf = result;
      const mailfrom = /smtp\.mailfrom\s*=\s*([^\s;]+)/i.exec(clause)?.[1]?.toLowerCase();
      if (mailfrom) verdict.spfDomain = domainOf(mailfrom);
    } else {
      verdict.dmarc = result;
      const headerFrom = /header\.from\s*=\s*([^\s;]+)/i.exec(clause)?.[1]?.toLowerCase();
      if (headerFrom) verdict.dmarcDomain = domainOf(headerFrom);
    }
  }
  return verdict;
}

/** Verified: DMARC passed, or SPF and DKIM both passed for domains aligned with the From domain. */
export function senderVerified(verdict: AuthVerdict, from: string): boolean {
  if (!verdict.available) return false;
  if (verdict.dmarc === "pass") return true;
  const fromDomain = domainOf(from);
  return verdict.spf === "pass" && verdict.dkim === "pass" &&
    aligned(verdict.spfDomain, fromDomain) && verdict.dkimDomains.some(d => aligned(d, fromDomain));
}

/** Gmail's forwarding confirmations come from this address, with DMARC passing for google.com. */
export const GMAIL_FORWARDING_SENDER = "forwarding-noreply@google.com";

export interface ForwardingConfirmation {
  provider: "gmail";
  /** The Gmail address asking to forward here, when the mail names it. */
  address?: string;
  /** The numeric confirmation code, or undefined when the mail had none we could read. */
  code?: string;
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

/**
 * A provider's request to confirm forwarding to this address (#1420): Gmail's "(#123456789) Gmail Forwarding
 * Confirmation - Receive Mail from x@gmail.com", from forwarding-noreply@google.com. Recognised only when DMARC passed
 * in Cloudflare's own Authentication-Results for google.com itself (anyone can write a mail that looks like Google's),
 * so a forged one takes the normal path. Only the numeric code and the address are read, never a link.
 */
export function forwardingConfirmation(message: Email, from: string, verdict: AuthVerdict): ForwardingConfirmation | undefined {
  if (from !== GMAIL_FORWARDING_SENDER) return undefined;
  if (!verdict.available || verdict.dmarc !== "pass") return undefined;
  if (verdict.dmarcDomain !== undefined && verdict.dmarcDomain !== "google.com") return undefined;
  const subject = oneLine(message.subject ?? "");
  const body = message.text ?? (message.html ? htmlToText(message.html) : "");
  // The subject's "(#<code>)" first; the body's "Confirmation code: <digits>" as a backstop. Digits only.
  const code = /\(#(\d{6,12})\)/.exec(subject)?.[1] ?? /\bcode\s*:\s*(\d{6,12})\b/i.exec(body)?.[1];
  // The subject ends with the Gmail address ("... - Receive Mail from x@gmail.com"). The body is not searched: it
  // names this channel's own address too.
  const address = EMAIL.exec(subject.slice(subject.lastIndexOf(" ") + 1))?.[0]?.toLowerCase();
  return { provider: "gmail", ...(address && address !== GMAIL_FORWARDING_SENDER ? { address } : {}), ...(code ? { code } : {}) };
}

/** What someone wrote, without the history their client quoted below it. */
export function newText(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const kept: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (/^\s*-{2,}\s*Original Message\s*-{2,}\s*$/i.test(line) || /^_{10,}\s*$/.test(line)) break;
    if (/^On\b.*\bwrote:\s*$/.test(line) || (/^On\b/.test(line) && /^\s*\S*.*\bwrote:\s*$/.test(lines[index + 1] ?? "") && !/^On\b/.test(lines[index + 1] ?? ""))) break;
    if (/^\s*>/.test(line)) continue;
    kept.push(line);
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Why a message is not for an agent (automatic, bulk, a bounce, or from a channel domain), or undefined. */
export function automatic(message: Email, from: string, ownDomains: string[]): string | undefined {
  const header = (name: string) => message.headers.find(entry => entry.key === name)?.value.trim().toLowerCase();
  const sender = domainOf(from);
  if (ownDomains.some(domain => sender === domain || sender.endsWith(`.${domain}`))) return "own_domain";
  const auto = header("auto-submitted");
  if (auto && auto !== "no") return "auto_submitted";
  if (["bulk", "list", "junk"].includes(header("precedence") ?? "")) return "bulk";
  if (header("list-id") || header("list-unsubscribe")) return "mailing_list";
  if (["mailer-daemon", "postmaster"].includes(from.slice(0, from.lastIndexOf("@")).toLowerCase())) return "bounce";
  return undefined;
}

export function replySubject(subject: string): string {
  const line = oneLine(subject) || "(no subject)";
  return /^re:/i.test(line) ? line : `Re: ${line}`;
}

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
}

const attachmentsOf = (email: Email) => email.attachments.filter(attachment => !attachment.related);
const bytesOf = (content: ArrayBuffer | Uint8Array | string) =>
  typeof content === "string" ? new TextEncoder().encode(content) : content instanceof Uint8Array ? content : new Uint8Array(content);
const fileName = (name: string | null | undefined, index: number) => (name ?? "").replace(/[/\\\0\r\n]/g, "_").trim().slice(0, 200) || `attachment-${index + 1}`;

export async function parseMail(raw: Uint8Array): Promise<Email> {
  // postal-mime loads with the first email, not when an isolate starts.
  const { default: PostalMime } = await import("postal-mime");
  return PostalMime.parse(raw);
}

function ownDomains(ctx: Ctx): string[] {
  const address = String(ctx.settings.address ?? "");
  return address.includes("@") ? [domainOf(address)] : [];
}

async function readStored(ctx: Ctx, key: string): Promise<Uint8Array> {
  const bytes = await ctx.stored?.(key);
  if (!bytes) throw new Error("The stored email is gone");
  return bytes;
}

export const emailAdapter: ChannelAdapter = {
  manifest: EMAIL_MANIFEST,

  async connect(ctx) {
    if (!ctx.sendEmail) {
      throw new SendError("Email sending is not configured on this deployment (the CHANNEL_EMAIL send_email binding)", { permanent: true, code: "channel_email_not_configured" });
    }
    return { account: { address: String(ctx.settings.address ?? "") } };
  },

  async disconnect() {
    // The address stops receiving when the channel is deleted: its route is removed.
  },

  async verify(_ctx, req) {
    // Only Cloudflare's own email() handler produces an email request; an HTTP request to an email channel is refused.
    return req.transport === "email" && Boolean(req.storedKey);
  },

  async parse(ctx, req) {
    const raw = await readStored(ctx, req.storedKey!);
    const message = await parseMail(raw);
    const from = message.from?.address?.toLowerCase() ?? "";
    if (!from || !/^[^@\s]+@[^@\s]+$/.test(from)) {
      ctx.log("email_dropped", { reason: "no_from" });
      return { events: [] };
    }
    const verdict = readAuthenticationResults(message.headers);
    // Before the automatic-mail rules and the access check, which would drop it: the channel's account needs this
    // code to finish setting up forwarding. It is logged for the console and never reaches an agent (#1420).
    const confirmation = forwardingConfirmation(message, from, verdict);
    if (confirmation) {
      ctx.log("forwarding_confirmation", { ...confirmation });
      return { events: [] };
    }
    const skipped = automatic(message, from, ownDomains(ctx));
    if (skipped) {
      ctx.log("email_dropped", { reason: skipped });
      return { events: [] };
    }
    const verified = senderVerified(verdict, from);
    const recipient = (req.headers["x-envelope-to"] ?? "").toLowerCase();
    const messageId = messageIds(message.messageId)[0] ?? (message.messageId ? oneLine(message.messageId) : `${req.headers["x-raw-sha256"] ?? crypto.randomUUID()}@local`);
    const refIds = messageIds(message.references);
    const replyToIds = messageIds(message.inReplyTo);
    const earlier = [...refIds, ...replyToIds];
    const root = refIds[0] ?? replyToIds[0] ?? messageId;
    const subject = oneLine(message.subject ?? "").slice(0, 500) || "(no subject)";
    const body = newText(message.text ?? (message.html ? htmlToText(message.html) : ""));
    const text = `Subject: ${subject}\n\n${body.length > MAX_TEXT ? `${body.slice(0, MAX_TEXT)}\n(message truncated)` : body}`.trim();
    const refs = [...new Set([...refIds, messageId])];
    const kept = refs.length > MAX_REFERENCES ? [refs[0]!, ...refs.slice(refs.length - MAX_REFERENCES + 1)] : refs;
    const files = attachmentsOf(message).map((attachment, index) => ({
      ref: `${req.storedKey}#${index}`,
      name: fileName(attachment.filename, index),
      size: bytesOf(attachment.content).byteLength,
      contentType: attachment.mimeType,
    }));
    const event: InboundEvent = {
      // Message-IDs can be reused: scoped to the recipient, as Cloudflare advises.
      id: `mail:${recipient}:${messageId}`,
      kind: "message",
      conversation: { id: root, type: "dm", title: subject.slice(0, 100) },
      sender: {
        id: from, handle: from, ...(message.from?.name ? { name: oneLine(message.from.name).slice(0, 200) } : {}),
        isBot: false, verified, workspace: domainOf(from),
      },
      mentionsBot: true,
      runTitle: runTitle(message.subject?.trim() || body),
      text,
      files,
      at: Date.now(),
      meta: {
        aliases: [messageId, ...earlier].join(" "),
        replyTo: from,
        subject,
        lastMessageId: messageId,
        references: kept.join(" "),
        auth: verdict.available ? `spf=${verdict.spf ?? "none"} dkim=${verdict.dkim ?? "none"} dmarc=${verdict.dmarc ?? "none"}` : "unavailable",
      },
    };
    return { events: [event] };
  },

  async fetchFile(ctx, ref) {
    const hash = ref.lastIndexOf("#");
    if (hash < 0) throw new Error("Not an email attachment reference");
    const message = await parseMail(await readStored(ctx, ref.slice(0, hash)));
    const attachment = attachmentsOf(message)[Number(ref.slice(hash + 1))];
    if (!attachment) throw new Error("No such attachment");
    return new Response(bytesOf(attachment.content), { headers: { "content-type": attachment.mimeType || "application/octet-stream" } });
  },

  async send(ctx, to: Target, part) {
    if (!ctx.sendEmail) {
      throw new SendError("Email sending is not configured on this deployment (the CHANNEL_EMAIL send_email binding)", { permanent: true, code: "channel_email_not_configured" });
    }
    const meta = to.meta ?? {};
    const recipient = meta.replyTo;
    if (!recipient) throw new SendError("This email conversation has no address to reply to", { permanent: true, code: "no_recipient" });
    const address = String(ctx.settings.address ?? "");
    if (!address) throw new SendError("This email channel has no address", { permanent: true, code: "no_address" });
    const fromName = typeof ctx.settings.fromName === "string" ? ctx.settings.fromName : undefined;
    const references = (meta.references ?? "").split(/\s+/).filter(Boolean);
    const text = part.type === "text" ? markdownToPlainText(part.markdown)
      : part.type === "card" ? markdownToPlainText(cardToMarkdown(part.card))
      : part.caption ?? part.file.name;
    let sent: { messageId: string };
    try {
      sent = await ctx.sendEmail({
        from: fromName ? { email: address, name: fromName } : address,
        to: recipient,
        subject: replySubject(meta.subject ?? ""),
        text: text || " ",
        headers: {
          ...(meta.lastMessageId ? { "In-Reply-To": `<${meta.lastMessageId}>` } : {}),
          ...(references.length ? { References: references.map(id => `<${id}>`).join(" ") } : {}),
          // Tells vacation responders and other agents not to answer an automatic message.
          "Auto-Submitted": "auto-replied",
        },
        ...(part.type === "file"
          ? { attachments: [{ content: part.file.data, filename: part.file.name, type: part.file.contentType, disposition: "attachment" as const }] }
          : {}),
      });
    } catch (error) {
      const code = (error as { code?: string })?.code ?? "";
      const transient = ["E_RATE_LIMIT_EXCEEDED", "E_DAILY_LIMIT_EXCEEDED", "E_EMAIL_SENDING_NOT_READY", "E_INTERNAL_SERVER_ERROR", "E_TEMPORARY_AUTHENTICATION_ERROR"];
      if (code && !transient.includes(code)) {
        throw new SendError(`Email send failed: ${code}`, { permanent: true, code });
      }
      throw new SendError(`Email send failed: ${code || (error as Error)?.message || "unknown error"}`, {
        permanent: false,
        // Without a code the binding may have accepted the message: the outcome is unknown.
        uncertain: !code,
        ...(code === "E_RATE_LIMIT_EXCEEDED" ? { retryAfterMs: 60_000 } : {}),
        ...(code ? { code } : {}),
      });
    }
    const id = messageIds(`<${String(sent.messageId).replace(/^<|>$/g, "")}>`)[0] ?? String(sent.messageId);
    const nextRefs = [...new Set([...references, id])];
    const keptRefs = nextRefs.length > MAX_REFERENCES ? [nextRefs[0]!, ...nextRefs.slice(nextRefs.length - MAX_REFERENCES + 1)] : nextRefs;
    return { ref: id, meta: { aliases: id, lastMessageId: id, references: keptRefs.join(" ") } };
  },

  pairLink(account, code) {
    return account.address ? `mailto:${account.address}?subject=${encodeURIComponent(`pair ${code}`)}` : null;
  },
};
