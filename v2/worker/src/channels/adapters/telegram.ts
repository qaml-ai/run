import { runTitle } from "../../agent/run-title.ts";
import { constantTimeEqual } from "../../crypto.ts";
import {
  CHANNEL_CONTRACT,
  CredentialRevokedError,
  SendError,
  type Card,
  type ChannelAdapter,
  type Ctx,
  type InboundEvent,
  type InboundFile,
  type OutboundPart,
  type Target,
} from "../contract.ts";
import { cardToMarkdown, markdownToTelegramHtml } from "../render.ts";

/**
 * Telegram bots through the Bot API (started from v1's src/core/channels/telegram.ts).
 *
 * The user pastes the BotFather token; `connect` checks it with getMe and registers the channel's webhook with a
 * per-channel `secret_token`, which every update carries in `X-Telegram-Bot-Api-Secret-Token`. A conversation is a
 * chat; a forum topic is a thread. Replies stream with `sendMessageDraft` in private chats and by editing the reply
 * elsewhere. Pairing is `t.me/<bot>?start=<code>`.
 */

/** Bot API limits: bots download files up to 20 MB, send photos up to 10 MB and other files up to 50 MB. */
const MAX_DOWNLOAD_BYTES = 20 * 1000 * 1000;
const MAX_PHOTO_BYTES = 10 * 1000 * 1000;
const MAX_FILE_BYTES = 50 * 1000 * 1000;
const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp"];
const FILE_KINDS = ["document", "audio", "voice", "video", "animation"] as const;
const TOKEN = /^\d{1,20}:[A-Za-z0-9_-]{20,100}$/;
const API = "https://api.telegram.org";

export const TELEGRAM_MANIFEST = {
  contract: CHANNEL_CONTRACT,
  id: "telegram",
  version: "1.0.0",
  label: "Telegram",
  egressHosts: ["api.telegram.org"],
  secrets: [{ name: "botToken", label: "Bot token from @BotFather", pattern: TOKEN.source, hosts: ["api.telegram.org"] }],
  capabilities: {
    threads: true,
    edit: true,
    typing: true,
    buttons: true,
    files: { in: true, out: true, maxOutBytes: MAX_FILE_BYTES, maxInBytes: MAX_DOWNLOAD_BYTES },
    maxTextLength: 4096,
    streaming: "native",
    proactive: "any",
    idempotentSend: false,
    typingIntervalMs: 4_000,
    // A user's id is their private chat with the bot (once they have started it).
    privateSend: "dm",
  },
  // About one message a second per chat and 20 a minute per group; 30 a second across the bot.
  rateLimits: [
    { scope: "chat", perSecond: 1, burst: 3 },
    { scope: "bot", perSecond: 25, burst: 30 },
  ],
  ack: { deadlineMs: 10_000 },
  scopes: ["thread", "chat", "user", "shared", "key"],
  access: ["owner", "allowlist", "anyone"],
} as const satisfies ChannelAdapter["manifest"];

interface TelegramAnswer {
  ok?: boolean;
  result?: any;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number };
}

function base(ctx: Ctx): string {
  return (ctx.apiBase ?? API).replace(/\/+$/, "");
}

/** One Bot API call. The token is a placeholder in the path; errors name the method, never the URL. */
async function call(ctx: Ctx, method: string, body: Record<string, unknown> | FormData = {}): Promise<any> {
  const form = body instanceof FormData;
  let response: Response;
  try {
    response = await ctx.fetch(`${base(ctx)}/bot${ctx.secret("botToken")}/${method}`, {
      method: "POST",
      ...(form ? { body } : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
  } catch (error) {
    if ((error as Error)?.name === "EgressBlockedError") throw new SendError((error as Error).message, { permanent: true });
    // The request may have reached Telegram: the outcome is unknown.
    throw new SendError(`Telegram ${method} failed: ${(error as Error)?.name ?? "network error"}`, { permanent: false, uncertain: true });
  }
  const answer = (await response.json().catch(() => ({}))) as TelegramAnswer;
  if (answer.ok) return answer.result;
  const status = response.status;
  const description = answer.description ?? "";
  if (status === 401 || (status === 404 && method === "getMe")) {
    throw new CredentialRevokedError(`Telegram ${method}: the bot token was rejected (HTTP ${status})`);
  }
  const retryAfter = answer.parameters?.retry_after;
  throw new SendError(`Telegram ${method} failed: HTTP ${status}${description ? ` ${description}` : ""}`, {
    permanent: status >= 400 && status < 500 && status !== 429,
    ...(retryAfter ? { retryAfterMs: retryAfter * 1000 } : {}),
    code: description.includes("can't parse entities") ? "parse_entities" : status === 403 ? "forbidden" : undefined,
  });
}

function chatTarget(to: Target): { chat_id: string; message_thread_id?: number } {
  const thread = to.thread && to.thread !== "new" ? Number(to.thread) : undefined;
  return { chat_id: to.conversation, ...(thread && Number.isSafeInteger(thread) ? { message_thread_id: thread } : {}) };
}

function inlineKeyboard(actions: { label: string; value: string }[], link?: { label: string; url: string }) {
  // Telegram's callback_data is at most 64 bytes. A link is a URL button: verbatim, never through the HTML text.
  return {
    inline_keyboard: [
      ...(link ? [[{ text: link.label.slice(0, 64), url: link.url }]] : []),
      ...actions.map(action => [{ text: action.label.slice(0, 64), callback_data: action.value.slice(0, 64) }]),
    ],
  };
}

/** A card as Telegram text and keyboard: its link a URL button, so the HTML rendering can't touch it (`a_b_c`). */
function cardMessage(card: Card): { markdown: string; extra: Record<string, unknown> } {
  const actions = card.actions ?? [];
  return {
    markdown: cardToMarkdown({ ...card, actions: [], link: undefined }),
    extra: actions.length || card.link ? { reply_markup: inlineKeyboard(actions, card.link) } : {},
  };
}

/** Send HTML; if Telegram rejects the entities, send the same text plain, and log that it did. */
async function sendText(ctx: Ctx, to: Target, markdown: string, extra: Record<string, unknown> = {}): Promise<any> {
  try {
    return await call(ctx, "sendMessage", {
      ...chatTarget(to), text: markdownToTelegramHtml(markdown), parse_mode: "HTML",
      link_preview_options: { is_disabled: true }, ...extra,
    });
  } catch (error) {
    if (!(error instanceof SendError) || error.code !== "parse_entities") throw error;
    ctx.log("render_plain_text", { method: "sendMessage" });
    return call(ctx, "sendMessage", { ...chatTarget(to), text: markdown, link_preview_options: { is_disabled: true }, ...extra });
  }
}

function parseUpdate(update: any, account: Record<string, string>): InboundEvent | null {
  if (typeof update?.update_id !== "number") return null;
  const id = `tg:${update.update_id}`;
  const callback = update.callback_query;
  if (callback) {
    const message = callback.message;
    if (!message?.chat || !callback.from || typeof callback.data !== "string") return null;
    const name = [callback.from.first_name, callback.from.last_name].filter((v: unknown) => typeof v === "string").join(" ");
    return {
      id,
      kind: "action",
      conversation: { id: String(message.chat.id), type: message.chat.type === "private" ? "dm" : "group", ...(typeof message.chat.title === "string" ? { title: message.chat.title } : {}) },
      ...(message.is_topic_message && message.message_thread_id ? { thread: { id: String(message.message_thread_id), isNew: false } } : {}),
      sender: {
        id: String(callback.from.id), ...(callback.from.username ? { handle: `@${callback.from.username}` } : {}),
        ...(name ? { name } : {}), isBot: Boolean(callback.from.is_bot), verified: true,
      },
      mentionsBot: true,
      text: "",
      files: [],
      action: { id: String(callback.id), value: callback.data, messageRef: `${message.chat.id}:${message.message_id}` },
      at: Date.now(),
    };
  }
  const message = update.message;
  if (!message?.chat || !message.from) return null;
  const text: string = typeof message.text === "string" ? message.text : typeof message.caption === "string" ? message.caption : "";
  const files: InboundFile[] = [];
  const add = (file: any, name: string, contentType?: string) => {
    if (typeof file?.file_id !== "string" || files.some(entry => entry.ref === file.file_id)) return;
    files.push({ ref: file.file_id, name, ...(typeof file.file_size === "number" ? { size: file.file_size } : {}), ...(contentType ? { contentType } : {}) });
  };
  // Telegram sends each photo in several sizes, smallest first: take the largest.
  if (Array.isArray(message.photo)) add(message.photo.at(-1), "photo.jpg", "image/jpeg");
  for (const kind of FILE_KINDS) {
    const file = message[kind];
    const type = typeof file?.mime_type === "string" ? file.mime_type : undefined;
    add(file, typeof file?.file_name === "string" ? file.file_name : `${kind}${type ? `.${type.split("/")[1]}` : ""}`, type);
  }
  if (!text && !files.length) return null;
  const name = [message.from.first_name, message.from.last_name].filter((v: unknown) => typeof v === "string").join(" ");
  const username = account.username?.toLowerCase();
  const mentionsBot = message.chat.type === "private" ||
    (username ? text.toLowerCase().includes(`@${username}`) : false) ||
    (account.id ? String(message.reply_to_message?.from?.id ?? "") === account.id : false);
  const commandMatch = /^\/([a-z0-9_]{1,32})(?:@(\w+))?(?:\s+([\s\S]*))?$/i.exec(text.trim());
  const command = commandMatch && (!commandMatch[2] || commandMatch[2].toLowerCase() === username)
    ? { name: commandMatch[1]!.toLowerCase(), arg: (commandMatch[3] ?? "").trim() }
    : undefined;
  const cleanText = username ? text.replace(new RegExp(`@${username}\\b`, "ig"), "").trim() : text;
  return {
    id,
    kind: command ? "command" : "message",
    conversation: {
      id: String(message.chat.id),
      type: message.chat.type === "private" ? "dm" : message.chat.type === "channel" ? "channel" : "group",
      ...(typeof message.chat.title === "string" ? { title: message.chat.title } : {}),
    },
    ...(message.is_topic_message && message.message_thread_id ? { thread: { id: String(message.message_thread_id), isNew: false } } : {}),
    sender: {
      id: String(message.from.id), ...(message.from.username ? { handle: `@${message.from.username}` } : {}),
      ...(name ? { name } : {}), isBot: Boolean(message.from.is_bot), verified: true,
    },
    mentionsBot,
    // cleanText can remove the @ and hostname from URL credentials.
    runTitle: runTitle(text, "telegram"),
    text: cleanText,
    files,
    ...(command ? { command } : {}),
    at: typeof message.date === "number" ? message.date * 1000 : Date.now(),
  };
}

export const telegramAdapter: ChannelAdapter = {
  manifest: TELEGRAM_MANIFEST,

  async connect(ctx, webhook) {
    let me: any;
    try {
      me = await call(ctx, "getMe");
    } catch (error) {
      throw new SendError(`Telegram rejected the bot token (${(error as Error).message})`, { permanent: true, code: "invalid_credentials" });
    }
    if (!me?.is_bot) throw new SendError("Telegram getMe did not return a bot", { permanent: true, code: "invalid_credentials" });
    await call(ctx, "setWebhook", {
      url: webhook.url,
      secret_token: webhook.secret,
      allowed_updates: ["message", "callback_query"],
      max_connections: 40,
    });
    return { account: { id: String(me.id), ...(me.username ? { username: String(me.username) } : {}), ...(me.first_name ? { name: String(me.first_name) } : {}) } };
  },

  async disconnect(ctx) {
    await call(ctx, "deleteWebhook");
  },

  async verify(_ctx, req, webhookSecret) {
    const header = req.headers["x-telegram-bot-api-secret-token"] ?? "";
    return header.length > 0 && constantTimeEqual(header, webhookSecret);
  },

  async parse(ctx, req) {
    let update: unknown;
    try {
      update = JSON.parse(req.body);
    } catch {
      return { events: [], respond: { status: 400, body: "invalid json" } };
    }
    const event = parseUpdate(update, ctx.account);
    return { events: event ? [event] : [] };
  },

  async fetchFile(ctx, ref) {
    const found = await call(ctx, "getFile", { file_id: ref });
    if (typeof found?.file_path !== "string" || found.file_path.includes("..")) throw new Error("Telegram getFile gave no usable path");
    if (typeof found.file_size === "number" && found.file_size > MAX_DOWNLOAD_BYTES) throw new Error("Telegram file is over 20 MB");
    // Only ever from Telegram's own file host (ctx.fetch enforces the manifest's hosts).
    return ctx.fetch(`${base(ctx)}/file/bot${ctx.secret("botToken")}/${found.file_path}`);
  },

  async send(ctx, to, part) {
    if (part.type === "text") {
      const sent = await sendText(ctx, to, part.markdown);
      return { ref: `${to.conversation}:${sent.message_id}` };
    }
    if (part.type === "card") {
      const { markdown, extra } = cardMessage(part.card);
      const sent = await sendText(ctx, to, markdown, extra);
      return { ref: `${to.conversation}:${sent.message_id}` };
    }
    const file = part.file;
    const as = async (method: "sendPhoto" | "sendDocument") => {
      const form = new FormData();
      const target = chatTarget(to);
      form.set("chat_id", target.chat_id);
      if (target.message_thread_id) form.set("message_thread_id", String(target.message_thread_id));
      if (part.caption) form.set("caption", part.caption.slice(0, 1024));
      form.set(method === "sendPhoto" ? "photo" : "document", new Blob([file.data], { type: file.contentType }), file.name);
      return call(ctx, method, form);
    };
    if (file.data.byteLength > MAX_FILE_BYTES) throw new SendError("File is over Telegram's 50 MB limit", { permanent: true, code: "file_too_large" });
    // Images Telegram can show go as photos; one it refuses (by its dimensions) goes as a document, and is logged.
    let sent: any;
    if (PHOTO_TYPES.includes(file.contentType) && file.data.byteLength <= MAX_PHOTO_BYTES) {
      try {
        sent = await as("sendPhoto");
      } catch (error) {
        if (!(error instanceof SendError) || !error.permanent) throw error;
        ctx.log("photo_sent_as_document", {});
        sent = await as("sendDocument");
      }
    } else {
      sent = await as("sendDocument");
    }
    return { ref: `${to.conversation}:${sent.message_id}` };
  },

  async edit(ctx, to, ref, part) {
    const messageId = Number(ref.slice(ref.lastIndexOf(":") + 1));
    const card = part.type === "card" ? cardMessage(part.card) : null;
    const markdown = part.type === "text" ? part.markdown : part.type === "card" ? card!.markdown : part.caption ?? "";
    const replyMarkup = card?.extra ?? {};
    try {
      await call(ctx, "editMessageText", {
        chat_id: to.conversation, message_id: messageId, text: markdownToTelegramHtml(markdown), parse_mode: "HTML",
        link_preview_options: { is_disabled: true }, ...replyMarkup,
      });
    } catch (error) {
      // An edit to the same text is a no-op Telegram reports as an error.
      if (error instanceof SendError && /message is not modified/.test(error.message)) return;
      if (error instanceof SendError && error.code === "parse_entities") {
        ctx.log("render_plain_text", { method: "editMessageText" });
        await call(ctx, "editMessageText", { chat_id: to.conversation, message_id: messageId, text: markdown, ...replyMarkup });
        return;
      }
      throw error;
    }
  },

  async delete(ctx, to, ref) {
    await call(ctx, "deleteMessage", { chat_id: to.conversation, message_id: Number(ref.slice(ref.lastIndexOf(":") + 1)) });
  },

  async typing(ctx, to, status) {
    // No status line to clear: the typing indicator ends by itself.
    if (status === "") return;
    await call(ctx, "sendChatAction", { ...chatTarget(to), action: "typing" });
  },

  // sendMessageDraft streams a draft bubble in private chats only; a group answers null and the core edits instead.
  stream: {
    async start(ctx, to, firstMarkdown) {
      if (to.meta?.chatType !== "dm") return null;
      const draftId = 1 + Math.floor(Math.random() * 2_000_000_000);
      await call(ctx, "sendMessageDraft", { chat_id: to.conversation, draft_id: draftId, text: firstMarkdown.slice(0, 4096) || "…" });
      return { ref: String(draftId) };
    },
    async append(ctx, to, ref, update) {
      await call(ctx, "sendMessageDraft", { chat_id: to.conversation, draft_id: Number(ref), text: update.full.slice(0, 4096) });
    },
    async end(_ctx, _to, ref) {
      // A draft is not a message: the reply itself is sent by the core.
      return { ref, sendFinal: true };
    },
  },

  async sendPrivate(ctx, _to, userId, part) {
    if (part.type === "file") throw new SendError("Telegram can't send a file privately here", { permanent: true });
    // Never `to`: a private part goes to the user's own chat, whatever conversation it was asked in.
    if (!/^\d{1,20}$/.test(userId)) throw new SendError("Not a Telegram user id", { permanent: true });
    const to: Target = { conversation: userId };
    if (part.type === "text") return { ref: `${userId}:${(await sendText(ctx, to, part.markdown)).message_id}` };
    const { markdown, extra } = cardMessage(part.card);
    const sent = await sendText(ctx, to, markdown, extra);
    return { ref: `${userId}:${sent.message_id}` };
  },

  async ackAction(ctx, event, text, options) {
    if (!event.action) return;
    const answered = call(ctx, "answerCallbackQuery", { callback_query_id: event.action.id, ...(text ? { text: text.slice(0, 200) } : {}), ...(text && options?.tell ? { show_alert: true } : {}) });
    if (!options?.replace || !text) return void await answered;
    // A query too old to answer (the answer took a while) must not keep the card and its link: replace it anyway.
    await answered.catch(() => {});
    // The card the button was on: its text replaced and its buttons gone.
    const ref = event.action.messageRef;
    const at = ref.lastIndexOf(":");
    await call(ctx, "editMessageText", {
      chat_id: ref.slice(0, at), message_id: Number(ref.slice(at + 1)), text: markdownToTelegramHtml(text), parse_mode: "HTML",
    });
  },

  pairLink(account, code) {
    return account.username ? `https://t.me/${account.username}?start=${code}` : null;
  },
};

export const telegramInternals = { parseUpdate, TOKEN };
export type { OutboundPart };
