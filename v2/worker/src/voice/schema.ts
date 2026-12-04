import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as Struct from "effect/Struct";
import { BadRequestError } from "../effect/errors.ts";

export const VOICE_LIMITS = {
  maxMinutes: { default: 30, min: 1, max: 720 },
  perTenant: 50,
  metadataBytes: 4096,
  speakers: 50,
  speakerNameChars: 40,
};

const byteLength = (text: string) => new TextEncoder().encode(text).byteLength;
const minLength = (size: number) => Schema.isMinLength(size, {
  message: `Too small: expected string to have >=${size} characters`,
});
const maxLength = (size: number) => Schema.isMaxLength(size, {
  message: `Too big: expected string to have <=${size} characters`,
});
const minNumber = (value: number) => Schema.isGreaterThanOrEqualTo(value, {
  message: `Too small: expected number to be >=${value}`,
});
const maxNumber = (value: number) => Schema.isLessThanOrEqualTo(value, {
  message: `Too big: expected number to be <=${value}`,
});

const jsonRecord = Schema.Record(Schema.String, Schema.Unknown);
const callMetadata = jsonRecord.check(Schema.makeFilter((value) =>
  byteLength(JSON.stringify(value)) <= VOICE_LIMITS.metadataBytes || "metadata must be at most 4 KB of JSON",
));
const speakerKey = Schema.String.pipe(Schema.decodeTo(Schema.String.check(Schema.makeFilter((key) =>
  (key.length >= 1 && key.length <= 100) || "Invalid key in record",
))));
const callSpeakers = Schema.Record(
  speakerKey,
  Schema.String.check(minLength(1), maxLength(VOICE_LIMITS.speakerNameChars)),
).check(Schema.makeFilter((value) =>
  Object.keys(value).length <= VOICE_LIMITS.speakers || `speakers must name at most ${VOICE_LIMITS.speakers} users`,
));
const editableFields = {
  speakers: Schema.mutableKey(Schema.optional(callSpeakers)),
  metadata: Schema.mutableKey(Schema.optional(callMetadata)),
};
const providerMessage = 'Invalid option: expected one of "openai"|"elevenlabs"';
const provider = Schema.Literals(["openai", "elevenlabs"]).annotate({ message: providerMessage });
const languagePattern = /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/i;
const sdpMaxBytes = 64 * 1024;
const finite = Schema.Number.check(Schema.makeFilter((value) =>
  Number.isFinite(value) || `Invalid input: expected number, received ${value}`,
  undefined,
  true,
));

export const VoiceCallOptions = Schema.Struct({
  agent: Schema.String.check(Schema.isPattern(/^agt_[a-zA-Z0-9_-]{4,64}$/, { message: "agent must be a valid agent id" })),
  provider,
  model: Schema.optional(Schema.String),
  voice: Schema.optional(Schema.String),
  instructions: Schema.optional(Schema.String.check(maxLength(8_000))),
  language: Schema.optional(Schema.String.check(Schema.isPattern(languagePattern, {
    message: `Invalid string: must match pattern ${languagePattern}`,
  }))),
  subject: Schema.optional(Schema.String.check(
    minLength(1), maxLength(200), Schema.makeFilter((value) => !!value.trim() || "subject is required"),
  )),
  bucket: Schema.optional(Schema.String),
  context: Schema.optional(jsonRecord),
  keyScope: Schema.optional(Schema.String.check(minLength(1), maxLength(100))),
  maxMinutes: Schema.optional(finite.check(
    Schema.makeFilter((value) => Number.isInteger(value) || "Invalid input: expected int, received number"),
    Schema.isGreaterThanOrEqualTo(Number.MIN_SAFE_INTEGER, {
      message: `Too small: expected int to be >=${Number.MIN_SAFE_INTEGER}`,
    }),
    Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER, {
      message: `Too big: expected int to be <=${Number.MAX_SAFE_INTEGER}`,
    }),
    minNumber(VOICE_LIMITS.maxMinutes.min),
    maxNumber(VOICE_LIMITS.maxMinutes.max),
  )),
  spendLimitUsd: Schema.optional(finite.check(minNumber(0))),
  metadata: editableFields.metadata,
  speakers: editableFields.speakers,
  interruptResponse: Schema.optional(Schema.Boolean),
}).mapFields(Struct.map(Schema.mutableKey));

export const VoiceCallInput = Schema.Struct({
  ...VoiceCallOptions.fields,
  sdp: Schema.mutableKey(Schema.optional(Schema.String.check(
    minLength(1),
    maxLength(sdpMaxBytes),
    Schema.makeFilter((value) => byteLength(value) <= sdpMaxBytes || "sdp must be at most 64 KB"),
  ))),
}).check(Schema.makeFilter((value) =>
  value.provider !== "openai" || value.sdp !== undefined
    ? undefined
    : { path: ["sdp"], issue: "sdp is required for OpenAI calls" },
));
export type VoiceCallInput = typeof VoiceCallInput.Type;

export const VoiceCall = Schema.Struct({
  id: Schema.String,
  state: Schema.Literals(["connecting", "live", "ending", "ended"]),
  provider,
  model: Schema.String,
  voice: Schema.String,
  agent: Schema.String,
  subject: Schema.String,
  startedAt: Schema.NullOr(finite),
  endedAt: Schema.NullOr(finite),
  expiresAt: finite,
  maxMinutes: finite,
  spendLimitUsd: Schema.optional(Schema.NullOr(finite)),
  reason: Schema.NullOr(Schema.String),
  turns: finite,
  asks: finite,
  audioSeconds: finite,
  costUsd: finite,
  metadata: jsonRecord,
  speakers: Schema.Record(Schema.String, Schema.String),
}).mapFields(Struct.map(Schema.mutableKey));
export type VoiceCall = typeof VoiceCall.Type;

export const VoiceCallCreated = Schema.Struct({
  ...VoiceCall.fields,
  connect: Schema.mutableKey(Schema.Union([
    Schema.Struct({ sdpAnswer: Schema.mutableKey(Schema.String) }),
    Schema.Struct({ signedUrl: Schema.mutableKey(Schema.String), conversationId: Schema.mutableKey(Schema.String) }),
  ])),
});
export type VoiceCallCreated = typeof VoiceCallCreated.Type;

export const VoiceCallUpdate = Schema.Struct(editableFields);
export type VoiceCallUpdate = typeof VoiceCallUpdate.Type;

export const VoiceTranscriptInput = Schema.Struct({
  speaker: Schema.String.check(minLength(1), maxLength(100)),
  text: Schema.String.check(minLength(1), maxLength(4_000)),
  seconds: Schema.optional(finite.check(minNumber(0), maxNumber(600))),
  startedAt: Schema.optional(finite.check(minNumber(0))),
  endedAt: Schema.optional(finite.check(minNumber(0))),
}).mapFields(Struct.map(Schema.mutableKey));
export type VoiceTranscriptInput = typeof VoiceTranscriptInput.Type;

export const VoiceCallEndInput = Schema.Struct({
  reason: Schema.optional(Schema.String.check(maxLength(100))),
}).mapFields(Struct.map(Schema.mutableKey));
export type VoiceCallEndInput = typeof VoiceCallEndInput.Type;

const excessKey = "Unexpected key";
const formatInputIssue = SchemaIssue.makeFormatterStandardSchemaV1({
  leafHook: (issue) => {
    if (issue._tag === "UnexpectedKey") return excessKey;
    if (issue._tag === "MissingKey" || issue._tag === "InvalidType") {
      const actual = SchemaIssue.hasInput(issue) ? issue.input : undefined;
      const received = actual === null ? "null" : Array.isArray(actual) ? "array" : typeof actual;
      if (issue._tag === "MissingKey") return `Invalid input: expected string, received ${received}`;
      const expected = issue.ast._tag === "Objects"
        ? issue.ast.indexSignatures.length ? "record" : "object"
        : issue.ast._tag.toLowerCase();
      return `Invalid input: expected ${expected}, received ${received}`;
    }
    return SchemaIssue.defaultLeafHook(issue);
  },
});

export const decodeVoiceInput = Effect.fn("Voice.decodeInput")(<A>(schema: Schema.ConstraintDecoder<A>, value: unknown) =>
  Schema.decodeUnknownEffect(schema, { onExcessProperty: "error", errors: "all", reportInput: true })(value).pipe(
    Effect.mapError((error) => {
      const { issues } = formatInputIssue(error.issue);
      const issue = issues.find(({ message }) => message !== excessKey);
      if (issue) {
        const path = issue.path?.map(String).join(".") || "body";
        return new BadRequestError({
          code: "invalid_request",
          message: `${path}: ${path === "provider" ? providerMessage : issue.message}`,
        });
      }
      const keys = issues.flatMap(({ path }) => (path ?? []).map((key) => `"${String(key)}"`));
      const message = `body: Unrecognized key${keys.length === 1 ? "" : "s"}: ${keys.join(", ")}`;
      return new BadRequestError({ code: "invalid_request", message });
    }),
  ),
);
