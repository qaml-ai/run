import Anthropic from "@anthropic-ai/sdk";
import { ORIGIN, type Stack } from "./onboarding.ts";

export function previewClient(stack: Stack, apiKey: string) {
  return new Anthropic({
    baseURL: ORIGIN + "/anthropic",
    apiKey,
    authToken: null,
    maxRetries: 0,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      return stack.ingress(url.pathname + url.search, {
        method: req.method,
        headers: req.headers,
        body: req.method === "GET" ? undefined : await req.arrayBuffer(),
      });
    }) as typeof fetch,
  });
}

export function redeem(stack: Stack, token: string, ip = "192.0.2.10", spoof?: string) {
  return stack.ingress("/v2/previews/redeem", {
    method: "POST",
    ip,
    headers: {
      Authorization: "Bearer " + token,
      ...(spoof ? { "X-Forwarded-For": spoof, "X-Internal-Preview-IP": spoof } : {}),
    },
  });
}
