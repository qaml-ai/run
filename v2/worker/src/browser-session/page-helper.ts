/**
 * The in-page half of browser sessions: one script, evaluated with `Runtime.evaluate`, that installs a helper on the
 * page's window (under a symbol, not a DOM attribute, so the app's own markup is untouched) and runs one operation.
 *
 * The helper keeps the element refs (`e1`, `e2`, ...) of the snapshots it took: an element keeps its ref for as long as
 * the document lives, so a ref the model read stays valid across actions until the page navigates or the element
 * leaves the DOM. A ref that no longer resolves answers `{ error: "stale_ref" }`, never a guess at a similar element.
 *
 * Every call is `/*camelrun:<op>*\/(<helper>)(<op>, <args>)`; the marker lets the stub CDP server in the tests answer
 * by operation. The script must run on Chromium and on Kitesurf (both run the same ES2020 subset).
 */

export type PageOp =
  | "snapshot"
  | "point"
  | "focus"
  | "fill"
  | "select"
  | "check"
  | "scroll"
  | "text"
  | "markdown"
  | "html"
  | "rect"
  | "wait"
  | "upload"
  | "download"
  | "state"
  | "storage"
  | "seedStorage"
  | "element";

/** The helper, as source. Kept as plain JavaScript in a template so it can be shipped as is. */
const HELPER_SOURCE = String.raw`function (op, args, floor) {
  var SYM = "__camelrunBrowser";
  var w = window;
  var h = w[SYM];
  if (!h) {
    // Numbering continues after the highest ref the session ever issued, so a ref from an earlier document can never
    // name an element of this one: it is stale, not a different element.
    h = { n: floor || 0, refs: new Map(), ids: new WeakMap() };
    try { Object.defineProperty(w, SYM, { value: h, enumerable: false, configurable: true }); } catch (e) { w[SYM] = h; }
  }
  var MAX_NAME = 120;
  var clip = function (s, n) { s = String(s == null ? "" : s).replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
  var refOf = function (el) {
    var r = h.ids.get(el);
    if (!r) { r = "e" + (++h.n); h.ids.set(el, r); h.refs.set(r, typeof WeakRef === "function" ? new WeakRef(el) : { deref: function () { return el; } }); }
    return r;
  };
  var resolve = function (ref) {
    var wr = h.refs.get(String(ref));
    var el = wr && wr.deref();
    if (!el || !el.isConnected) return null;
    return el;
  };
  var visible = function (el) {
    if (!el.getClientRects || el.getClientRects().length === 0) {
      return el.tagName === "OPTION";
    }
    var cs = el.ownerDocument.defaultView.getComputedStyle(el);
    return cs.visibility !== "hidden" && cs.display !== "none";
  };
  var roleOf = function (el) {
    var explicit = el.getAttribute && el.getAttribute("role");
    if (explicit) return explicit.split(/\s+/)[0];
    var t = el.tagName;
    if (t === "A") return el.hasAttribute("href") ? "link" : "generic";
    if (t === "BUTTON" || t === "SUMMARY") return "button";
    if (t === "SELECT") return el.multiple || el.size > 1 ? "listbox" : "combobox";
    if (t === "OPTION") return "option";
    if (t === "TEXTAREA") return "textbox";
    if (t === "IMG") return el.getAttribute("alt") === "" ? "presentation" : "img";
    if (/^H[1-6]$/.test(t)) return "heading";
    if (t === "INPUT") {
      var ty = (el.getAttribute("type") || "text").toLowerCase();
      if (ty === "button" || ty === "submit" || ty === "reset" || ty === "image") return "button";
      if (ty === "checkbox") return "checkbox";
      if (ty === "radio") return "radio";
      if (ty === "range") return "slider";
      if (ty === "number") return "spinbutton";
      if (ty === "search") return "searchbox";
      if (ty === "file") return "button";
      if (ty === "hidden") return "none";
      return "textbox";
    }
    var map = { NAV: "navigation", MAIN: "main", HEADER: "banner", FOOTER: "contentinfo", ASIDE: "complementary", FORM: "form", UL: "list", OL: "list", LI: "listitem", TABLE: "table", TR: "row", TD: "cell", TH: "columnheader", P: "paragraph", DIALOG: "dialog", LABEL: "label", IFRAME: "iframe", FIELDSET: "group", LEGEND: "legend", BLOCKQUOTE: "blockquote", PRE: "code", HR: "separator", PROGRESS: "progressbar", ARTICLE: "article", SECTION: "region" };
    return map[t] || "generic";
  };
  var INTERACTIVE = { link: 1, button: 1, checkbox: 1, radio: 1, textbox: 1, searchbox: 1, combobox: 1, listbox: 1, option: 1, slider: 1, spinbutton: 1, switch: 1, tab: 1, menuitem: 1, menuitemcheckbox: 1, menuitemradio: 1, treeitem: 1, gridcell: 0 };
  var labelText = function (el) {
    var doc = el.ownerDocument;
    var lb = el.getAttribute("aria-labelledby");
    if (lb) {
      var parts = lb.split(/\s+/).map(function (id) { var n = doc.getElementById(id); return n ? n.textContent : ""; }).join(" ");
      if (parts.trim()) return parts;
    }
    var al = el.getAttribute("aria-label");
    if (al && al.trim()) return al;
    if (el.id && el.labels === undefined) {
      var l = doc.querySelector('label[for="' + (w.CSS && CSS.escape ? CSS.escape(el.id) : el.id) + '"]');
      if (l) return l.textContent;
    }
    if (el.labels && el.labels.length) {
      // A label's text without the control it wraps (a <select>'s options are not part of its name).
      return Array.prototype.map.call(el.labels, function (x) {
        if (!x.contains(el)) return x.textContent;
        var c = x.cloneNode(true);
        var drop = c.querySelectorAll("select, input, textarea, button");
        for (var d = 0; d < drop.length; d++) drop[d].remove();
        return c.textContent;
      }).join(" ");
    }
    return "";
  };
  var nameOf = function (el, role) {
    var n = labelText(el);
    if (n && n.trim()) return clip(n, MAX_NAME);
    var t = el.tagName;
    if (t === "IMG") return clip(el.getAttribute("alt") || el.getAttribute("title") || "", MAX_NAME);
    if (t === "INPUT") {
      var ty = (el.getAttribute("type") || "text").toLowerCase();
      if (ty === "submit" || ty === "button" || ty === "reset") return clip(el.value || (ty === "submit" ? "Submit" : ""), MAX_NAME);
      return clip(el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("name") || "", MAX_NAME);
    }
    if (t === "TEXTAREA" || t === "SELECT") return clip(el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("name") || "", MAX_NAME);
    if (role === "link" || role === "button" || role === "heading" || role === "tab" || role === "option" || role === "menuitem" || role === "cell" || role === "columnheader" || role === "label" || role === "legend" || role === "treeitem" || role === "listitem" || role === "switch" || role === "checkbox" || role === "radio") {
      return clip(el.innerText || el.textContent || el.getAttribute("title") || "", MAX_NAME);
    }
    return clip(el.getAttribute("title") || "", MAX_NAME);
  };
  var isInteractive = function (el, role) {
    if (INTERACTIVE[role]) return true;
    if (el.isContentEditable && (!el.parentElement || !el.parentElement.isContentEditable)) return true;
    if (el.hasAttribute && (el.hasAttribute("onclick") || (el.hasAttribute("tabindex") && el.getAttribute("tabindex") !== "-1"))) return true;
    return false;
  };
  var props = function (el, role) {
    var out = [];
    if (/^H([1-6])$/.test(el.tagName)) out.push("level=" + el.tagName[1]);
    if (el.disabled || el.getAttribute("aria-disabled") === "true") out.push("disabled");
    if (role === "checkbox" || role === "radio" || role === "switch" || role === "menuitemcheckbox") {
      var c = el.checked !== undefined ? el.checked : el.getAttribute("aria-checked") === "true";
      if (c) out.push("checked");
    }
    var ex = el.getAttribute("aria-expanded"); if (ex) out.push("expanded=" + ex);
    if (el.getAttribute("aria-selected") === "true" || (el.tagName === "OPTION" && el.selected)) out.push("selected");
    if (el.required) out.push("required");
    if (el.readOnly) out.push("readonly");
    if (el === el.ownerDocument.activeElement) out.push("focused");
    if (role === "link" && el.href && /^https?:/.test(el.href)) out.push("url=" + clip(el.href, 200));
    if (el.tagName === "INPUT" && (el.type || "") === "file") out.push("file");
    return out;
  };
  var valueOf = function (el) {
    var t = el.tagName;
    if (t === "INPUT") {
      var ty = (el.type || "text").toLowerCase();
      if (ty === "password") return el.value ? "••••" : "";
      if (ty === "checkbox" || ty === "radio" || ty === "submit" || ty === "button" || ty === "reset" || ty === "file" || ty === "hidden") {
        if (ty === "file" && el.files && el.files.length) return Array.prototype.map.call(el.files, function (f) { return f.name; }).join(", ");
        return "";
      }
      return clip(el.value, 200);
    }
    if (t === "TEXTAREA") return clip(el.value, 200);
    if (t === "SELECT") return Array.prototype.filter.call(el.options, function (o) { return o.selected; }).map(function (o) { return clip(o.label || o.text, 60); }).join(", ");
    if (el.isContentEditable) return clip(el.innerText, 200);
    return "";
  };
  var TEXT_ROLES = { paragraph: 1, listitem: 1, cell: 1, columnheader: 1, heading: 1, blockquote: 1, code: 1, legend: 1, label: 1, dialog: 0 };
  var SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, HEAD: 1, META: 1, LINK: 1, SVG: 0 };

  var snapshot = function (a) {
    var maxNodes = a.maxNodes || 4000;
    var lines = [];
    var count = 0;
    var walk = function (node, depth) {
      if (count >= maxNodes) return;
      var kids = node.shadowRoot ? [node.shadowRoot].concat(Array.prototype.slice.call(node.children || [])) : Array.prototype.slice.call(node.children || []);
      for (var i = 0; i < kids.length; i++) {
        var el = kids[i];
        if (el.nodeType === 11) { walk(el, depth); continue; }
        if (SKIP[el.tagName]) continue;
        if (el.getAttribute && el.getAttribute("aria-hidden") === "true") continue;
        if (!visible(el)) {
          if (el.tagName === "DETAILS" || el.tagName === "SELECT") {} else continue;
        }
        var role = roleOf(el);
        if (role === "none" || role === "presentation") { walk(el, depth); continue; }
        var interactive = isInteractive(el, role);
        var name = nameOf(el, role);
        var own = "";
        if (!interactive && !name && TEXT_ROLES[role]) own = clip(el.innerText || el.textContent || "", 300);
        if (!interactive && !name && !own && role === "generic") {
          // A generic box: only its direct text, if any, and its children one level up.
          var direct = "";
          for (var j = 0; j < el.childNodes.length; j++) if (el.childNodes[j].nodeType === 3) direct += el.childNodes[j].textContent;
          direct = clip(direct, 300);
          if (direct) lines.push(Array(depth + 1).join("  ") + "- text: " + JSON.stringify(direct));
          walk(el, depth);
          continue;
        }
        if (role === "generic" && !interactive) { walk(el, depth); continue; }
        count++;
        var line = Array(depth + 1).join("  ") + "- " + role;
        if (name) line += " " + JSON.stringify(name);
        var p = props(el, role);
        if (interactive || role === "iframe") p.push("ref=" + refOf(el));
        if (p.length) line += " [" + p.join("] [") + "]";
        var v = interactive ? valueOf(el) : "";
        if (v) line += ": " + JSON.stringify(v);
        else if (own) line += ": " + JSON.stringify(own);
        lines.push(line);
        if (el.tagName === "IFRAME") {
          var doc = null;
          try { doc = el.contentDocument; } catch (e) { doc = null; }
          if (doc && doc.body) walk(doc.body, depth + 1);
          else lines.push(Array(depth + 2).join("  ") + "- text: \"(cross-origin frame, not inspected)\"");
          continue;
        }
        if (el.tagName === "SELECT") {
          for (var k = 0; k < el.options.length && k < 50; k++) {
            var o = el.options[k];
            lines.push(Array(depth + 2).join("  ") + "- option " + JSON.stringify(clip(o.label || o.text, 80)) + (o.selected ? " [selected]" : ""));
          }
          continue;
        }
        if (TEXT_ROLES[role] && !interactive && own) continue;
        if (interactive && (role === "link" || role === "button" || role === "option" || role === "tab" || role === "menuitem")) continue;
        walk(el, depth + 1);
      }
    };
    var root = a.ref ? resolve(a.ref) : document.body || document.documentElement;
    if (a.ref && !root) return { error: "stale_ref", ref: a.ref };
    if (root) walk(root, 0);
    return { url: location.href, title: document.title, lines: lines, truncatedNodes: count >= maxNodes, n: h.n };
  };

  /** The element's box in the top window's CSS pixels, offset through same-origin frames. */
  var boxOf = function (el) {
    var r = el.getBoundingClientRect();
    var x = r.left, y = r.top;
    var win = el.ownerDocument.defaultView;
    while (win && win.frameElement) {
      var fr = win.frameElement.getBoundingClientRect();
      x += fr.left + (win.frameElement.clientLeft || 0);
      y += fr.top + (win.frameElement.clientTop || 0);
      win = win.parent;
    }
    return { x: x, y: y, width: r.width, height: r.height };
  };
  var describe = function (el) {
    var role = roleOf(el);
    var n = nameOf(el, role);
    return role + (n ? " " + JSON.stringify(n) : "") + (h.ids.get(el) ? " [ref=" + h.ids.get(el) + "]" : "");
  };
  var need = function (ref) {
    var el = resolve(ref);
    if (!el) throw { camelrun: "stale_ref", ref: ref };
    return el;
  };

  var ops = {
    snapshot: snapshot,
    point: function (a) {
      var el = need(a.ref);
      if (el.scrollIntoView) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      var b = boxOf(el);
      if (!(b.width > 0 && b.height > 0)) return { error: "not_visible", ref: a.ref, what: describe(el) };
      var cx = b.x + b.width / 2, cy = b.y + b.height / 2;
      var hit = document.elementFromPoint(cx, cy);
      var hitDeep = hit;
      while (hitDeep && hitDeep.tagName === "IFRAME") {
        var fb = hitDeep.getBoundingClientRect(); var inner = null;
        try { inner = hitDeep.contentDocument && hitDeep.contentDocument.elementFromPoint(cx - fb.left, cy - fb.top); } catch (e) { inner = null; }
        if (!inner) break; hitDeep = inner;
      }
      var covered = hitDeep && hitDeep !== el && !el.contains(hitDeep) && !(hitDeep.contains && hitDeep.contains(el) && hitDeep.tagName === "LABEL");
      if (covered && hitDeep && el.tagName === "INPUT" && el.labels) {
        for (var i = 0; i < el.labels.length; i++) if (el.labels[i].contains(hitDeep)) covered = false;
      }
      return { x: cx, y: cy, what: describe(el), covered: covered ? describe(hitDeep) : null, disabled: !!el.disabled };
    },
    focus: function (a) {
      var el = need(a.ref);
      if (el.scrollIntoView) el.scrollIntoView({ block: "center", behavior: "instant" });
      el.focus();
      if (a.selectAll) {
        if (typeof el.select === "function" && (el.tagName === "INPUT" || el.tagName === "TEXTAREA")) el.select();
        else if (el.isContentEditable) { var range = document.createRange(); range.selectNodeContents(el); var sel = getSelection(); sel.removeAllRanges(); sel.addRange(range); }
      }
      var editable = el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable;
      return { what: describe(el), editable: editable, focused: el.ownerDocument.activeElement === el, readOnly: !!el.readOnly, disabled: !!el.disabled };
    },
    fill: function (a) {
      // Sets the value with the native setter (as a user's input does, so React and other frameworks see it) and fires
      // input and change. Used to clear a field before typing, and for inputs Input.insertText cannot reach.
      var el = need(a.ref);
      var proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      var desc = Object.getOwnPropertyDescriptor(proto, "value");
      if (el.isContentEditable) el.textContent = a.value;
      else if (desc && desc.set) desc.set.call(el, a.value);
      else el.value = a.value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      if (a.change !== false) el.dispatchEvent(new Event("change", { bubbles: true }));
      return { what: describe(el), value: el.isContentEditable ? el.textContent : (el.type === "password" ? "••••" : el.value) };
    },
    select: function (a) {
      var el = need(a.ref);
      if (el.tagName !== "SELECT") return { error: "not_select", what: describe(el) };
      var wanted = a.values.map(String);
      var matched = [];
      for (var i = 0; i < el.options.length; i++) {
        var o = el.options[i];
        var hit = wanted.indexOf(o.value) >= 0 || wanted.indexOf(o.label) >= 0 || wanted.indexOf(o.text.trim()) >= 0;
        if (hit) matched.push(o.label || o.text);
        if (el.multiple) o.selected = hit; else if (hit && matched.length === 1) el.selectedIndex = i;
      }
      if (matched.length === 0) return { error: "no_option", what: describe(el), options: Array.prototype.slice.call(el.options, 0, 30).map(function (o) { return o.label || o.text; }) };
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { what: describe(el), selected: matched };
    },
    element: function (a) {
      return need(a.ref);
    },
    check: function (a) {
      var el = need(a.ref);
      return { what: describe(el), checked: !!el.checked };
    },
    scroll: function (a) {
      var target = a.ref ? need(a.ref) : (document.scrollingElement || document.documentElement);
      var before = { x: target.scrollLeft, y: target.scrollTop };
      if (a.toRef) { var t = need(a.toRef); t.scrollIntoView({ block: "center", behavior: "instant" }); }
      else target.scrollBy({ left: a.dx || 0, top: a.dy || 0, behavior: "instant" });
      return { before: before, after: { x: target.scrollLeft, y: target.scrollTop }, max: { x: target.scrollWidth - target.clientWidth, y: target.scrollHeight - target.clientHeight } };
    },
    text: function (a) {
      var el = a.ref ? need(a.ref) : document.body || document.documentElement;
      return { text: el.innerText || el.textContent || "" };
    },
    html: function (a) {
      var el = a.ref ? need(a.ref) : document.documentElement;
      return { html: el.outerHTML };
    },
    rect: function (a) {
      var el = need(a.ref);
      if (el.scrollIntoView) el.scrollIntoView({ block: "center", behavior: "instant" });
      var b = boxOf(el);
      return { x: b.x + scrollX, y: b.y + scrollY, width: b.width, height: b.height };
    },
    wait: function (a) {
      var body = document.body ? (document.body.innerText || "") : "";
      var out = { url: location.href, ready: document.readyState };
      if (a.text !== undefined) out.text = body.indexOf(a.text) >= 0;
      if (a.textGone !== undefined) out.textGone = body.indexOf(a.textGone) < 0;
      if (a.selector !== undefined) { var n = null; try { n = document.querySelector(a.selector); } catch (e) { return { error: "bad_selector", message: String(e && e.message) }; } out.selector = !!(n && visible(n)); }
      return out;
    },
    upload: function (a) {
      var el = need(a.ref);
      if (el.tagName !== "INPUT" || (el.type || "").toLowerCase() !== "file") return { error: "not_file_input", what: describe(el) };
      var dt = new DataTransfer();
      for (var i = 0; i < a.files.length; i++) {
        var f = a.files[i];
        var bin = atob(f.base64); var bytes = new Uint8Array(bin.length); var ascii = true;
        for (var j = 0; j < bin.length; j++) { bytes[j] = bin.charCodeAt(j); if (bytes[j] > 127) ascii = false; }
        var file = new File([bytes], f.name, { type: f.type || "application/octet-stream" });
        // An engine whose File cannot take bytes (Kitesurf turns a Uint8Array part into its text) gets the ASCII
        // content as a string; a binary file there is refused rather than uploaded wrong.
        if (file.size !== bytes.length && ascii) file = new File([bin], f.name, { type: f.type || "application/octet-stream" });
        if (file.size !== bytes.length) return { error: "bad_size", name: f.name, expected: bytes.length, got: file.size };
        dt.items.add(file);
      }
      el.files = dt.files;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { what: describe(el), files: Array.prototype.map.call(el.files, function (x) { return x.name + " (" + x.size + " bytes)"; }) };
    },
    download: function (a) {
      var url = a.url;
      if (!url && a.ref) { var el = need(a.ref); url = el.href || el.src || ""; }
      if (!url) return { error: "no_url" };
      var abs = new URL(url, location.href).href;
      if (a.resolveOnly) return { url: abs };
      return fetch(abs, { credentials: "include" }).then(function (res) {
        if (!res.ok) return { error: "http", status: res.status, url: abs };
        var len = Number(res.headers.get("content-length") || "0");
        if (len > a.maxBytes) return { error: "too_large", size: len, url: abs };
        return res.arrayBuffer().then(function (buf) {
          if (buf.byteLength > a.maxBytes) return { error: "too_large", size: buf.byteLength, url: abs };
          var bytes = new Uint8Array(buf); var s = ""; var CH = 0x8000;
          for (var i = 0; i < bytes.length; i += CH) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
          var cd = res.headers.get("content-disposition") || "";
          var m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(cd);
          return { url: abs, finalUrl: res.url, status: res.status, contentType: res.headers.get("content-type") || "", size: bytes.length, filename: m ? decodeURIComponent(m[1]) : "", base64: btoa(s) };
        });
      }, function (e) { return { error: "fetch", message: String(e && e.message || e), url: abs }; });
    },
    state: function () {
      return { url: location.href, title: document.title, ready: document.readyState, scroll: { x: scrollX, y: scrollY }, viewport: { width: innerWidth, height: innerHeight } };
    },
    storage: function (a) {
      var out = {}; var size = 0; var truncated = false;
      try {
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i); var v = localStorage.getItem(k) || "";
          size += k.length + v.length;
          if (size > a.maxChars) { truncated = true; break; }
          out[k] = v;
        }
      } catch (e) { return { origin: location.origin, error: "unavailable" }; }
      return { origin: location.origin, items: out, truncated: truncated };
    },
    seedStorage: function (a) {
      var items = a.items[location.origin];
      if (!items) return { origin: location.origin, seeded: 0 };
      var n = 0;
      try { for (var k in items) { if (localStorage.getItem(k) === null) { localStorage.setItem(k, items[k]); n++; } } } catch (e) { return { origin: location.origin, error: "unavailable" }; }
      return { origin: location.origin, seeded: n };
    },
  };
  try {
    var r = ops[op](args || {});
    return r;
  } catch (e) {
    if (e && e.camelrun) return { error: e.camelrun, ref: e.ref };
    throw e;
  }
}`;

/** The expression that runs `op` with `args` in the page (async ops answer a promise; evaluate with awaitPromise). */
export function pageCall(op: PageOp, args: Record<string, unknown> = {}, refFloor = 0): string {
  return `/*camelrun:${op}*/(${HELPER_SOURCE})(${JSON.stringify(op)}, ${JSON.stringify(args)}, ${Math.max(0, Math.floor(refFloor))})`;
}

/** A script that seeds a profile's localStorage on every new document of a listed origin (set-if-absent). */
export function seedStorageScript(items: Record<string, Record<string, string>>): string {
  return `/*camelrun:seedStorage*/(function(){try{(function(){var f=(${HELPER_SOURCE});var h=window.__camelrunBrowser;f("seedStorage", ${JSON.stringify({ items })}, 0);if(!h){try{delete window.__camelrunBrowser;}catch(e){}}})();}catch(e){}})()`;
}

/** The marker the stub CDP server reads (exported for tests). */
export function pageOpOf(expression: string): PageOp | null {
  const m = /^\/\*camelrun:([a-zA-Z]+)\*\//.exec(expression);
  return m ? (m[1] as PageOp) : null;
}

export const PAGE_HELPER_SOURCE = HELPER_SOURCE;
