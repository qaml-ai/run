import { afterEach } from "vitest";
import { resetAgentIndex } from "@/lib/agent-index";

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
