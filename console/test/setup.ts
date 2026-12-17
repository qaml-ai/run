import { afterEach } from "vitest";
import { resetAgentIndex, setAgentIndexSource } from "@/lib/agent-index";

// Page fixtures return v2 wire responses, and selectApi(true) picks the v3 session list for v3 tests.
setAgentIndexSource();

// jsdom lacks the browser APIs the console's animated motifs use.
window.matchMedia ??= (query: string) => ({
  matches: false, media: query, onchange: null,
  addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
});
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
globalThis.IntersectionObserver ??= class { root = null; rootMargin = ""; thresholds = []; observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } } as unknown as typeof IntersectionObserver;
// jsdom has no 2D canvas; the dither art draws nothing without one.
HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;

// The shared chat follows streamed content and links to pending inputs.
Element.prototype.scrollTo ??= function () {};
Element.prototype.scrollIntoView ??= function () {};
// jsdom lacks CSS.escape, which the invite list uses to scroll to a newly invited address.
if (!globalThis.CSS?.escape) {
  const escape = (value: string) =>
    Array.from(value, char => "\\" + (char.codePointAt(0) || 0xfffd).toString(16) + " ").join("");
  Object.assign(globalThis, { CSS: { ...globalThis.CSS, escape } });
}

// Base UI forwards switch clicks to the form input with a PointerEvent.
window.PointerEvent ??= class PointerEvent extends MouseEvent {
  readonly pointerType: string;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerType = init.pointerType ?? "";
  }
} as typeof PointerEvent;

// The console keeps one agent list for every page and the sidebar: each test starts without one.
afterEach(() => resetAgentIndex());
