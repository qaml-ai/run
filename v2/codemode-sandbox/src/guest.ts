import { codecSource } from "./codecs.ts";
import { cryptoSource, newCryptoSeed } from "./crypto.ts";
import { aliasSource } from "./tool-aliases.ts";
import { urlSource } from "./url.ts";

// Pi's QuickJS RPC is JSON only. Keep each base64 message small enough that the encoded
// string, JSON copies and a 15 MiB destination can coexist on the 32 MiB VM heap.
export const VM_HEAP = 32 * 1024 * 1024;
export const CHUNK = 384 * 1024;

export const FETCH_BYTES = 15 * 1024 * 1024;
export const guestFetch = "fetch()";
export const binaryHint = "Binary response. In codemode use await fs.writeFile(path, await (await fetch(url)).arrayBuffer()).";
export const photoExample = `const path = "photo.jpg", response = await fetch("https://example.org/photo.jpg");
if (!response.ok) throw Error(String(response.status));
await fs.writeFile(path, await response.arrayBuffer());
image(await tools.read(path));`;

// Only the guarded host binding can issue a request. QuickJS has typed arrays and base64,
// but no Fetch classes, TextDecoder, sockets or Worker bindings.
const responseSource = (replayDecodes: number) => `
(() => {
  let remaining = ${replayDecodes}
  class Headers extends Map {
    constructor(init = []) {
      super(typeof init[Symbol.iterator] === "function" ? init : Object.entries(init))
    }
    set(key, value) { return super.set(key.toLowerCase(), String(value)) }
    get(key) { return super.get(key.toLowerCase()) ?? null }
    has(key) { return super.has(key.toLowerCase()) }
  }
  class Blob {
    #bytes
    constructor(bytes, type) { this.#bytes = bytes; this.type = type; this.size = bytes.length }
    async arrayBuffer() { return this.#bytes.slice().buffer }
    async text() {
      // V2-L99. Only replay old calls. Pi saved both the base64 argument and
      // the decoded text in one delta, even though fetch delivered pages.
      if (remaining > 0) {
        remaining--
        return __decode(this.#bytes.toBase64())
      }
      return new TextDecoder().decode(this.#bytes)
    }
  }
  class Response {
    #bytes
    constructor(body = null, init = {}, fetched = false) {
      this.url = fetched ? init.url : ""
      this.status = init.status ?? 200
      this.statusText = init.statusText ?? ""
      if (fetched && init.hint) this.hint = init.hint
      this.ok = this.status >= 200 && this.status < 300
      this.headers = new Headers(init.headers)
      if (fetched) this.#bytes = body
      else if (body instanceof ArrayBuffer) this.#bytes = new Uint8Array(body.slice(0))
      else if (ArrayBuffer.isView(body)) this.#bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength).slice()
      else {
        this.#bytes = new TextEncoder().encode(body == null ? "" : String(body))
        if (body != null && !this.headers.has("content-type")) this.headers.set("content-type", "text/plain;charset=UTF-8")
      }
    }
    static json(data, init = {}) {
      const body = JSON.stringify(data)
      if (body === undefined) throw new TypeError("Data is not JSON serializable")
      const headers = new Headers(init.headers)
      if (!headers.has("content-type")) headers.set("content-type", "application/json")
      return new Response(body, {...init, headers})
    }
    static error() { return new Response(null, {status: 0}) }
    get bodyUsed() { return !this.#bytes }
    async arrayBuffer() {
      if (this.bodyUsed) throw new TypeError("Body already consumed")
      const bytes = this.#bytes
      this.#bytes = null
      return bytes.buffer
    }
    async blob() { return new Blob(new Uint8Array(await this.arrayBuffer()), this.headers.get("content-type") || "") }
    async text() { return (await this.blob()).text() }
    async json() { return JSON.parse(await this.text()) }
  }
  async function fetch(url, init) {
    if (init !== undefined) throw new TypeError("Only fetch(url) is supported")
    const meta = await __get(url instanceof URL ? url.href : url)
    let response
    try {
      const bytes = new Uint8Array(meta.size)
      bytes.setFromBase64(meta.data)
      for (let i = ${CHUNK}; i < meta.size; i += ${CHUNK}) bytes.subarray(i).setFromBase64(await __next(meta.id))
      response = new Response(bytes, meta, true)
      return response
    } finally {
      if (!response) await __discard(meta.id)
    }
  }
  Object.assign(globalThis, {fetch, Response, Headers, Blob})
})();
`;

// V2-L94. Older parked scripts have no timer binding in their saved globals.
// Each tick waits for a journaled host result, including during replay.
const timerSource = `
if (typeof __timer === "function") {
  let next = 0
  const active = new Set()
  function schedule(repeat, callback, delay = 0, ...args) {
    if (typeof callback !== "function") throw new TypeError("Expected a timer callback")
    const ms = Math.max(0, Number(delay) || 0)
    const id = ++next
    active.add(id)
    function tick() {
      __timer({id, ms}).then(() => {
        if (!active.has(id)) return
        if (!repeat) active.delete(id)
        callback(...args)
        if (repeat && active.has(id)) tick()
      })
    }
    tick()
    return id
  }
  function clear(id) {
    if (active.delete(id)) __timer({id})
  }
  Object.assign(globalThis, {
    setTimeout: schedule.bind(null, false), setInterval: schedule.bind(null, true),
    clearTimeout: clear, clearInterval: clear
  })
}
`;

// Pi freezes the tool and fs namespaces. Adapt script arguments before Pi serializes
// them, retaining the original tool for text writes and object-form reads.
const fileSource = `(() => {
  const binary = value => value instanceof Uint8Array || value instanceof ArrayBuffer
  const writeFile = async (path, value) => {
    if (!binary(value)) return fs.writeFile(path, value)
    let bytes = value instanceof Uint8Array ? value : new Uint8Array(value)
    let id
    while (bytes.length > ${CHUNK}) {
      id = await __part({id, data: bytes.subarray(0, ${CHUNK}).toBase64()})
      bytes = bytes.subarray(${CHUNK})
    }
    return fs.writeFile(path, {id, base64: bytes.toBase64()})
  }
  if ("write" in tools) adapted.write = async args => {
    if (!binary(args.content)) return tools.write(args)
    await writeFile(args.path, args.content)
    return "Successfully wrote to " + args.path
  }
  if ("read" in tools) adapted.read = args => typeof args === "string" ? fs.readFile(args, "image") : tools.read(args)
  return Object.freeze({...fs, writeFile})
})()`;

export function scriptPrefix(files: boolean) {
  return `return (async (tools${files ? ", fs" : ""}) => {`;
}

// Put setup in the argument expression so user lines keep their codemode.js
// numbers, including scripts with // @options. Pi's globals stay read-only.
export function scriptWithBytes(
  code: string, web: boolean, files: boolean, groups: [string, string[]][] = [], directMcp: string[] = [],
  cryptoSeed: number[] | null = newCryptoSeed(), replayDecodes = 0,
) {
  return `${scriptPrefix(files)}${code}
})(...(() => {
  ${codecSource}
  ${cryptoSeed === null ? "" : cryptoSource(cryptoSeed)}
  ${urlSource}
  ${timerSource}
  ${web ? responseSource(replayDecodes) : ""}
  ${aliasSource}
  const adapted = Object.assign(Object.create(null), tools)
  const fileApi = ${files ? fileSource : "undefined"}
  return [exposeTools(adapted, ${JSON.stringify(groups)}, ${JSON.stringify(directMcp)}), fileApi]
})())
`;
}
