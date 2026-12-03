import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const isStripeMode = Schema.is(Schema.Literals(["test", "live"]));
const billingConfig = Config.all({
  stripeMode: Config.String("STRIPE_MODE").pipe(
    Config.withDefault(""),
    Config.map((mode) => isStripeMode(mode) ? mode : undefined),
  ),
  stripeBillingUrl: Config.String("STRIPE_BILLING_URL").pipe(Config.option, Config.map(Option.getOrUndefined)),
  stripeSecretKey: Config.Redacted("STRIPE_SECRET_KEY").pipe(Config.option, Config.map(Option.getOrUndefined)),
  stripeWebhookSecret: Config.Redacted("STRIPE_WEBHOOK_SECRET").pipe(Config.option, Config.map(Option.getOrUndefined)),
});

export class BillingConfig extends Context.Service<BillingConfig, Config.Success<typeof billingConfig>>()(
  "camelrun/BillingConfig",
) {
  static readonly layer = Layer.effect(this)(billingConfig);

  static testLayer(overrides: Partial<BillingConfig["Service"]> = {}) {
    return Layer.succeed(this)({
      stripeMode: undefined,
      stripeBillingUrl: undefined,
      stripeSecretKey: undefined,
      stripeWebhookSecret: undefined,
      ...overrides,
    });
  }
}
