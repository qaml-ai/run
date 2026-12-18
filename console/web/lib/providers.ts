/**
 * Model providers by their proper names. `PROVIDERS` lists every provider that takes an account's own key, in the
 * order the Add provider key picker offers them; `providerName` names any provider id, including ones not listed.
 *
 * OpenAI takes two kinds of key, so the picker says which is which: `openai` is an OpenAI API key (OpenAI bills each
 * call), and `openai-codex` is a ChatGPT access token, whose Codex models run on the person's ChatGPT plan
 * (v2/worker/src/pi/models.ts sends it to chatgpt.com's Codex backend). `openai-responses` isn't offered: the worker
 * uses a key saved under it as the account's OpenAI key, so it would be the first kind under a second name.
 */
export const PROVIDERS: readonly {
  id: string;
  name: string;
  /** What sets it apart, beside its name in the picker. */
  hint?: string;
  /** What the key field asks for, when it isn't an API key. */
  secret?: string;
}[] = [
  { id: "anthropic", name: "Anthropic" },
  { id: "openai", name: "OpenAI", hint: "API key" },
  { id: "openai-codex", name: "ChatGPT plan", hint: "access token", secret: "ChatGPT access token" },
  { id: "gemini", name: "Google Gemini" },
  { id: "openrouter", name: "OpenRouter" },
  { id: "xai", name: "xAI" },
  { id: "azure", name: "Azure" },
  { id: "mistral", name: "Mistral" },
  { id: "deepseek", name: "DeepSeek" },
  { id: "groq", name: "Groq" },
  { id: "together", name: "Together AI" },
  { id: "fireworks", name: "Fireworks" },
  { id: "cerebras", name: "Cerebras" },
  { id: "moonshotai", name: "Moonshot AI" },
  { id: "minimax", name: "MiniMax" },
  { id: "zai", name: "Z.ai" },
  { id: "baseten", name: "Baseten" },
  { id: "nvidia", name: "NVIDIA" },
  { id: "huggingface", name: "Hugging Face" },
  { id: "context", name: "Context.dev", hint: "Web tools" },
  { id: "firecrawl", name: "Firecrawl", hint: "Web tools" },
  { id: "custom", name: "Custom endpoint" },
];

const NAMES = new Map<string, string>([
  ...PROVIDERS.map(provider => [provider.id, provider.name] as [string, string]),
  // Model ids name Gemini's models under either provider id.
  ["google", "Google Gemini"],
  // An OpenAI key saved under the older name, before the picker stopped offering it. It works as the OpenAI key.
  ["openai-responses", "OpenAI Responses"],
]);

/** "anthropic" -> "Anthropic", "xai" -> "xAI"; an unknown id is capitalized as it is. */
export const providerName = (id: string) => NAMES.get(id.toLowerCase()) ?? id.charAt(0).toUpperCase() + id.slice(1);

/** The key field's label: "Anthropic API key", or what the provider takes instead ("ChatGPT access token"). */
export const secretLabel = (id: string) =>
  PROVIDERS.find(provider => provider.id === id)?.secret ?? `${providerName(id)} API key`;

/**
 * The providers whose key a model of `provider` runs on: its own, plus the older names the worker still reads for it
 * (a `google` key for Gemini, an `openai-responses` key for OpenAI).
 */
export function keyProviders(provider: string): string[] {
  switch (canonicalKeyProvider(provider)) {
    case "gemini": return ["gemini", "google"];
    case "openai": return ["openai", "openai-responses"];
    default: return [provider.toLowerCase()];
  }
}

/** The provider id the Add key dialog accepts for a model's provider. */
export function canonicalKeyProvider(provider: string): string {
  const id = provider.trim().toLowerCase();
  return id === "google" ? "gemini" : id === "openai-responses" ? "openai" : id;
}

export const configurable = (provider: string) => PROVIDERS.some(entry => entry.id === provider);

export function modelKeyLink(model?: string) {
  const provider = canonicalKeyProvider(model?.split("/")[0] ?? "");
  return configurable(provider)
    ? { href: `models?addKey=${encodeURIComponent(provider)}`, name: providerName(provider) }
    : { href: "models" };
}
