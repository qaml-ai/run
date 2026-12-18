import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import { call } from "./Client.ts";
import * as core from "./core/webhook.ts";
import type { Providers } from "./Providers.ts";
import { redact, reveal, type Secret } from "./secret.ts";

export interface WebhookProps extends Omit<core.WebhookInput, "secret"> {
  /** The signing secret (`Config.Redacted("WEBHOOK_SECRET")`). Changing it replaces the webhook. */
  secret?: Secret;
}

export interface WebhookAttributes extends Omit<core.WebhookState, "secret"> {
  secret: Redacted.Redacted<string> | undefined;
}

export type Webhook = Resource<"CamelRun.Webhook", WebhookProps, WebhookAttributes, never, Providers>;

/**
 * A webhook endpoint (`POST /v2/webhooks`). `url`, `events` and `enabled` change in place; a new `secret` replaces it.
 */
export const Webhook = Resource<Webhook>("CamelRun.Webhook");

const toInput = (p: WebhookProps): core.WebhookInput => ({ ...p, secret: reveal(p.secret) });
const toAttributes = (s: core.WebhookState): WebhookAttributes => ({ ...s, secret: redact(s.secret) });
const toState = (a: WebhookAttributes): core.WebhookState => ({ ...a, secret: reveal(a.secret) });

export const WebhookProvider = () =>
  Provider.succeed(Webhook, {
    stables: ["id", "secret"],
    diff: Effect.fn(function* ({ olds, news }) {
      if (!isResolved(news)) return undefined;
      return core.webhookChange(olds && toInput(olds), toInput(news)) === "replace"
        ? ({ action: "replace" } as const)
        : undefined;
    }),
    read: Effect.fn(function* ({ output }) {
      if (!output) return undefined;
      const live = yield* call(`Reading webhook ${output.id}`, (c) => core.readWebhook(c, toState(output)));
      return live && toAttributes(live);
    }),
    reconcile: Effect.fn(function* ({ news, output }) {
      const state = yield* call(`Saving webhook ${news.url}`, (c) =>
        core.reconcileWebhook(c, toInput(news), output && toState(output)),
      );
      return toAttributes(state);
    }),
    delete: Effect.fn(function* ({ output }) {
      yield* call(`Deleting webhook ${output.id}`, (c) => core.deleteWebhook(c, toState(output)));
    }),
  });
