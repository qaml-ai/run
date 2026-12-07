// SPIKE (do not merge): the Varlock ingress entry plus /__spike/* routes that deliberately leak a DUMMY sensitive
// value (pilot only), to see what Varlock redacts or blocks. Never deploy with a real secret.
import "@varlock/cloudflare-integration/init";
import { ENV } from "varlock/env";
import ingress from "./index.ts";
import type { Env } from "./index.ts";

function shape(value: unknown): unknown {
  if (typeof value === "string") return `<string ${value.length}>`;
  if (Array.isArray(value)) return value.map(shape);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v)]));
  return value;
}

export default {
  async fetch(request: Request, env: Env & Record<string, unknown>, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    const secret = String(env.ADMIN_SECRET ?? "");
    switch (pathname) {
      case "/__spike/env-shape": {
        // What __VARLOCK_ENV holds, with every string replaced by its length.
        const raw = typeof env.__VARLOCK_ENV === "string" ? env.__VARLOCK_ENV : "";
        const names = Object.keys(env).sort();
        return new Response(JSON.stringify({
          bindingNames: names,
          varlockEnvBytes: raw.length,
          varlockEnvShape: raw ? shape(JSON.parse(raw)) : null,
          envMatchesBinding: (ENV as Record<string, unknown>).ADMIN_SECRET === env.ADMIN_SECRET,
          envKeys: Object.keys(ENV as object).sort(),
        }, null, 1), { headers: { "content-type": "application/json" } });
      }
      case "/__spike/log": {
        console.log("plain arg:", secret);
        console.log(`template: ${secret}`);
        console.log({ nested: { deeper: secret } });
        console.log(JSON.stringify({ json: secret }));
        console.error(new Error(`error message: ${secret}`));
        console.warn("prefix-" + secret.slice(0, 12), secret.slice(12));
        return new Response("logged\n");
      }
      case "/__spike/leak-string":
        return new Response(`secret=${secret}\n`);
      case "/__spike/leak-json":
        return Response.json({ secret });
      case "/__spike/leak-bytes":
        return new Response(new TextEncoder().encode(`bytes ${secret}\n`));
      case "/__spike/leak-header":
        return new Response("header\n", { headers: { "x-spike": secret } });
      case "/__spike/leak-stream": {
        const half = Math.floor(secret.length / 2);
        const enc = new TextEncoder();
        const parts = ["start ", secret.slice(0, half), secret.slice(half), " end\n"];
        const body = new ReadableStream({
          async pull(c) {
            const next = parts.shift();
            if (next === undefined) return c.close();
            c.enqueue(enc.encode(next));
            await new Promise((r) => setTimeout(r, 50));
          },
        });
        return new Response(body);
      }
      case "/__spike/leak-base64":
        return new Response(`b64 ${btoa(secret)}\n`);
      case "/__spike/leak-passthrough": {
        // A Response not built by this Worker's code: what a proxied V2 answer looks like to the patch.
        const upstream = await fetch(`data:text/plain,${encodeURIComponent(`passthrough ${secret}`)}`).catch(() => null);
        return upstream ?? new Response("data: URLs unsupported\n", { status: 501 });
      }
      default:
        return ingress.fetch(request, env);
    }
  },
};
