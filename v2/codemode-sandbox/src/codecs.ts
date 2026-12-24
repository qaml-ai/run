// QuickJS runs these synchronously. Keep bytes and object graphs inside the VM,
// including cycles and non-JSON values that cannot cross Pi's RPC boundary.
export const codecSource = String.raw`
const utf8Width = c => c < 128 ? 1 : c < 2048 ? 2 : c < 65536 ? 3 : 4
class TextEncoder {
  get encoding() { return "utf-8" }
  encode(input = "") {
    const text = String(input).toWellFormed()
    let size = 0
    for (const char of text) size += utf8Width(char.codePointAt(0))
    const bytes = new Uint8Array(size)
    this.encodeInto(text, bytes)
    return bytes
  }
  encodeInto(input, bytes) {
    if (!(bytes instanceof Uint8Array)) throw new TypeError("Expected Uint8Array")
    let read = 0, written = 0
    for (const char of String(input).toWellFormed()) {
      const c = char.codePointAt(0)
      const size = utf8Width(c)
      if (written + size > bytes.length) break
      read += char.length
      if (size === 1) bytes[written++] = c
      else {
        bytes[written++] = (size === 2 ? 192 : size === 3 ? 224 : 240) | (c >> (size - 1) * 6)
        for (let shift = (size - 2) * 6; shift >= 0; shift -= 6) bytes[written++] = 128 | ((c >> shift) & 63)
      }
    }
    return { read, written }
  }
}
class TextDecoder {
  #tail
  #started = false
  constructor(label = "utf-8", options) {
    if (!/^(utf-?8|unicode-1-1-utf-8|unicode11utf8|unicode20utf8|x-unicode20utf8)$/i.test(String(label).trim()))
      throw new RangeError("Only UTF-8 is supported in codemode")
    this.encoding = "utf-8"
    this.fatal = !!options?.fatal
    this.ignoreBOM = !!options?.ignoreBOM
  }
  decode(input = new Uint8Array(), options) {
    if (!(input instanceof ArrayBuffer) && !ArrayBuffer.isView(input)) throw new TypeError("Expected ArrayBuffer or view")
    let bytes = input instanceof ArrayBuffer ? new Uint8Array(input) : new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
    if (this.#tail) {
      const joined = new Uint8Array(this.#tail.length + bytes.length)
      joined.set(this.#tail)
      joined.set(bytes, this.#tail.length)
      bytes = joined
      this.#tail = undefined
    }
    let text = "", checked = 0
    for (let i = 0; i < bytes.length;) {
      // V2-L99. Build ASCII in blocks so a 15 MiB response and its text fit
      // together in QuickJS. Fall through to UTF-8 for the entire mixed block.
      if (i >= checked && bytes.length - i >= 4096) {
        checked = i + 4096
        const block = String.fromCharCode.apply(null, bytes.subarray(i, checked))
        if (!/[\x80-\xff]/.test(block)) {
          text += block
          this.#started = true
          i = checked
          continue
        }
      }
      const start = i, b = bytes[i++]
      let c = b
      if (b >= 128) {
        const count = b < 194 || b > 244 ? 0 : b < 224 ? 1 : b < 240 ? 2 : 3
        c = count ? b & (63 >> count) : -1
        // Exclude overlong encodings, surrogates and points above U+10FFFF.
        let low = b === 224 ? 160 : b === 240 ? 144 : 128
        let high = b === 237 ? 159 : b === 244 ? 143 : 191
        for (let n = 0; n < count; n++) {
          if (i === bytes.length && options?.stream) {
            this.#tail = bytes.slice(start)
            return text
          }
          if (i === bytes.length || bytes[i] < low || bytes[i] > high) { c = -1; break }
          c = (c << 6) | (bytes[i++] & 63)
          low = 128
          high = 191
        }
        if (c < 0) {
          if (this.fatal) {
            this.#started = false
            throw new TypeError("Invalid UTF-8")
          }
          c = 0xfffd
        }
      }
      if (this.#started || this.ignoreBOM || c !== 0xfeff) text += String.fromCodePoint(c)
      this.#started = true
    }
    if (!options?.stream) this.#started = false
    return text
  }
}
function structuredClone(value, options) {
  function unsupported() {
    const error = new Error("Value or transfer list cannot be cloned in codemode")
    error.name = "DataCloneError"
    throw error
  }
  if (options?.transfer?.length) unsupported()
  const seen = new Map()
  function clone(x) {
    if (typeof x === "function" || typeof x === "symbol") unsupported()
    if (x === null || typeof x !== "object") return x
    if (seen.has(x)) return seen.get(x)
    let copy
    if (x instanceof ArrayBuffer) copy = x.slice(0)
    else if (ArrayBuffer.isView(x)) copy = new x.constructor(clone(x.buffer), x.byteOffset, x instanceof DataView ? x.byteLength : x.length)
    else if (x instanceof Date) copy = new Date(x.getTime())
    else if (x instanceof RegExp) copy = new RegExp(x.source, x.flags)
    else if (x instanceof Map) {
      seen.set(x, copy = new Map())
      for (const [k, v] of x) copy.set(clone(k), clone(v))
    } else if (x instanceof Set) {
      seen.set(x, copy = new Set())
      for (const v of x) copy.add(clone(v))
    } else {
      if (!Array.isArray(x) && Object.prototype.toString.call(x) !== "[object Object]") unsupported()
      seen.set(x, copy = Array.isArray(x) ? new Array(x.length) : {})
      for (const key of Object.keys(x)) Object.defineProperty(copy, key, {
        value: clone(x[key]), writable: true, enumerable: true, configurable: true
      })
    }
    seen.set(x, copy)
    return copy
  }
  return clone(value)
}
Object.assign(globalThis, {TextEncoder, TextDecoder, structuredClone})
`;
