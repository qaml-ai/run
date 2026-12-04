import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export type Json = Record<string, unknown>;

export const isString = Schema.is(Schema.String);
export const isNumber = Schema.is(Schema.Number);
export const isNonEmptyString = Schema.is(Schema.NonEmptyString);
export const isArray: (value: unknown) => value is unknown[] = Array.isArray;
export const isCompatId = Schema.is(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/)));
export const isOpenAIFileId = Schema.is(Schema.String.check(Schema.isPattern(/^file-[A-Za-z0-9_-]{1,128}$/)));
export const isOpenAIFileName = Schema.is(Schema.String.check(
  Schema.isBetweenLength(1, 255),
  Schema.makeFilter((name) => !/[\\/\u0000-\u001f\u007f]/.test(name)),
));

export const isObject = Schema.is(Schema.declare<Json>((value): value is Json =>
  value !== null && typeof value === "object" && !Array.isArray(value)));

export function isStringRecord(value: unknown): value is Record<string, string> {
  return isObject(value) && Object.values(value).every(isString);
}

export function arrayItems(value: unknown): readonly unknown[] {
  return isArray(value) ? value : [];
}

const decodeNonBlankString = Schema.decodeUnknownOption(Schema.Trim.check(Schema.isNonEmpty()));

export function nonBlankString(value: unknown): string | undefined {
  return Option.getOrUndefined(decodeNonBlankString(value));
}

export function stringOrNull(value: unknown): string | null {
  return isString(value) ? value : null;
}

export const JsonText = Schema.fromJsonString(Schema.Unknown);
export const decodeJson = Schema.decodeUnknownOption(JsonText);
