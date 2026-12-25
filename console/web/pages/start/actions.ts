import { onStarterCredit, STARTER_MODEL } from "@/components/billing-banner";
import { accountMap } from "@/lib/account-session";
import { api, ApiError, type Billing } from "@/lib/api";
import { sendMessage } from "@/lib/client/sessions";
import {
  BUILTINS, keyFor, readGetStarted, writeGetStarted, type Action, type AgentDraft, type Attempt, type Built,
} from "@/lib/get-started";
import { setupScope, type Origin } from "@/lib/setup-runs";
import { arrived, recordHelper, watchJob } from "@/lib/setup-jobs";
import type { Funding } from "./funding";

const modelFor = (billing: Billing) =>
  onStarterCredit(billing) ? { model: billing.starterCreditModel ?? STARTER_MODEL } : {};

function remember(action: Action, attempt: Attempt, admitted = false) {
  writeGetStarted(current => {
    const records = current.attempts?.[action] ?? [];
    const remaining = records.filter(row => admitted ? row.requestId !== attempt.requestId : row.input !== attempt.input);
    if (!admitted) remaining.push(attempt);
    return { ...current, attempts: { ...current.attempts, [action]: remaining.length ? remaining : undefined } };
  });
}

// Store only the identifiers needed for a retry. The session PUT also returns a bearer token.
async function provision(action: Action, attempt: Attempt, base: string, instructions: string, billing: Billing) {
  const savedKey = attempt.slug ?? attempt.session?.key;
  const suffix = savedKey === base ? 1 : Number(savedKey?.slice(base.length + 1));
  const valid = savedKey === base || (Number.isSafeInteger(suffix) && suffix > 1 && savedKey === `${base}-${suffix}`);
  if (!valid) attempt = { ...attempt, session: undefined, slug: undefined };
  if (attempt.session && (action !== "build" || attempt.session.key === attempt.slug)) return attempt.session;
  const helper = action !== "build";
  const config = { ...modelFor(billing), instructions, builtins: helper ? ["web_fetch", "web_search"] : BUILTINS };
  for (let n = valid ? suffix : 1; ; n++) {
    const key = n === 1 ? base : `${base}-${n}`;
    try {
      if (!helper && attempt.slug !== key) {
        await api(`/v2/definitions/${encodeURIComponent(key)}`, {
          method: "PUT", headers: { "If-None-Match": "*" }, body: config, manualRetry: true,
        });
        attempt = { ...attempt, slug: key };
        remember(action, attempt);
      }
      const { id } = await api<{ id: string }>(`/v2/agents/${encodeURIComponent(key)}`, {
        method: "PUT", headers: { "If-None-Match": "*" }, body: helper ? config : { definition: key }, manualRetry: true,
      });
      if (helper) recordHelper(id, action === "demo");
      const session = { id, key };
      remember(action, { ...attempt, session });
      return session;
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 412)) throw error;
      // A collision on the session also requires a new definition. Never bind to a stranger's slug.
      attempt = { ...attempt, slug: undefined };
      remember(action, attempt);
    }
  }
}

type Target = { id: string } | { base: string; instructions: string };
const inflight = accountMap<string, Promise<{ id: string; key: string; runId: string }>>();

/** A lost message response retries with the same idempotency key on the same session. */
export function submit(funding: Funding, action: Action, target: Target, prompt: string,
  form?: Attempt["form"], options?: { outputSchema?: Record<string, unknown>; origin?: Origin; ownsClaim?: () => boolean }) {
  const input = JSON.stringify([target, prompt]);
  const key = JSON.stringify([setupScope(), action, input]);
  const pending = inflight.get(key);
  if (pending) return pending;
  const send = funding.submit(async billing => {
    const saved = readGetStarted().attempts?.[action]?.find(row => row.input === input);
    const attempt = saved ?? { input, requestId: crypto.randomUUID(), form };
    remember(action, attempt);
    const session = "id" in target ? { id: target.id, key: "" }
      : await provision(action, attempt, target.base, target.instructions, billing);
    // The writer can be replaced or claimed in another tab while the two PUTs are in flight.
    if (options?.ownsClaim && !options.ownsClaim()) throw new DOMException("Aborted", "AbortError");
    if (options?.origin) arrived(session.id, options.origin);
    const run = await sendMessage(session.id, prompt, undefined, { idempotencyKey: attempt.requestId, outputSchema: options?.outputSchema });
    watchJob(session.id, run.id, options?.origin);
    remember(action, attempt, true);
    return { ...session, runId: run.id };
  }).finally(() => inflight.delete(key));
  inflight.set(key, send);
  return send;
}

export async function buildAgent(draft: AgentDraft, funding: Funding, origin: "website" | "sentence", ownsClaim?: () => boolean): Promise<Built> {
  const target = { base: keyFor(draft.name), instructions: draft.instructions };
  const { id, key, runId } = await submit(funding, "build", target, draft.firstTask, undefined, { origin, ownsClaim });
  return { agentId: id, key, draft, runId, asked: [] };
}
