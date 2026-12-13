export * from "./worker-with-codemode.ts";
export { default } from "./worker-with-codemode.ts";

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  if (String(input) === "https://example.org/bytes") {
    return new Response(new Uint8Array([0, 255, 128, 1]), { headers: { "Content-Type": "application/octet-stream" } });
  }
  return realFetch(input, init);
}) as typeof fetch;
