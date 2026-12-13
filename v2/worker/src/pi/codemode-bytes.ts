import { Buffer } from "node:buffer";
import type { CodemodeGlobal } from "@earendil-works/pi-durable/codemode";
import { CHUNK, VM_HEAP } from "../../../codemode-sandbox/src/guest.ts";
import { codemodeFetch } from "./tool-guards.ts";
import type { WebOptions } from "./web/registry.ts";

export function fetchGlobals(options: (signal?: AbortSignal) => Promise<WebOptions>, onFetch?: (id: string) => void): CodemodeGlobal[] {
  const pending = new Map<string, { take(): string; release(): void }>();
  let staged = 0;
  return [{
    name: "__get",
    async execute(url, api, context) {
      if (typeof url !== "string") throw new TypeError("fetch requires a URL string");
      const opts = await options(context.abortSignal);
      const id = crypto.randomUUID();
      const pages: Buffer[] = [];
      let size = 0;
      const release = () => {
        staged -= pages.length * CHUNK;
        pages.length = 0;
        pending.delete(id);
        opts.signal?.removeEventListener("abort", release);
      };
      const take = () => {
        const page = pages.shift();
        if (!page) return "";
        staged -= CHUNK;
        if (!pages.length) release();
        const end = pages.length ? CHUNK : (size % CHUNK || CHUNK);
        return page.toString("base64", 0, end);
      };
      try {
        // Pi calls globals concurrently. Charge each RPC page before allocating it,
        // including incomplete bodies, and keep the charge until the VM takes it.
        const { bytes: _, ...meta } = await codemodeFetch(url, opts, chunk => {
          while (chunk.length) {
            const offset = size % CHUNK;
            if (!offset) {
              if (staged + CHUNK > VM_HEAP) throw new Error("Concurrent downloads exceed script memory");
              pages.push(Buffer.alloc(CHUNK));
              staged += CHUNK;
            }
            const part = chunk.subarray(0, CHUNK - offset);
            pages.at(-1)!.set(part, offset);
            size += part.length;
            chunk = chunk.subarray(part.length);
          }
        });
        opts.signal?.throwIfAborted();
        onFetch?.(api.callId + ":" + id);
        const data = take();
        if (pages.length) {
          pending.set(id, { take, release });
          opts.signal?.addEventListener("abort", release, { once: true });
        }
        return { ...meta, id, size, data };
      } catch (error) {
        release();
        throw error;
      }
    },
  }, {
    name: "__next",
    async execute(id) {
      const download = typeof id === "string" && pending.get(id);
      if (!download) throw new Error("Download expired");
      return download.take();
    },
  }, {
    name: "__discard",
    async execute(id) {
      if (typeof id === "string") pending.get(id)?.release();
      return undefined;
    },
  }, {
    name: "__decode",
    async execute(data) {
      return new TextDecoder().decode(Buffer.from(String(data), "base64"));
    },
  }];
}
