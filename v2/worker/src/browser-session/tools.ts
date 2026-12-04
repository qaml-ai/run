/**
 * The model-facing browser session tools: schemas, argument parsing, and results as text (plus an image for a
 * screenshot). Modelled on Playwright MCP: an accessibility snapshot whose interactive elements carry refs (`e12`),
 * actions by ref, and after each action a short result with what changed in the snapshot.
 *
 * `browser_snapshot`, `browser_screenshot` and `browser_extract` keep their stateless form (`url`: one Quick Action);
 * with `session` (or no `url` while a session is open) they act on the session's page.
 */
import * as Schema from "effect/Schema";
import type { LlmToolSchema } from "../types.ts";
import { ApiError } from "../types.ts";
import type { ActionContext, ActionOutcome, BrowserSessionManager } from "./manager.ts";

const session = { type: "string", description: "Session id from browser_open (optional while exactly one session is open)" };
const ref = (what = "Element") => ({ type: "string", description: `${what} ref from the latest snapshot, e.g. "e12"` });
const timeoutMs = { type: "number", description: "Timeout in ms (default 30000, max 120000)" };

export const SESSION_TOOL_NAMES = [
  "browser_open",
  "browser_close",
  "browser_sessions",
  "browser_navigate",
  "browser_back",
  "browser_forward",
  "browser_reload",
  "browser_click",
  "browser_type",
  "browser_fill",
  "browser_select",
  "browser_hover",
  "browser_press",
  "browser_scroll",
  "browser_drag",
  "browser_upload",
  "browser_wait",
  "browser_tabs",
  "browser_dialog",
  "browser_console",
  "browser_network",
  "browser_download",
  "browser_evaluate",
  "browser_live_view",
] as const;

/** Tools that act on a session when called with `session` (or without `url` while one is open). */
export const DUAL_MODE_TOOL_NAMES = ["browser_snapshot", "browser_screenshot", "browser_extract"] as const;

export type SessionToolName = (typeof SESSION_TOOL_NAMES)[number] | (typeof DUAL_MODE_TOOL_NAMES)[number];

export const SESSION_TOOL_SCHEMAS: LlmToolSchema[] = [
  {
    name: "browser_open",
    description:
      "Open an interactive browser session that keeps its state (tabs, cookies, logins, page) across tool calls. Then: browser_snapshot for the page's elements with refs, browser_click / browser_type / browser_fill by ref, browser_navigate, browser_wait, browser_screenshot. Engine kitesurf (default, free, fast) or chromium (full browser: video, WebGL, bot challenges, Live View for a human, file chooser uploads that must be real). A named profile keeps logins between sessions. Close with browser_close.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Optional first page (http(s), or a data:text/html page)" },
        engine: { type: "string", enum: ["kitesurf", "chromium"], description: "Browser Run engine (default: the agent's browser.engine, else kitesurf); leave out on an agent with its own (cdp) browser" },
        name: { type: "string", description: "Optional session id to use (letters, digits, _ and -); default a generated one" },
        viewport: { type: "object", properties: { width: { type: "number" }, height: { type: "number" } }, description: "Viewport in CSS pixels (default 1280x720); kept on every reconnect" },
        deviceScaleFactor: { type: "number", description: "1 to 3 (default 1)" },
        mobile: { type: "boolean", description: "Emulate a mobile device (touch, meta viewport)" },
        userAgent: { type: "string", description: "User agent override" },
        colorScheme: { type: "string", enum: ["light", "dark"] },
        profile: { type: "string", description: "Named profile: its saved cookies and localStorage are loaded now and saved when the session closes (logins that survive between sessions)" },
        ephemeral: { type: "boolean", description: "Close the session when this run ends (default false: the session is kept across runs until browser_close or its idle timeout)" },
        idleTimeoutSeconds: { type: "number", description: "Close after this long unused (30-1200, default 300). Every session also closes 4 hours after it opened" },
        timeoutMs,
      },
    },
  },
  {
    name: "browser_close",
    description: "Close a browser session (saving its profile, if it has one). Sessions stay open across runs until closed, idle for their timeout, or 4 hours old, and an open browser is billed until it closes: close one you are done with.",
    parameters: { type: "object", properties: { session, saveProfile: { type: "boolean", description: "Save the profile (default true when the session has one)" } } },
  },
  {
    name: "browser_sessions",
    description: "List this agent's browser sessions (open and recently closed) and its saved profiles. Pass deleteProfile to delete a saved profile.",
    parameters: { type: "object", properties: { deleteProfile: { type: "string", description: "Name of a saved profile to delete" } } },
  },
  {
    name: "browser_navigate",
    description: "Go to a URL in the session's current tab and return the page's snapshot.",
    parameters: { type: "object", properties: { session, url: { type: "string", description: "http(s) URL (or data:text/html)" }, timeoutMs }, required: ["url"] },
  },
  { name: "browser_back", description: "Go back in the current tab's history.", parameters: { type: "object", properties: { session, timeoutMs } } },
  { name: "browser_forward", description: "Go forward in the current tab's history.", parameters: { type: "object", properties: { session, timeoutMs } } },
  { name: "browser_reload", description: "Reload the current page.", parameters: { type: "object", properties: { session, timeoutMs } } },
  {
    name: "browser_click",
    description: "Click an element by its snapshot ref (real mouse events at the element's center). Returns what changed on the page.",
    parameters: {
      type: "object",
      properties: {
        session,
        ref: ref(),
        doubleClick: { type: "boolean" },
        button: { type: "string", enum: ["left", "right", "middle"] },
        modifiers: { type: "array", items: { type: "string", enum: ["Alt", "Control", "Meta", "Shift"] } },
        force: { type: "boolean", description: "Click even if another element covers it, or it is disabled" },
      },
      required: ["ref"],
    },
  },
  {
    name: "browser_type",
    description: "Type text into an editable element by ref (keyboard input, as a person types). clear replaces its current text; submit presses Enter after.",
    parameters: {
      type: "object",
      properties: {
        session,
        ref: ref(),
        text: { type: "string" },
        clear: { type: "boolean", description: "Select and delete the current text first" },
        submit: { type: "boolean", description: "Press Enter after typing" },
        slowly: { type: "boolean", description: "One key event per character (for pages that react to each key)" },
      },
      required: ["ref", "text"],
    },
  },
  {
    name: "browser_fill",
    description: "Set the values of several form fields at once by ref: a string sets a text field's value (firing input and change), a boolean checks or unchecks a checkbox or radio.",
    parameters: {
      type: "object",
      properties: {
        session,
        fields: {
          type: "array",
          items: { type: "object", properties: { ref: ref("Field"), value: { description: "string, or boolean for a checkbox" } }, required: ["ref", "value"] },
        },
      },
      required: ["fields"],
    },
  },
  {
    name: "browser_select",
    description: "Select option(s) of a <select> by ref, by option value or label.",
    parameters: { type: "object", properties: { session, ref: ref("Select"), values: { type: "array", items: { type: "string" } } }, required: ["ref", "values"] },
  },
  { name: "browser_hover", description: "Move the mouse over an element by ref.", parameters: { type: "object", properties: { session, ref: ref() }, required: ["ref"] } },
  {
    name: "browser_press",
    description: "Press a key or combination (Enter, Tab, Escape, Backspace, ArrowDown, PageDown, Control+a, a single character), optionally after focusing an element by ref.",
    parameters: { type: "object", properties: { session, key: { type: "string" }, ref: ref("Optional element") }, required: ["key"] },
  },
  {
    name: "browser_scroll",
    description: "Scroll the page (or a scrollable element by ref) up/down/left/right by an amount in pixels (default most of a screen), or scroll toRef into view.",
    parameters: {
      type: "object",
      properties: { session, direction: { type: "string", enum: ["up", "down", "left", "right"] }, amount: { type: "number" }, ref: ref("Scrollable element"), toRef: ref("Element to bring into view") },
    },
  },
  { name: "browser_drag", description: "Drag one element onto another by ref (mouse press, move, release).", parameters: { type: "object", properties: { session, from: ref("Source"), to: ref("Target") }, required: ["from", "to"] } },
  {
    name: "browser_upload",
    description: "Attach workspace files to an <input type=file> by ref (as if chosen in the file picker).",
    parameters: { type: "object", properties: { session, ref: ref("File input"), paths: { type: "array", items: { type: "string" }, description: "Workspace (repository) paths" } }, required: ["ref", "paths"] },
  },
  {
    name: "browser_wait",
    description: "Wait until text appears (text), disappears (textGone), a CSS selector is visible, the URL matches (substring or * glob), the network is idle, or a fixed time passes; fails with browser_wait_timeout naming what did not happen.",
    parameters: {
      type: "object",
      properties: { session, text: { type: "string" }, textGone: { type: "string" }, selector: { type: "string" }, url: { type: "string" }, networkIdle: { type: "boolean" }, time: { type: "number", description: "Seconds to wait (max 30)" }, timeoutMs },
    },
  },
  {
    name: "browser_tabs",
    description: "List, open (new, optionally at url), select, or close tabs of the session. Tabs are numbered from 1 as browser_tabs list shows them.",
    parameters: { type: "object", properties: { session, action: { type: "string", enum: ["list", "new", "select", "close"] }, index: { type: "number" }, url: { type: "string" } }, required: ["action"] },
  },
  {
    name: "browser_dialog",
    description: "Accept or dismiss the page's open alert, confirm, prompt or beforeunload dialog (the page waits until it is answered).",
    parameters: { type: "object", properties: { session, accept: { type: "boolean" }, promptText: { type: "string" } }, required: ["accept"] },
  },
  {
    name: "browser_console",
    description: "The page's console messages and uncaught errors since the last call (all: every one recorded on this connection). Secrets are redacted.",
    parameters: { type: "object", properties: { session, level: { type: "string", description: "Only this level (error, warning, log, info, debug)" }, all: { type: "boolean" }, limit: { type: "number" } } },
  },
  {
    name: "browser_network",
    description: "Recent requests of the session's pages: method, URL, type, status, size (filter by URL substring, type, or failed only). Secrets are redacted.",
    parameters: { type: "object", properties: { session, filter: { type: "string" }, type: { type: "string" }, failedOnly: { type: "boolean" }, includeHeaders: { type: "boolean" }, limit: { type: "number" } } },
  },
  {
    name: "browser_download",
    description: "Download a file (a link by ref, or a URL) with the page's cookies into the workspace at path (up to 10 MB).",
    parameters: { type: "object", properties: { session, ref: ref("Link"), url: { type: "string" }, path: { type: "string", description: "Workspace path to save to" } }, required: ["path"] },
  },
  {
    name: "browser_evaluate",
    description: "Run JavaScript in the page and return its JSON result: an expression, a function (no arguments), or with ref a function taking that element. Off unless the agent allows it (browser.evaluate).",
    parameters: { type: "object", properties: { session, expression: { type: "string" }, function: { type: "string", description: 'e.g. "(el) => el.getBoundingClientRect().width"' }, ref: ref("Optional element") } },
  },
  {
    name: "browser_live_view",
    description:
      "A short-lived Browser Run Live View link (Chromium sessions) a person can open to watch or take over this browser, e.g. to solve a CAPTCHA or enter a 2FA code. Pass instructions to start a handoff the person marks Done. Give the link to the person with ask_human, then snapshot after they reply.",
    parameters: {
      type: "object",
      properties: {
        session,
        mode: { type: "string", enum: ["tab", "full", "devtools"], description: "tab (default): one page, interactive" },
        expiresInSeconds: { type: "number", description: "How long the link can be opened (60-3600, default 600)" },
        instructions: { type: "string", description: "What the person should do (starts a Browser Run handoff)" },
        handoffTimeoutSeconds: { type: "number" },
      },
    },
  },
];

/** Properties the dual-mode tools take for their session form (merged into their stateless schemas). */
export const DUAL_MODE_SESSION_PROPERTIES: Record<(typeof DUAL_MODE_TOOL_NAMES)[number], Record<string, unknown>> = {
  browser_snapshot: {
    session,
    ref: ref("Optional subtree"),
    offset: { type: "number", description: "Session snapshot: first line to show (from the previous result's next offset)" },
  },
  browser_screenshot: { session, ref: ref("Optional element to capture") },
  browser_extract: {
    session,
    ref: ref("Optional element"),
    format: { type: "string", enum: ["text", "markdown", "html"], description: "Session extract: text (default), markdown or html of the page or element" },
    offset: { type: "number" },
  },
};

export const DUAL_MODE_DESCRIPTIONS: Record<(typeof DUAL_MODE_TOOL_NAMES)[number], string> = {
  browser_snapshot:
    " With `session` (or no url while a session is open): the session page's accessibility snapshot, one element per line, interactive ones with a ref (e.g. [ref=e12]) for browser_click, browser_type and the rest; long pages are paged with offset.",
  browser_screenshot: " With `session` (or no url while a session is open): a screenshot of the session's page (or of one element by ref), returned as an image.",
  browser_extract: " With `session` (or no url while a session is open): the text, markdown or HTML of the session's page or of one element by ref.",
};

/** Whether a dual-mode call is for a session: `session` given, or no `url` while one is open. */
export function isSessionCall(manager: BrowserSessionManager, args: Record<string, unknown>): boolean {
  if (args.session !== undefined && args.url !== undefined) {
    throw new ApiError(400, "invalid_request", "pass `session` (act on an open session) or `url` (one stateless page load), not both");
  }
  if (args.session !== undefined) return true;
  if (args.url !== undefined) return false;
  return manager.store.listOpen().length > 0;
}

const isString = Schema.is(Schema.String);
const isFiniteNumber = Schema.is(Schema.Finite);
const isBoolean = Schema.is(Schema.Boolean);
const str = (value: unknown) => isString(value) ? value : undefined;
const num = (value: unknown) => isFiniteNumber(value) ? value : undefined;
const bool = (value: unknown) => isBoolean(value) ? value : undefined;

export interface SessionToolResult {
  content: Array<{ type: "text"; text: string } | { type: "image"; mimeType: string; data: string }>;
}

export function formatOutcome(o: ActionOutcome): SessionToolResult {
  const s = o.session;
  const where = s.provider === "cdp" ? "the account's CDP browser" : `Browser Run ${s.engine}`;
  const head = [
    o.summary,
    `[session ${s.id} · ${where} · engine ${s.engine}${s.tab ? ` · tab ${s.tab.index}/${s.tab.count}` : ""}${s.url ? ` · ${s.url.slice(0, 200)}` : ""}${s.title ? ` · ${JSON.stringify(s.title.slice(0, 100))}` : ""}]`,
  ];
  for (const n of o.notes) head.push(`Note: ${n}`);
  let text = head.join("\n");
  if (o.body !== undefined) text += `\n\n${o.body}`;
  if (o.snapshot && o.snapshot.mode !== "none") {
    text +=
      o.snapshot.mode === "diff"
        ? `\n\n### Page changes since the last snapshot\n${o.snapshot.text}`
        : `\n\n### Page snapshot${o.snapshot.nextOffset !== undefined ? ` (first ${o.snapshot.nextOffset} of ${o.snapshot.totalLines} lines; browser_snapshot with offset ${o.snapshot.nextOffset} for more)` : ""}\n${o.snapshot.text}`;
  }
  const content: SessionToolResult["content"] = [{ type: "text", text }];
  if (o.image) content.push({ type: "image", mimeType: o.image.mimeType, data: o.image.base64 });
  return { content };
}

export async function executeSessionTool(manager: BrowserSessionManager, name: SessionToolName, args: Record<string, unknown>, ctx: ActionContext): Promise<SessionToolResult> {
  const sessionArg = args.session;
  const timeoutMs = num(args.timeoutMs);
  const outcome = async (result: Promise<ActionOutcome>) => formatOutcome(await result);
  const text = (t: string): SessionToolResult => ({ content: [{ type: "text", text: t }] });
  switch (name) {
    case "browser_open": {
      const vp = args.viewport as { width?: unknown; height?: unknown } | undefined;
      return outcome(manager.open({
        name: str(args.name),
        engine: args.engine as "kitesurf" | "chromium" | undefined,
        url: str(args.url),
        viewport: vp && typeof vp === "object" ? { width: Number(vp.width), height: Number(vp.height) } : undefined,
        deviceScaleFactor: num(args.deviceScaleFactor),
        mobile: bool(args.mobile),
        userAgent: str(args.userAgent),
        colorScheme: args.colorScheme === "light" || args.colorScheme === "dark" ? args.colorScheme : undefined,
        profile: args.profile as string | undefined,
        ephemeral: bool(args.ephemeral),
        idleTimeoutSeconds: num(args.idleTimeoutSeconds),
        timeoutMs,
      }, ctx));
    }
    case "browser_close":
      return text(await manager.closeByTool(sessionArg, { saveProfile: bool(args.saveProfile) }, ctx.runId));
    case "browser_sessions": {
      const profile = str(args.deleteProfile);
      let note = "";
      if (profile) note = manager.deleteProfile(profile) ? `Deleted profile '${profile}'.\n` : `No profile '${profile}'.\n`;
      return text(note + JSON.stringify(manager.list(), null, 1));
    }
    case "browser_navigate":
      return outcome(manager.navigate(sessionArg, ctx, { url: String(args.url ?? ""), timeoutMs }));
    case "browser_back":
    case "browser_forward":
    case "browser_reload":
      return outcome(manager.history(sessionArg, ctx, { direction: name === "browser_back" ? "back" : name === "browser_forward" ? "forward" : "reload", timeoutMs }));
    case "browser_click":
      return outcome(manager.click(sessionArg, ctx, {
        ref: args.ref as string,
        doubleClick: bool(args.doubleClick),
        button: args.button === "right" || args.button === "middle" || args.button === "left" ? args.button : undefined,
        modifiers: Array.isArray(args.modifiers) ? args.modifiers as string[] : undefined,
        force: bool(args.force),
      }));
    case "browser_type":
      return outcome(manager.type(sessionArg, ctx, {
        ref: args.ref as string,
        text: args.text as string,
        submit: bool(args.submit),
        slowly: bool(args.slowly),
        clear: bool(args.clear),
      }));
    case "browser_fill":
      return outcome(manager.fill(sessionArg, ctx, { fields: args.fields as Array<{ ref: string; value: string | boolean }> }));
    case "browser_select":
      return outcome(manager.select(sessionArg, ctx, { ref: args.ref as string, values: args.values as string[] }));
    case "browser_hover":
      return outcome(manager.hover(sessionArg, ctx, { ref: args.ref as string }));
    case "browser_press":
      return outcome(manager.press(sessionArg, ctx, { key: args.key as string, ref: args.ref as string | undefined }));
    case "browser_scroll":
      return outcome(manager.scroll(sessionArg, ctx, {
        ref: args.ref as string | undefined,
        toRef: args.toRef as string | undefined,
        direction: args.direction === "up" || args.direction === "down" || args.direction === "left" || args.direction === "right" ? args.direction : undefined,
        amount: num(args.amount),
      }));
    case "browser_drag":
      return outcome(manager.drag(sessionArg, ctx, { from: args.from as string, to: args.to as string }));
    case "browser_upload":
      return outcome(manager.upload(sessionArg, ctx, { ref: args.ref as string, paths: args.paths as string[] }));
    case "browser_wait":
      return outcome(manager.wait(sessionArg, ctx, {
        text: args.text === undefined ? undefined : String(args.text),
        textGone: args.textGone === undefined ? undefined : String(args.textGone),
        selector: args.selector === undefined ? undefined : String(args.selector),
        url: args.url === undefined ? undefined : String(args.url),
        networkIdle: bool(args.networkIdle),
        time: num(args.time),
        timeoutMs,
      }));
    case "browser_tabs": {
      const action = args.action === "new" || args.action === "select" || args.action === "close" ? args.action : "list";
      return outcome(manager.tabs(sessionArg, ctx, { action, index: num(args.index), url: str(args.url) }));
    }
    case "browser_dialog":
      return outcome(manager.dialog(sessionArg, ctx, { accept: args.accept === true, promptText: str(args.promptText) }));
    case "browser_console":
      return outcome(manager.console(sessionArg, ctx, { level: str(args.level), all: bool(args.all), limit: num(args.limit) }));
    case "browser_network":
      return outcome(manager.network(sessionArg, ctx, {
        filter: str(args.filter),
        type: str(args.type),
        failedOnly: bool(args.failedOnly),
        includeHeaders: bool(args.includeHeaders),
        limit: num(args.limit),
      }));
    case "browser_download":
      return outcome(manager.download(sessionArg, ctx, { path: String(args.path ?? ""), ref: args.ref as string | undefined, url: str(args.url) }));
    case "browser_evaluate":
      return outcome(manager.evaluate(sessionArg, ctx, { expression: str(args.expression), function: str(args.function), ref: args.ref as string | undefined }));
    case "browser_live_view":
      return outcome(manager.liveView(sessionArg, ctx, {
        mode: args.mode === "tab" || args.mode === "full" || args.mode === "devtools" ? args.mode : undefined,
        expiresInSeconds: num(args.expiresInSeconds),
        instructions: str(args.instructions),
        handoffTimeoutSeconds: num(args.handoffTimeoutSeconds),
      }));
    case "browser_snapshot":
      return outcome(manager.snapshot(sessionArg, ctx, { offset: num(args.offset), maxChars: num(args.maxChars), ref: args.ref as string | undefined }));
    case "browser_screenshot":
      return outcome(manager.screenshot(sessionArg, ctx, {
        ref: args.ref as string | undefined,
        fullPage: bool(args.fullPage),
        format: args.format === "png" || args.format === "jpeg" || args.format === "webp" ? args.format : undefined,
        quality: num(args.quality),
        path: str(args.path),
      }));
    case "browser_extract":
      return outcome(manager.extract(sessionArg, ctx, {
        ref: args.ref as string | undefined,
        format: args.format === "text" || args.format === "markdown" || args.format === "html" ? args.format : undefined,
        offset: num(args.offset),
        maxChars: num(args.maxChars),
      }));
  }
}
