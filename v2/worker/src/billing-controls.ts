import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { ConflictError, ServiceUnavailableError, ValidationError, toApiError } from "./effect/errors.ts";
import { fmtUsd, nextMonthStartUtc } from "./funding-guard.ts";

const minUsd = 1;
const maxUsd = 10000;

const billingErrors = {
  cap_above_self_serve_max: () => new ValidationError({
    code: "cap_above_self_serve_max", message: "Monthly caps above $10,000 are set by camelRun support: email support@camelai.com.",
  }),
  cap_managed_by_camelrun: () => new ConflictError({
    code: "cap_managed_by_camelrun", message: "camelRun manages this account's billing. To change the monthly cap, email support@camelai.com.",
  }),
  billing_settings_unavailable: () => new ServiceUnavailableError({
    code: "billing_settings_unavailable", message: "Billing settings aren't available on this account yet. Try again later today.",
  }),
};
const controlError = (code: keyof typeof billingErrors) => billingErrors[code]();

export function billingError(code: keyof typeof billingErrors) {
  return toApiError(controlError(code));
}

const invalid = (message: string) => new ValidationError({ code: "invalid_request", message });
const decodePatch = Schema.decodeUnknownEffect(Schema.Struct({
  monthlyCapUsd: Schema.optional(Schema.Unknown),
  confirm: Schema.optional(Schema.Unknown),
}), { onExcessProperty: "error" });
const decodeCap = Schema.decodeUnknownEffect(Schema.Number.check(
  Schema.makeFilter(Number.isInteger), Schema.isGreaterThanOrEqualTo(minUsd),
));
const decodeConfirm = Schema.decodeUnknownEffect(Schema.UndefinedOr(Schema.Boolean));

const parsePatch = Effect.fn("BillingControls.billingPatch")(function*(value: unknown) {
  const body = yield* decodePatch(value).pipe(Effect.mapError(({ issue }) => invalid(issue._tag === "InvalidType"
    ? "Expected a JSON object."
    : "`PATCH /v2/billing` takes only `monthlyCapUsd` and `confirm`.")));
  if (body.monthlyCapUsd === undefined) return yield* invalid("Send `monthlyCapUsd`.");
  const monthlyCapUsd = yield* decodeCap(body.monthlyCapUsd).pipe(
    Effect.mapError(() => invalid("`monthlyCapUsd` must be whole dollars from $1 to $10,000.")),
  );
  if (monthlyCapUsd > maxUsd) return yield* billingErrors.cap_above_self_serve_max();
  const confirm = yield* decodeConfirm(body.confirm).pipe(Effect.mapError(() => invalid("`confirm` must be true or false.")));
  return { monthlyCapUsd, confirm };
});

export class BillingControlsService extends Context.Service<BillingControlsService, {
  billingPatch: typeof parsePatch;
  billingError: typeof controlError;
}>()("camelrun/BillingControlsService") {
  static readonly layer = Layer.succeed(this)({ billingPatch: parsePatch, billingError: controlError });
}

export function billingPatch(value: unknown) {
  return Effect.runSync(BillingControlsService.use((service) => service.billingPatch(value)).pipe(
    Effect.provide(BillingControlsService.layer), Effect.mapError(toApiError),
  ));
}

export function monthlyCapControl(selfServe: boolean) {
  return { selfServe, minUsd, maxUsd };
}

export function capConfirmation(fromUsd: number, toUsd: number, monthSpendUsd: number, now: number) {
  // Setting a finite cap on an unlimited account lowers it.
  const raise = fromUsd > 0 && toUsd > fromUsd;
  const blocksNow = monthSpendUsd >= toUsd;
  if (!raise && !blocksNow) return;

  const roomUsd = Number(Math.max(0, toUsd - monthSpendUsd).toFixed(8));
  const date = nextMonthStartUtc(now);
  const roomText = roomUsd > 0 && roomUsd < 0.01 ? "less than $0.01" : fmtUsd(roomUsd);
  const message = raise
    ? `This leaves ${roomText} under your monthly cap.`
    : "New runs and paid calls on camelRun models are refused until the 1st (UTC) or until you raise the cap. Runs on your own model keys can still start and use running time, and work already running can finish within the budget it started with.";
  return {
    error: { code: "confirmation_required", message: `${message} Send confirm: true to apply it.` },
    effect: { message, monthlyCap: { fromUsd, toUsd, direction: raise ? "raise" : "lower",
      roomUsd, monthSpendUsd, blocksNow, resetsAt: new Date(date).toISOString() } },
  };
}
