// Loaded by the onboarding wrapper. Background work stays on its original request.
import type worker from "../../worker/src/index.ts";
import type { Env } from "../../worker/src/types.ts";

type Mode = "deliver" | "fail" | "hang";
const messages: unknown[] = [];
const attempts = { deliver: 0, fail: 0, hang: 0 };
let mode: Mode = "deliver";
let pending = 0;

export async function fetchWithTestEmail(app: typeof worker, request: Request, env: Env, ctx: ExecutionContext) {
  if (new URL(request.url).pathname === "/_onboarding/email" && request.headers.get("x-admin-key") === env.ADMIN_SECRET) {
    if (request.method === "POST") {
      const input = await request.json<{ mode: Mode }>();
      if (!Object.hasOwn(attempts, input.mode)) return new Response(null, { status: 400 });
      mode = input.mode;
    }
    return Response.json({ messages, attempts, pending });
  }

  const delivery = mode;
  const EMAIL = { async send(message: unknown) {
    attempts[delivery]++;
    if (delivery === "fail") throw new Error("E_RECIPIENT_SUPPRESSED");
    // The test releases a held send only after signup has answered.
    while (delivery === "hang" && mode === "hang") await scheduler.wait(25);
    messages.push(message);
    return { messageId: String(messages.length) };
  } };
  const testCtx = Object.create(ctx) as ExecutionContext;
  testCtx.waitUntil = work => {
    pending++;
    ctx.waitUntil(work.finally(() => { pending--; }));
  };
  return app.fetch(request, { ...env, EMAIL }, testCtx);
}
