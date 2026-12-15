// Synchronous URL and form helpers for QuickJS. Network access still goes
// through __get, which parses and checks the serialized URL on the host.
export const urlSource = String.raw`
const usv = value => String(value).toWellFormed()
const hex = c => "%" + c.charCodeAt(0).toString(16).padStart(2, "0").toUpperCase()
const formEncode = s => encodeURIComponent(s).replace(/[!'()~]/g, hex).replace(/%20/g, "+")
function formDecode(s) {
  s = s.replace(/\+/g, " ")
  try { return decodeURIComponent(s) } catch {
    return s.replace(/(?:%[0-9a-f]{2})+/gi, run =>
      new TextDecoder("utf-8", {ignoreBOM:true}).decode(Uint8Array.from(run.split("%").slice(1), x => parseInt(x, 16))))
  }
}
const reset = Symbol(), update = Symbol()
class URLSearchParams {
  #pairs = []
  constructor(init = "") {
    if (init != null && typeof init === "object") {
      for (const pair of init[Symbol.iterator] ? init : Object.entries(init)) {
        if (!pair?.[Symbol.iterator]) throw new TypeError("Expected name/value pair")
        const entry = [...pair]
        if (entry.length !== 2) throw new TypeError("Expected name/value pair")
        this.#pairs.push(entry.map(usv))
      }
    } else this[reset](usv(init ?? "").replace(/^\?/, ""))
  }
  [reset](query) {
    this.#pairs = []
    for (const part of query.split("&")) {
      if (!part) continue
      const i = part.indexOf("=")
      this.#pairs.push(i < 0 ? [formDecode(part), ""] : [formDecode(part.slice(0,i)), formDecode(part.slice(i+1))])
    }
  }
  get size() { return this.#pairs.length }
  get(name) { name = usv(name); return this.#pairs.find(([k]) => k === name)?.[1] ?? null }
  getAll(name) { name = usv(name); return this.#pairs.filter(([k]) => k === name).map(p => p[1]) }
  has(name, value) { return value === undefined ? this.get(name) !== null : this.getAll(name).includes(usv(value)) }
  append(name, value) { this.#pairs.push([usv(name), usv(value)]); this[update]?.() }
  set(name, value) {
    name = usv(name)
    value = usv(value)
    const i = this.#pairs.findIndex(([k]) => k === name)
    if (i < 0) return this.append(name, value)
    this.#pairs[i][1] = value
    this.#pairs = this.#pairs.filter(([k], j) => j === i || k !== name)
    this[update]?.()
  }
  delete(name, value) {
    name = usv(name)
    this.#pairs = this.#pairs.filter(([k,v]) => k !== name || (value !== undefined && usv(value) !== v))
    this[update]?.()
  }
  sort() { this.#pairs.sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0); this[update]?.() }
  *entries() { for (let i = 0; i < this.size; i++) yield this.#pairs[i].slice() }
  *keys() { for (const [k] of this) yield k }
  *values() { for (const [,v] of this) yield v }
  [Symbol.iterator]() { return this.entries() }
  forEach(fn, self) { for (const [k,v] of this) fn.call(self, v, k, this) }
  toString() { return this.#pairs.map(([k,v]) => formEncode(k) + "=" + formEncode(v)).join("&") }
}
const ports = {"http:":"80","https:":"443","ws:":"80","wss:":"443","ftp:":"21"}
function pathOf(s) {
  const out = [], parts = s.split("/")
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i], dots = part.replace(/%2e/gi, ".")
    if (dots === "..") out.pop()
    if (dots !== "." && dots !== "..") out.push(part)
    else if (i === parts.length - 1) out.push("")
  }
  return "/" + out.join("/").replace(/[\x00-\x20"<>\x60{}?#\x7f-\u{10ffff}]/gu, encodeURIComponent)
}
class URL {
  #params = new URLSearchParams()
  #search = ""
  #hash = ""
  #path = ""
  #authority = false
  #protocol = ""
  #hostname = ""
  #port = ""
  constructor(input, base) {
    const s = usv(input).replace(/[\r\n\t]/g, "").trim()
    const [,scheme,authority,rawPath,query,fragment] = /^([a-z][a-z\d+.\-]*:)?(?:\/\/([^/?#]*))?([^?#]*)(\?[^#]*)?(#.*)?$/is.exec(s)
    const parent = base === undefined ? null : new URL(base)
    this.#protocol = scheme?.toLowerCase() ?? parent?.protocol
    if (!this.protocol) throw new TypeError("Invalid URL: relative URLs need a base")
    this.username = this.password = ""
    if (authority !== undefined) {
      this.#authority = true
      const at = authority.lastIndexOf("@")
      if (at >= 0) {
        const [user,...pass] = authority.slice(0,at).split(":")
        const escape = x => x.replace(/[\x00-\x20"<>\x60{}:@;=\[\]\\^|\x7f-\u{10ffff}]/gu, encodeURIComponent)
        this.username = escape(user)
        this.password = escape(pass.join(":"))
      }
      this.host = authority.slice(at+1)
    } else if (!scheme) {
      if (!parent.#authority) throw new TypeError("Invalid base URL")
      this.#authority = true
      this.username = parent.username
      this.password = parent.password
      this.host = parent.host
    }
    if (this.protocol in ports && !this.hostname) throw new TypeError("Invalid URL: expected //host")
    let path = rawPath
    if (!scheme && authority === undefined && !path.startsWith("/"))
      path = path ? parent.pathname.slice(0,parent.pathname.lastIndexOf("/")+1) + path : parent.pathname
    this.pathname = path
    this.search = query ?? (!scheme && authority === undefined && !rawPath ? parent.#search : "")
    this.hash = fragment ?? ""
    this.#params[update] = () => { this.#search = this.#params.size ? "?" + this.#params : "" }
  }
  get protocol() { return this.#protocol }
  set protocol(value) {
    const match = /^[a-z][a-z\d+.\-]*:?$/i.exec(usv(value))
    if (match) {
      this.#protocol = match[0].toLowerCase().replace(/:$/, "") + ":"
      if (this.#port === ports[this.#protocol]) this.#port = ""
    }
  }
  get port() { return this.#port }
  set port(value) {
    const s = usv(value)
    if (!/^\d*$/.test(s) || +s > 65535) throw new TypeError("Invalid URL port")
    const port = s ? String(+s) : ""
    this.#port = port === ports[this.protocol] ? "" : port
  }
  get hostname() { return this.#hostname }
  set hostname(value) {
    const s = usv(value)
    if (!/^(?:\[[a-f\d:.]+\]|[^\s\\/:?#@\[\]<>^|%]*)$/i.test(s) || (!s && this.protocol in ports))
      throw new TypeError("Invalid URL host")
    if (/[^\x21-\x7e]/.test(s)) throw new TypeError("Use an ASCII or punycode hostname in codemode")
    this.#hostname = s.toLowerCase()
  }
  get host() { return this.hostname + (this.port ? ":" + this.port : "") }
  set host(value) {
    const [, host, port] = /^(.*?)(?::(\d*))?$/s.exec(usv(value))
    this.hostname = host
    if (port !== undefined) this.port = port
  }
  get origin() { return this.protocol in ports ? this.protocol + "//" + this.host : "null" }
  get pathname() { return this.#path }
  set pathname(v) {
    const path = usv(v)
    this.#path = this.#authority ? pathOf(path.startsWith("/") ? path : "/" + path) : path
  }
  get searchParams() { return this.#params }
  get search() { return this.#search === "?" ? "" : this.#search }
  set search(v) {
    const s = usv(v)
    this.#search = s && "?" + s.replace(/^\?/, "").replace(/[\x00-\x20"<>#\x7f-\u{10ffff}]/gu, encodeURIComponent).replace(/'/g,"%27")
    this.#params[reset](this.#search.slice(1))
  }
  get hash() { return this.#hash === "#" ? "" : this.#hash }
  set hash(v) {
    const s = usv(v)
    this.#hash = s && "#" + s.replace(/^#/, "").replace(/[\x00-\x20"<>\x60\x7f-\u{10ffff}]/gu, encodeURIComponent)
  }
  get href() {
    const auth = this.username || this.password ? this.username + (this.password ? ":" + this.password : "") + "@" : ""
    return this.protocol + (this.#authority ? "//" + auth + this.host : "") + this.#path + this.#search + this.#hash
  }
  set href(value) {
    const url = new URL(value)
    this.#protocol = url.#protocol
    this.#hostname = url.#hostname
    this.#port = url.#port
    this.username = url.username
    this.password = url.password
    this.#authority = url.#authority
    this.#path = url.#path
    this.search = url.#search
    this.#hash = url.#hash
  }
  toString() { return this.href }
  toJSON() { return this.href }
  static parse(input, base) { try { return new URL(input, base) } catch { return null } }
  static canParse(input, base) { return this.parse(input, base) !== null }
}
Object.assign(globalThis, {URL, URLSearchParams});
`;
