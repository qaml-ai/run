// Effect 4.2 loads lib.esnext.disposable, adding [Symbol.dispose] to @types/node's
// URLSearchParamsIterator while @cloudflare/workers-types still returns IterableIterator.
interface IterableIterator<T> {
  [Symbol.dispose](): void;
}
