/**
 * Model providers by their proper names. `PROVIDERS` lists every provider that takes an account's own key, in the
 * order the Add provider key picker offers them; `providerName` names any provider id, including ones not listed.
 */
export const PROVIDERS: readonly { id: string; name: string }[] = [
  { id: "anthropic", name: "Anthropic" },
  { id: "openai", name: "OpenAI" },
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
  { id: "openai-responses", name: "OpenAI Responses" },
  { id: "openai-codex", name: "OpenAI Codex" },
  { id: "custom", name: "Custom endpoint" },
];

const NAMES = new Map<string, string>([
  ...PROVIDERS.map(provider => [provider.id, provider.name] as [string, string]),
  // Model ids name Gemini's models under either provider id.
  ["google", "Google Gemini"],
]);

/** "anthropic" -> "Anthropic", "xai" -> "xAI"; an unknown id is capitalized as it is. */
export const providerName = (id: string) => NAMES.get(id.toLowerCase()) ?? id.charAt(0).toUpperCase() + id.slice(1);
