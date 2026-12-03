import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SchemaIssue from "effect/SchemaIssue";
import { ValidationError, toApiError } from "../effect/errors.ts";

/** The longest language tag an agent takes. */
export const MAX_LANGUAGE_LENGTH = 35;

const english = new Intl.DisplayNames(["en"], { type: "language", fallback: "none" });
const invalidLanguage = `language must be a BCP 47 language tag of at most ${MAX_LANGUAGE_LENGTH} characters, such as "en", "es-ES", "pt-BR" or "zh-Hant", or null`;

/** An agent's named BCP 47 language in canonical form, or null for none. */
export const LanguageSchema = Schema.NullOr(Schema.String.check(
  Schema.isMaxLength(MAX_LANGUAGE_LENGTH),
  Schema.isPattern(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/),
).pipe(Schema.decodeTo(Schema.String, {
  decode: SchemaGetter.transformEffect((value: string) => Effect.try({
    // Intl.DisplayNames({ type: "language" }).of(tag) rejects extension/private-use tags
    // (such as "en-x-foo" or "en-u-nu-thai") with RangeError and returns undefined for unknown languages.
    try: () => {
      const [tag] = Intl.getCanonicalLocales(value);
      if (!tag || !english.of(new Intl.Locale(tag).language) || !english.of(tag)) throw new RangeError(invalidLanguage);
      return tag;
    },
    catch: () => new SchemaIssue.InvalidValue({ message: invalidLanguage }),
  })),
  encode: SchemaGetter.passthrough(),
})));

const decodeLanguage = Schema.decodeUnknownEffect(LanguageSchema);
export const languageInputEffect = Effect.fn("Language.input")((value: unknown) =>
  decodeLanguage(value).pipe(Effect.mapError(() => new ValidationError({ code: "invalid_language", message: invalidLanguage }))),
);

/**
 * An agent's `language`: a BCP 47 tag ("en", "es-ES", "pt-BR", "zh-Hant") in its canonical form, or null for none.
 * Junk is refused: a tag that is not well formed, one with no primary language (private use, grandfathered), or one
 * whose language has no name.
 */
export function languageInput(value: unknown): string | null {
  return Effect.runSync(languageInputEffect(value).pipe(Effect.mapError(toApiError)));
}

function displayedLanguage(tag: string, locale: string): string | undefined {
  try {
    return new Intl.DisplayNames([locale], { type: "language" }).of(tag);
  } catch {
    return undefined;
  }
}

/** A language's name in English and in itself: "Spanish (español)", or once where they are the same ("English"). */
export function languageName(tag: string): string {
  const inEnglish = displayedLanguage(tag, "en") ?? tag;
  const own = displayedLanguage(tag, tag);
  return own && own !== inEnglish ? `${inEnglish} (${own})` : inEnglish;
}

/**
 * The system prompt section for an agent's language: one fixed sentence per tag, so the prompt (and its cached prefix)
 * is the same text on every turn.
 */
export function languageInstructions(tag: string): string {
  return `Language: reply in ${languageName(tag)} by default. If the person clearly writes in another language, reply in that language instead.`;
}

/**
 * Combines base system instructions with the fixed language section when a language is set.
 * Returns `null` when both are empty/unset.
 */
export function composeInstructionsWithLanguage(
  instructions: string | null | undefined,
  language: string | null | undefined,
): string | null {
  const base = instructions || "";
  if (!language) return base || null;
  const section = languageInstructions(language);
  return base ? `${base}\n\n${section}` : section;
}

/**
 * Resolves the `language` value to pass to `AgentDO.initAgent` during an agent upsert:
 * - Explicit `inputLanguage` (including `null` to clear) is validated and always wins.
 * - On create (`created === true`), inherits `definitionLanguage` (or `null` if unset).
 * - On update (`created === false`) when `inputLanguage === undefined`, returns `undefined` so
 *   `initAgent` preserves the existing agent's per-agent language (including an explicit `null`).
 */
export function resolveUpsertLanguage(opts: {
  inputLanguage: unknown;
  definitionLanguage?: unknown;
  created: boolean;
}): string | null | undefined {
  if (opts.inputLanguage !== undefined) return languageInput(opts.inputLanguage);
  return opts.created ? languageInput(opts.definitionLanguage ?? null) : undefined;
}

/**
 * Resolves the persisted `AgentConfig.language` inside `AgentDO.initAgent`:
 * - When `incomingLanguage !== undefined`, validates and stores it (`null` clears).
 * - When `incomingLanguage === undefined`, preserves `existingLanguage ?? null`.
 */
export function resolveStoredLanguage(
  incomingLanguage: unknown,
  existingLanguage: string | null | undefined,
): string | null {
  return incomingLanguage !== undefined ? languageInput(incomingLanguage) : existingLanguage ?? null;
}

/**
 * A tag's primary language as providers name it: lowercase ISO 639-1 where there is one ("pt-BR" → "pt", "som" → "so"),
 * with the deprecated codes some still use mapped to the current ones (iw → he, in → id, nb and nn → no; fil → tl).
 * Undefined for a tag that is not well formed.
 */
export function primaryLanguage(tag: string | undefined): string | undefined {
  if (!tag) return undefined;
  let base: string;
  try { base = new Intl.Locale(tag).language.toLowerCase(); } catch { return undefined; }
  return ({ iw: "he", in: "id", ji: "yi", nb: "no", nn: "no", fil: "tl" } as Record<string, string>)[base] ?? base;
}

/**
 * ElevenLabs Agents' languages (the agent's `language`, for its speech recognition and Eleven v4's speech): lowercase
 * ISO 639-1, else ISO 639-3 where there is none.
 */
const ELEVENLABS_LANGUAGES = new Set((
  "af am ar hy as ast az be bn bs bg my yue ca ceb hr cs da nl en et fil fi fr ff gl ka de el gu ha he hi hu is id it " +
  "ja kn kk ko ky lo ln lt lg lb mk ms ml mt zh mi mr mn ne no oc or ps fa pl pt pa ro ru sr sn sd sk sl so ckb es sw " +
  "sv tg ta te th tr uk ur uz vi cy wo"
).split(" "));

/** A language as ElevenLabs Agents takes it, or undefined where it takes none. */
export function elevenlabsLanguage(tag: string | undefined): string | undefined {
  const base = primaryLanguage(tag);
  const code = base === "tl" ? "fil" : base;
  return code && ELEVENLABS_LANGUAGES.has(code) ? code : undefined;
}
