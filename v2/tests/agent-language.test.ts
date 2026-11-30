import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CamelRun } from "../sdk/src/index.ts";
import {
  composeInstructionsWithLanguage,
  elevenlabsLanguage,
  languageInput,
  languageInstructions,
  languageName,
  MAX_LANGUAGE_LENGTH,
  primaryLanguage,
  resolveStoredLanguage,
  resolveUpsertLanguage,
} from "../worker/src/lib/language.ts";
import {
  agentChangeFingerprint,
  buildAgentChangePayload,
} from "../worker/src/pi/agent-change.ts";
import { ApiError } from "../worker/src/types.ts";

const SPANISH =
  "Language: reply in Spanish (español) by default. If the person clearly writes in another language, reply in that language instead.";

describe("languageInput, languageName, and languageInstructions", () => {
  it("canonicalizes valid BCP 47 tags and accepts null to clear", () => {
    const cases: Array<[string, string]> = [
      ["en", "en"],
      ["es", "es"],
      ["es-ES", "es-ES"],
      ["pt-br", "pt-BR"],
      ["zh-hant", "zh-Hant"],
      ["zh-TW", "zh-TW"],
      ["es-419", "es-419"],
      ["EN-us", "en-US"],
    ];
    for (const [given, expected] of cases) {
      assert.equal(languageInput(given), expected, given);
    }
    assert.equal(languageInput(null), null);
  });

  it("rejects invalid, unknown, non-string, and overly long language tags with 400 invalid_language", () => {
    assert.equal(MAX_LANGUAGE_LENGTH, 35);
    const junk: unknown[] = [
      "",
      "e",
      "zz",
      "qaa",
      "english",
      "en_US",
      "en--US",
      "x-private",
      "en-x-foo",
      "en-u-nu-thai",
      "en-t-fr",
      "i-klingon",
      "es-ES-",
      " en",
      "en ",
      "klingon!",
      "not a tag",
      "a".repeat(36),
      "es-ES-valencia-xxxxxxxxxxxxxxxxxxxxx",
      5,
      true,
      {},
      [],
      undefined,
    ];
    for (const value of junk) {
      assert.throws(
        () => languageInput(value),
        (err: unknown) => {
          assert.ok(err instanceof ApiError, `expected ApiError for ${JSON.stringify(value)}`);
          assert.equal(err.status, 400);
          assert.equal(err.code, "invalid_language");
          assert.match(err.message, /language must be a BCP 47 language tag/);
          return true;
        },
        JSON.stringify(value),
      );
    }
  });

  it("formats language names in English and in themselves, and produces stable system prompt text", () => {
    assert.equal(languageName("es"), "Spanish (español)");
    assert.equal(languageName("en"), "English");
    assert.equal(languageName("pt-BR"), "Brazilian Portuguese (português (Brasil))");
    assert.equal(languageInstructions("es"), SPANISH);
    assert.equal(languageInstructions("es"), languageInstructions("es"));
    // Even if an extension/private-use tag reaches languageName (e.g. legacy stored value), it never throws.
    assert.equal(languageName("en-x-foo"), "en-x-foo");
    assert.equal(languageName("en-u-nu-thai"), "en-u-nu-thai");
  });

  it("preserves existing voice language helpers", () => {
    assert.equal(primaryLanguage("pt-BR"), "pt");
    assert.equal(primaryLanguage("iw"), "he");
    assert.equal(primaryLanguage("fil"), "tl");
    assert.equal(primaryLanguage(undefined), undefined);
    assert.equal(elevenlabsLanguage("pt-BR"), "pt");
    assert.equal(elevenlabsLanguage("fil"), "fil");
    assert.equal(elevenlabsLanguage("es-ES"), "es");
  });
});

describe("buildAgentChangePayload and agentChangeFingerprint", () => {
  const baseParams = {
    model: { provider: "openai", modelId: "gpt-5" },
    thinkingLevel: null,
    tools: [],
  };

  it("injects language instructions after base instructions and keeps fingerprint stable across turns", () => {
    const first = buildAgentChangePayload({
      ...baseParams,
      instructions: "Be brief.",
      language: "es",
    });
    const second = buildAgentChangePayload({
      ...baseParams,
      instructions: "Be brief.",
      language: "es",
    });
    assert.equal(first.instructions, `Be brief.\n\n${SPANISH}`);
    assert.equal(first.instructions, second.instructions);
    assert.equal(agentChangeFingerprint(first), agentChangeFingerprint(second));
  });

  it("handles empty base instructions with a language, and omits Language: when unset", () => {
    const langOnly = buildAgentChangePayload({
      ...baseParams,
      instructions: "",
      language: "ja",
    });
    assert.equal(langOnly.instructions, languageInstructions("ja"));

    const plain = buildAgentChangePayload({
      ...baseParams,
      instructions: "Be brief.",
      language: null,
    });
    assert.equal(plain.instructions, "Be brief.");
    assert.ok(!plain.instructions?.includes("Language:"));

    const empty = buildAgentChangePayload({
      ...baseParams,
      instructions: "",
      language: null,
    });
    assert.equal(empty.instructions, null);
  });

  it("changes agentChangeFingerprint whenever language is added, changed, or cleared", () => {
    const fpNone = agentChangeFingerprint(
      buildAgentChangePayload({ ...baseParams, instructions: "Be brief.", language: null }),
    );
    const fpSpanish = agentChangeFingerprint(
      buildAgentChangePayload({ ...baseParams, instructions: "Be brief.", language: "es" }),
    );
    const fpPortuguese = agentChangeFingerprint(
      buildAgentChangePayload({ ...baseParams, instructions: "Be brief.", language: "pt-BR" }),
    );
    const fpCleared = agentChangeFingerprint(
      buildAgentChangePayload({ ...baseParams, instructions: "Be brief.", language: null }),
    );

    assert.notEqual(fpNone, fpSpanish);
    assert.notEqual(fpSpanish, fpPortuguese);
    assert.notEqual(fpPortuguese, fpCleared);
    assert.equal(fpCleared, fpNone);
  });
});

describe("definition inheritance vs per-agent language override preservation", () => {
  it("inherits definition language on create unless explicitly overridden (including null)", () => {
    // Inherit definition default on create
    const inheritedIncoming = resolveUpsertLanguage({
      inputLanguage: undefined,
      definitionLanguage: "es-es",
      created: true,
    });
    assert.equal(inheritedIncoming, "es-ES");
    assert.equal(resolveStoredLanguage(inheritedIncoming, undefined), "es-ES");

    // Explicit per-agent language on create overrides definition
    const ownIncoming = resolveUpsertLanguage({
      inputLanguage: "fr",
      definitionLanguage: "es-ES",
      created: true,
    });
    assert.equal(ownIncoming, "fr");
    assert.equal(resolveStoredLanguage(ownIncoming, undefined), "fr");

    // Explicit null on create opts out of definition language
    const optedOutIncoming = resolveUpsertLanguage({
      inputLanguage: null,
      definitionLanguage: "es-ES",
      created: true,
    });
    assert.equal(optedOutIncoming, null);
    assert.equal(resolveStoredLanguage(optedOutIncoming, undefined), null);

    // Neither input nor definition language on create -> null
    const plainIncoming = resolveUpsertLanguage({
      inputLanguage: undefined,
      definitionLanguage: undefined,
      created: true,
    });
    assert.equal(plainIncoming, null);
    assert.equal(resolveStoredLanguage(plainIncoming, undefined), null);
  });

  it("preserves existing per-agent language (including explicit null) on upsert when omitted", () => {
    // Existing agent has own override "fr"; upsert with definition ("de") omits language -> keeps "fr"
    const omittedForOverride = resolveUpsertLanguage({
      inputLanguage: undefined,
      definitionLanguage: "de",
      created: false,
    });
    assert.equal(omittedForOverride, undefined);
    assert.equal(resolveStoredLanguage(omittedForOverride, "fr"), "fr");

    // Existing agent explicitly cleared language (null); upsert with definition ("de") omits language -> keeps null
    const omittedForCleared = resolveUpsertLanguage({
      inputLanguage: undefined,
      definitionLanguage: "de",
      created: false,
    });
    assert.equal(omittedForCleared, undefined);
    assert.equal(resolveStoredLanguage(omittedForCleared, null), null);

    // Existing agent without definition omits language -> keeps existing
    assert.equal(
      resolveStoredLanguage(
        resolveUpsertLanguage({ inputLanguage: undefined, created: false }),
        "es-ES",
      ),
      "es-ES",
    );
  });

  it("updates or clears existing agent language when explicitly provided on upsert", () => {
    const updatedIncoming = resolveUpsertLanguage({
      inputLanguage: "pt-br",
      definitionLanguage: "de",
      created: false,
    });
    assert.equal(updatedIncoming, "pt-BR");
    assert.equal(resolveStoredLanguage(updatedIncoming, "fr"), "pt-BR");

    const clearedIncoming = resolveUpsertLanguage({
      inputLanguage: null,
      definitionLanguage: "de",
      created: false,
    });
    assert.equal(clearedIncoming, null);
    assert.equal(resolveStoredLanguage(clearedIncoming, "pt-BR"), null);
  });
});

describe("stateless run language injection and SDK wire payload", () => {
  it("appends language instructions cleanly to stateless run instructions", () => {
    const withBase = composeInstructionsWithLanguage("Help.", languageInput("ja"));
    assert.equal(withBase, `Help.\n\n${languageInstructions("ja")}`);

    const withoutBase = composeInstructionsWithLanguage(undefined, languageInput("de"));
    assert.equal(withoutBase, languageInstructions("de"));

    const noLang = composeInstructionsWithLanguage("Help.", languageInput(null));
    assert.equal(noLang, "Help.");
    assert.ok(!noLang?.includes("Language:"));

    const neither = composeInstructionsWithLanguage(undefined, null);
    assert.equal(neither, null);
  });

  it("SDK sends language on definitions.upsert, agents.upsert (and null to clear), and runs.create", async () => {
    const requests: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
    const client = new CamelRun({
      apiKey: "test-key",
      baseUrl: "https://api.example.test",
      fetch: async (input, init) => {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        requests.push({ method: init?.method ?? "GET", url: input, body });
        if (input.includes("/v2/definitions/")) {
          return new Response(JSON.stringify({ slug: "support", config: body }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (input.includes("/v2/agents/")) {
          return new Response(
            JSON.stringify({
              id: "agt_123",
              key: "lang-bot",
              model: "gpt-5",
              language: body.language ?? null,
              created: true,
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            id: "run_123",
            agentId: null,
            status: "completed",
            text: "ok",
            output: null,
            batchedInto: null,
            inputs: [],
            toolCalls: [],
            filesChanged: [],
            usage: { inputTokens: 1, outputTokens: 1, costUsd: 0, vmMs: 0 },
            error: null,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    await client.definitions.upsert("support", { instructions: "Be brief.", language: "es-ES" });
    const agent = await client.agents.upsert("lang-bot", { instructions: "Be brief.", language: "es" });
    assert.equal(agent.language, "es");
    const cleared = await client.agents.upsert("lang-bot", { language: null });
    assert.equal(cleared.language, null);
    await client.runs.create({ input: "once", instructions: "Be brief.", language: "de" });

    assert.equal(requests.length, 4);
    assert.equal(requests[0]!.body.language, "es-ES");
    assert.equal(requests[1]!.body.language, "es");
    assert.equal(requests[2]!.body.language, null);
    assert.equal(requests[3]!.body.language, "de");
  });
});
