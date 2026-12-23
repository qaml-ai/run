// V2-L89. Pi's synchronous WASI random_get and Math.random share a 32-bit
// replay seed. Host globals are asynchronous. Give the VM a separate key
// from Worker Web Crypto and expand it synchronously inside the guest.
export function newCryptoSeed(): number[] {
  return Array.from(crypto.getRandomValues(new Uint32Array(8)));
}

// RFC 8439 §2.3, ChaCha20 block function. One fresh key per script, one
// stream per key (zero nonce). The same task replays from block zero.
export function cryptoSource(seed: number[]): string {
  if (seed.length !== 8 || !seed.every(n => n === (n >>> 0))) throw new Error("Invalid codemode random seed");
  return `
  ;(() => {
    const state = new Uint32Array([0x61707865, 0x3320646e, 0x79622d32, 0x6b206574, ...${JSON.stringify(seed)}, 0, 0, 0, 0])
    const words = new Uint32Array(16)
    const block = new Uint8Array(words.buffer) // QuickJS WASM is little-endian
    let counter = 0, position = 64
    const rotl = (v, n) => (v << n) | (v >>> (32 - n))
    function quarter(a, b, c, d) {
      words[a] += words[b]
      words[d] = rotl(words[d] ^ words[a], 16)
      words[c] += words[d]
      words[b] = rotl(words[b] ^ words[c], 12)
      words[a] += words[b]
      words[d] = rotl(words[d] ^ words[a], 8)
      words[c] += words[d]
      words[b] = rotl(words[b] ^ words[c], 7)
    }
    function refill() {
      if (counter >= 2 ** 32) throw new Error("Random stream exhausted")
      state[12] = counter++
      for (let i = 0; i < 16; i++) words[i] = state[i]
      for (let i = 0; i < 10; i++) {
        quarter(0,4,8,12); quarter(1,5,9,13); quarter(2,6,10,14); quarter(3,7,11,15)
        quarter(0,5,10,15); quarter(1,6,11,12); quarter(2,7,8,13); quarter(3,4,9,14)
      }
      for (let i = 0; i < 16; i++) words[i] += state[i]
      position = 0
    }
    // Read the actual view, even for subclasses or shadowed properties.
    const proto = Object.getPrototypeOf(Uint8Array.prototype)
    const getter = key => Function.call.bind(Object.getOwnPropertyDescriptor(proto, key).get)
    const tag = getter(Symbol.toStringTag), buffer = getter("buffer")
    const offset = getter("byteOffset"), length = getter("byteLength")
    function getRandomValues(array) {
      if (!ArrayBuffer.isView(array)) throw new TypeError("Expected an ArrayBuffer view")
      if (!/^(?:Int|Uint|BigInt|BigUint)/.test(tag(array)))
        throw new DOMException("Expected an integer typed array", "TypeMismatchError")
      const size = length(array)
      if (size > 65536) throw new DOMException("getRandomValues accepts at most 65536 bytes per call", "QuotaExceededError")
      const bytes = new Uint8Array(buffer(array), offset(array), size)
      for (let i = 0; i < size; i++) {
        if (position === 64) refill()
        bytes[i] = block[position++]
      }
      return array
    }
    function randomUUID() {
      const bytes = getRandomValues(new Uint8Array(16))
      bytes[6] = (bytes[6] & 15) | 64
      bytes[8] = (bytes[8] & 63) | 128
      const hex = bytes.toHex()
      return [hex.slice(0,8), hex.slice(8,12), hex.slice(12,16), hex.slice(16,20), hex.slice(20)].join("-")
    }
    Object.defineProperty(globalThis, "crypto", {value: Object.freeze({getRandomValues, randomUUID})})
    Object.defineProperty(globalThis, "self", {value: globalThis})
  })();
  `;
}
