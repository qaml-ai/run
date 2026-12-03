import { CodemodeSandboxDurableObject } from "@earendil-works/pi-codemode/cloudflare";
import { HttpRouter, HttpServerResponse } from "effect/http";

export class CodemodeSandbox extends CodemodeSandboxDurableObject {
  protected override maxInterruptBudget = 500_000;
  protected override maxMemoryLimitBytes = 32 * 1024 * 1024;
}

const health = HttpServerResponse.jsonUnsafe({ ok: true, service: "camelrun-v2-codemode-sandbox" });
const { handler } = HttpRouter.toWebHandler(HttpRouter.add("*", "*", health), { disableLogger: true });

export default { fetch: (request: Request) => handler(request) };
