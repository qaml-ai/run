import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { legacy } from "./api/support.ts";
import type { DomainError } from "./effect/errors.ts";

/** Future transactional email integration. No sender is configured or called today.
 * Password identities retain verified=false until an implementation delivers and
 * consumes a single-use verification link. Do not infer verification from login.
 */
export interface EmailSender {
  sendVerification(input: {
    to: string;
    verificationUrl: string;
    expiresAt: number;
    idempotencyKey: string;
  }): Promise<void>;
}

type VerificationEmail = Parameters<EmailSender["sendVerification"]>[0];

export class EmailSenderService extends Context.Service<EmailSenderService, {
  readonly sendVerification: (input: VerificationEmail) => Effect.Effect<void, DomainError>;
}>()("camelrun/EmailSenderService") {
  static layer(sender: EmailSender): Layer.Layer<EmailSenderService> {
    return Layer.succeed(EmailSenderService, {
      sendVerification: Effect.fn("EmailSenderService.sendVerification")((input: VerificationEmail) =>
        legacy(() => sender.sendVerification(input))),
    });
  }
}
