// Provider-specific retirements (V2-L92). Keep this independent of Pi and the pricing catalog. It is also used
// by the console and the self-host installer. A model on another provider can have a different retirement date.
export interface ModelRetirement {
  id: string;
  name: string;
  retiredOn: string;
  replacement: string;
  retiredBy: string;
}

function provider(prefix: string, retiredBy: string) {
  return (retiredOn: string, replacement: string, name: string, ...ids: string[]): ModelRetirement[] =>
    ids.map(id => ({ id: prefix + "/" + id, name, retiredOn, replacement: prefix + "/" + replacement, retiredBy }));
}

const openai = provider("openai", "OpenAI");
const anthropic = provider("anthropic", "Anthropic");
const google = provider("gemini", "Google");
const azure = provider("azure", "Azure");
const azureArchive = provider("azure", "camelRun");
const router = provider("openrouter", "OpenRouter");
const xai = provider("xai", "xAI");
const deepseek = provider("deepseek", "DeepSeek");

// Include dated ids and previous aliases, even after a catalog update drops them. Every replacement must be
// catalogued and active. Only map stored model preferences. New explicit choices get a model_retired error.
export const PROVIDER_RETIRED_MODELS: readonly ModelRetirement[] = [
  // https://developers.openai.com/api/docs/deprecations
  ...openai("2026-12-11", "gpt-6.2-sol", "GPT-5", "gpt-5", "gpt-5-2025-08-07"),
  ...openai("2026-12-11", "gpt-6.1-terra", "GPT-5 mini", "gpt-5-mini", "gpt-5-mini-2025-08-07"),
  ...openai("2026-12-11", "gpt-6-luna", "GPT-5 nano", "gpt-5-nano", "gpt-5-nano-2025-08-07"),
  ...openai("2026-12-11", "gpt-6.2-sol", "GPT-5 pro", "gpt-5-pro", "gpt-5-pro-2025-10-06"),
  ...openai("2026-12-11", "gpt-6.2-sol", "o3", "o3", "o3-2025-04-16"),
  ...openai("2026-12-11", "gpt-6.2-sol", "o3-pro", "o3-pro", "o3-pro-2025-06-10"),
  ...openai("2026-10-23", "gpt-5.6-sol", "GPT-4", "gpt-4", "gpt-4-0613", "gpt-4-0613-completions", "gpt-4-completions", "gpt-4-1106-preview"),
  ...openai("2026-10-23", "gpt-5.6-sol", "GPT-4 Turbo", "gpt-4-turbo", "gpt-4-turbo-2024-04-09", "gpt-4-turbo-completions"),
  ...openai("2026-10-23", "gpt-5.6-luna", "GPT-4.1 nano", "gpt-4.1-nano", "gpt-4.1-nano-2025-04-14"),
  ...openai("2026-10-23", "gpt-5.6-sol", "GPT-4o (May 2024)", "gpt-4o-2024-05-13"),
  ...openai("2026-10-23", "gpt-5.6-terra", "GPT-3.5 Turbo", "gpt-3.5-turbo", "gpt-3.5-turbo-0125", "gpt-3.5-turbo-completions"),
  ...openai("2026-10-23", "gpt-5.6-sol", "o1", "o1", "o1-2024-12-17", "o1-pro", "o1-pro-2025-03-19"),
  ...openai("2026-10-23", "gpt-5.6-sol", "o3-mini", "o3-mini", "o3-mini-2025-01-31"),
  ...openai("2026-10-23", "gpt-5.6-terra", "o4-mini", "o4-mini", "o4-mini-2025-04-16", "ft-o4-mini-2025-04-16"),
  ...openai("2026-10-01", "gpt-5.6-cyber", "GPT-5.4 Cyber", "gpt-5.4-cyber"),
  ...openai("2026-09-28", "gpt-5.6-terra", "Legacy completions", "gpt-3.5-turbo-instruct", "gpt-3.5-turbo-1106", "babbage-002", "davinci-002"),
  ...openai("2026-08-10", "gpt-5.6-sol", "GPT-5 Chat", "gpt-5.2-chat-latest", "gpt-5.3-chat-latest"),
  ...openai("2026-07-23", "gpt-5.6-sol", "GPT-5 Chat", "gpt-5-chat-latest", "gpt-5.1-chat-latest"),
  ...openai("2026-07-23", "gpt-5.6-sol", "GPT-5 Codex", "gpt-5-codex", "gpt-5.1-codex", "gpt-5.1-codex-max", "gpt-5.2-codex"),
  ...openai("2026-07-23", "gpt-5.6-terra", "GPT-5.1 Codex mini", "gpt-5.1-codex-mini"),
  ...openai("2026-07-23", "gpt-5.6-terra", "Computer use preview", "computer-use-preview", "computer-use-preview-2025-03-11"),
  ...openai("2026-07-23", "gpt-5.6-terra", "Search preview", "gpt-4o-search-preview-2025-03-11", "gpt-4o-mini-search-preview-2025-03-11"),
  ...openai("2026-07-23", "gpt-5.6-sol", "Deep research", "o3-deep-research", "o3-deep-research-2025-06-26", "o4-mini-deep-research", "o4-mini-deep-research-2025-06-26"),
  ...openai("2026-03-26", "gpt-5.6-sol", "GPT-4 (March 2023)", "gpt-4-0314"),

  // https://platform.claude.com/docs/en/about-claude/model-deprecations
  ...anthropic("2026-11-30", "claude-sonnet-5-5", "Claude Sonnet 4.5", "claude-sonnet-4-5", "claude-sonnet-4.5", "claude-sonnet-4-5-20250929"),
  ...anthropic("2026-08-05", "claude-opus-4-8", "Claude Opus 4.1", "claude-opus-4-1", "claude-opus-4.1", "claude-opus-4-1-20250805"),
  ...anthropic("2026-06-15", "claude-opus-4-8", "Claude Opus 4", "claude-opus-4", "claude-opus-4-0", "claude-opus-4-20250514"),
  ...anthropic("2026-06-15", "claude-sonnet-5-5", "Claude Sonnet 4", "claude-sonnet-4", "claude-sonnet-4-0", "claude-sonnet-4-20250514"),
  ...anthropic("2026-04-20", "claude-haiku-4-5-20251001", "Claude Haiku 3", "claude-3-haiku-20240307"),
  ...anthropic("2026-02-19", "claude-haiku-5-5", "Claude Haiku 3.5", "claude-3-5-haiku-latest", "claude-3-5-haiku-20241022"),
  ...anthropic("2026-02-19", "claude-sonnet-5-5", "Claude Sonnet 3.7", "claude-3-7-sonnet-latest", "claude-3-7-sonnet-20250219"),
  ...anthropic("2026-01-05", "claude-opus-4-8", "Claude Opus 3", "claude-3-opus-latest", "claude-3-opus-20240229"),
  ...anthropic("2025-10-28", "claude-sonnet-5-5", "Claude Sonnet 3.5", "claude-3-5-sonnet-latest", "claude-3-5-sonnet-20240620", "claude-3-5-sonnet-20241022"),
  ...anthropic("2025-07-21", "claude-sonnet-5-5", "Claude Sonnet 3", "claude-3-sonnet-20240229"),
  ...anthropic("2025-07-21", "claude-opus-4-8", "Claude 2", "claude-2.0", "claude-2.1"),
  ...anthropic("2024-11-06", "claude-haiku-4-5-20251001", "Claude 1", "claude-1.0", "claude-1.1", "claude-1.2", "claude-1.3", "claude-instant-1.0", "claude-instant-1.1", "claude-instant-1.2"),

  // https://ai.google.dev/gemini-api/docs/deprecations
  ...google("2026-12-15", "gemini-4-carbon", "Gemini 4 Argon", "gemini-4-argon"),
  ...google("2026-12-01", "gemini-3.5-flash-lite", "Gemini 2.5 Flash", "gemini-2.5-flash"),
  ...google("2026-12-01", "gemini-3.8-flash", "Gemini 2.5 Pro", "gemini-2.5-pro"),
  ...google("2026-08-31", "gemini-robotics-er-2-preview", "Gemini Robotics ER 1.6", "gemini-robotics-er-1.6-preview"),
  ...google("2026-07-28", "gemini-3.8-flash", "Gemini computer use", "gemini-2.5-computer-use-preview-10-2025"),
  ...google("2026-06-01", "gemini-3.6-flash", "Gemini 2.0 Flash", "gemini-2.0-flash", "gemini-2.0-flash-001"),
  ...google("2026-06-01", "gemini-3.1-flash-lite", "Gemini 2.0 Flash-Lite", "gemini-2.0-flash-lite", "gemini-2.0-flash-lite-001"),
  ...google("2026-05-25", "gemini-3.1-flash-lite", "Gemini 3.1 Flash-Lite preview", "gemini-3.1-flash-lite-preview"),
  ...google("2026-04-30", "gemini-robotics-er-2-preview", "Gemini Robotics ER 1.5", "gemini-robotics-er-1.5-preview"),
  ...google("2026-03-31", "gemini-3.1-flash-lite", "Gemini 2.5 Flash-Lite preview", "gemini-2.5-flash-lite-preview-09-2025"),
  ...google("2026-03-09", "gemini-3.1-pro-preview", "Gemini 3 Pro preview", "gemini-3-pro-preview"),
  ...google("2026-02-17", "gemini-3.5-flash-lite", "Gemini 2.5 Flash preview", "gemini-2.5-flash-preview-09-2025"),
  ...google("2025-12-09", "gemini-3.1-flash-lite", "Gemini 2.0 Flash-Lite preview", "gemini-2.0-flash-lite-preview", "gemini-2.0-flash-lite-preview-02-05"),
  ...google("2025-12-02", "gemini-3.8-flash", "Gemini 2.5 Pro preview", "gemini-2.5-pro-preview-03-25", "gemini-2.5-pro-preview-05-06", "gemini-2.5-pro-preview-06-05"),
  ...google("2025-11-18", "gemini-3.6-flash", "Gemini 2.5 Flash preview", "gemini-2.5-flash-preview-05-20"),

  // https://learn.microsoft.com/azure/foundry/openai/concepts/model-retirement-schedule
  // Azure GPT-5 deployments are still supported. Keep Azure BYOK on BYOK-only replacements.
  ...azure("2026-11-19", "gpt-5.6-sol", "Azure o-series", "o1", "o1-pro", "o3", "o3-pro", "o3-deep-research",
    "o1-2024-12-17", "o1-pro-2025-03-19", "o3-2025-04-16", "o3-pro-2025-06-10", "o3-deep-research-2025-06-26"),
  ...azure("2026-11-19", "gpt-5.6-terra", "Azure o-series mini", "o3-mini", "o4-mini", "o3-mini-2025-01-31", "o4-mini-2025-04-16"),
  // https://learn.microsoft.com/azure/foundry/openai/concepts/retired-models
  ...azure("2026-06-29", "gpt-5.6-sol", "Azure GPT-5 Chat", "gpt-5-chat", "gpt-5.1-chat", "gpt-5.2-chat", "gpt-5.3-chat"),
  ...azure("2025-06-06", "gpt-5.6-sol", "Azure GPT-4", "gpt-4-0314", "gpt-4-0613", "gpt-4-32k-0314", "gpt-4-32k-0613"),
  // These are camelRun catalog names. Use the date camelRun marked them billing-only (097a596d7).
  // A tenant's Azure deployment name can still be any string, including one of these names.
  ...azureArchive("2026-12-01", "gpt-5.6-sol", "Legacy Azure GPT", "gpt-4", "gpt-4-turbo", "gpt-5-chat-latest"),
  // https://docs.grok.com/developers/migration/may-15-retirement and /developers/release-notes
  ...xai("2026-05-15", "grok-4.3", "Grok", "grok-4-1-fast-reasoning", "grok-4-1-fast-non-reasoning", "grok-4-fast-reasoning", "grok-4-fast-non-reasoning", "grok-4-0709", "grok-code-fast-1", "grok-3"),
  ...xai("2026-11-19", "grok-4.7", "Grok Build", "grok-build-0.1"),
  // https://api-docs.deepseek.com/updates/
  ...deepseek("2026-07-24", "deepseek-flash", "DeepSeek", "deepseek-chat", "deepseek-reasoner"),

  // Confirmed endpoint closures on https://openrouter.ai/<model>. Other listings follow the live provider feed.
  ...router("2026-12-11", "openai/gpt-6.1-sol-pro", "GPT-5 pro", "openai/gpt-5-pro"),
  ...router("2026-12-11", "openai/gpt-6.1-sol", "o3", "openai/o3"),
  ...router("2026-12-11", "openai/gpt-6.1-sol-pro", "o3-pro", "openai/o3-pro"),
  ...router("2026-12-05", "openai/gpt-6.1-terra", "GPT-3.5 Turbo", "openai/gpt-3.5-turbo-0613", "openai/gpt-3.5-turbo-16k"),
  ...router("2026-12-01", "google/gemini-3.5-flash-lite", "Gemini 2.5 Flash", "google/gemini-2.5-flash"),
  ...router("2026-12-01", "google/gemini-3.8-flash", "Gemini 2.5 Pro", "google/gemini-2.5-pro"),
  ...router("2026-11-20", "x-ai/grok-4.7", "Grok Build", "x-ai/grok-build-0.1"),
];

// Media and embeddings have no agent-model equivalent. Never offer a retired one as a custom chat model.
export const RETIRED_OPENAI_IMAGES = new Set([
  "dall-e-2", "dall-e-3", "gpt-image-1", "gpt-image-1-mini", "gpt-image-1.5", "gpt-image-1.5-2025-12-16", "chatgpt-image-latest",
]);
const RETIRED_OPENAI_AUDIO_VIDEO = new Set([
  "gpt-audio-mini-2025-10-06", "gpt-realtime-mini-2025-10-06",
  "gpt-4o-realtime-preview", "gpt-4o-realtime-preview-2025-06-03", "gpt-4o-realtime-preview-2024-12-17",
  "gpt-4o-mini-realtime-preview", "gpt-4o-audio-preview", "gpt-4o-mini-audio-preview",
  "sora-2", "sora-2-pro", "sora-2-2025-10-06", "sora-2-2025-12-08", "sora-2-pro-2025-10-06",
]);

const RETIRED_GOOGLE_MEDIA = new Set([
  "lyria-realtime-exp", "gemini-omni-1.1-flash", "gemini-embedding-2-preview",
  "gemini-omni-flash-preview", "veo-3.1-fast-generate-preview", "veo-3.1-generate-preview",
  "veo-3.1-lite-generate-preview", "imagen-4.0-fast-generate-001", "imagen-4.0-generate-001",
  "imagen-4.0-ultra-generate-001", "veo-2.0-generate-001", "veo-3.0-fast-generate-001",
  "veo-3.0-generate-001", "gemini-3-pro-image-preview", "gemini-3.1-flash-image-preview",
  "imagen-4.0-generate-preview-06-06", "imagen-4.0-ultra-generate-preview-06-06", "gemini-2.5-flash-image-preview",
  "text-embedding-004", "gemini-2.0-flash-live-001", "gemini-live-2.5-flash-preview",
  "gemini-2.0-flash-preview-image-generation", "veo-3.0-fast-generate-preview", "veo-3.0-generate-preview",
  "imagen-3.0-generate-002", "embedding-001",
]);

export function isRetiredMediaModel(raw: string): boolean {
  const id = raw.trim().toLowerCase();
  if (!id.includes("/") || /^(openai|openai-responses|openai-codex)\//.test(id)) {
    const slug = id.slice(id.indexOf("/") + 1);
    if (RETIRED_OPENAI_IMAGES.has(slug) || RETIRED_OPENAI_AUDIO_VIDEO.has(slug)) return true;
  }
  return RETIRED_GOOGLE_MEDIA.has(id.replace(/^(?:google|gemini)\/(?:models\/)?/, ""));
}

const byId = new Map<string, ModelRetirement>();
const bare = new Map<string, ModelRetirement>();
for (const row of PROVIDER_RETIRED_MODELS) {
  const { id, replacement } = row;
  const slug = id.slice(id.indexOf("/") + 1);
  byId.set(id, row);
  if (!id.startsWith("azure/") && !id.startsWith("openrouter/")) bare.set(slug, row);
  if (id.startsWith("openai/")) {
    byId.set("openai-responses/" + slug, row);
    // ChatGPT sign-in also accepts OpenAI catalog ids. Preserve its key and transport on replacement.
    const codex = "openai-codex/" + slug;
    byId.set(codex, { ...row, id: codex, replacement: replacement.replace(/^openai\//, "openai-codex/") });
  } else if (id.startsWith("gemini/")) {
    for (const prefix of ["google/", "google/models/", "gemini/models/"]) byId.set(prefix + slug, row);
  } else if (id.startsWith("openrouter/")) {
    for (const suffix of [":nitro", ":floor", ":online", ":exacto"]) {
      byId.set(id + suffix, { ...row, id: id + suffix, replacement: replacement + suffix });
    }
  }
}

export function modelRetirement(raw: string | null | undefined): ModelRetirement | undefined {
  return raw ? byId.get(raw.trim().toLowerCase()) : undefined;
}

export function retiredModelForInput(raw: string): ModelRetirement | undefined {
  return (raw.includes("/") ? byId : bare).get(raw.trim().toLowerCase());
}

/** Equivalent spellings for SQL filters that must compare effective models before pagination. */
export function retirementReplacements(): Record<string, string> {
  return Object.fromEntries([...byId, ...bare].map(([id, row]) => [id, row.replacement]));
}
