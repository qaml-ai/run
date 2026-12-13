import { Buffer } from "node:buffer";
import type { CodemodeGlobal } from "@earendil-works/pi-durable/codemode";
import { CHUNK, VM_HEAP } from "../../../codemode-sandbox/src/guest.ts";
import { codemodeFetch } from "./tool-guards.ts";
import type { WebOptions } from "./web/registry.ts";

export function fetchGlobals(options: (signal?: AbortSignal) => Promise<WebOptions>, onFetch?: (id: string) => void): CodemodeGlobal[] {
  const pending = new Map<string, Uint8Array>();
  let staged = 0;
  return [{
    name: "__get",
    async execute(url, api, context) {
      if (typeof url !== "string") throw new TypeError("fetch requires a URL string");
      const opts = await options(context.abortSignal);
      const { bytes, ...meta } = await codemodeFetch(url, opts);
      const id = crypto.randomUUID();
      onFetch?.(api.callId + ":" + id);
      if (bytes.length > CHUNK) {
        if (staged + bytes.length > VM_HEAP) throw new Error("Script memory exceeded");
        pending.set(id, bytes);
        staged += bytes.length;
      }
      return { ...meta, id, size: bytes.length, data: Buffer.from(bytes.subarray(0, CHUNK)).toString("base64") };
    },
  }, {
    name: "__next",
    async execute(id) {
      const bytes = typeof id === "string" && pending.get(id);
      if (!bytes) throw new Error("Download expired");
      const rest = bytes.subarray(CHUNK);
      if (rest.length <= CHUNK) {
        pending.delete(id);
        staged -= bytes.buffer.byteLength;
      } else pending.set(id, rest);
      return Buffer.from(rest.subarray(0, CHUNK)).toString("base64");
    },
  }, {
    name: "__decode",
    async execute(data) {
      return new TextDecoder().decode(Buffer.from(String(data), "base64"));
    },
  }];
}
