#!/usr/bin/env node
/**
 * Writes pi-ai's provider model catalogs as compact rows (worker/src/pi-ai-catalog.generated.ts) and OpenAI's model
 * ids (worker/src/pi-ai-openai-ids.generated.ts), so the Worker does not bundle pi-ai's provider JSON (~306 KiB for
 * these 19 providers) for what model-catalog-data.ts needs: price, context window, output limit, reasoning, image
 * input and the thinking-level map. Run from v2/ after bumping @earendil-works/pi-ai:
 *
 *   node scripts/gen-pi-ai-catalog.mjs          # rewrite both files
 *   node scripts/gen-pi-ai-catalog.mjs --check  # exit 1 when they differ from the installed pi-ai
 *
 * tests/pi-ai-catalog-generated.test.ts runs the check, so a pi-ai bump that changes the catalog fails CI until the
 * files are regenerated.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const V2 = join(dirname(fileURLToPath(import.meta.url)), "..");
export const CATALOG_FILE = join(V2, "worker/src/pi-ai-catalog.generated.ts");
export const OPENAI_IDS_FILE = join(V2, "worker/src/pi-ai-openai-ids.generated.ts");

/**
 * camelRun provider id, pi-ai provider module, its export. Order matters: model-catalog-data.ts keeps the first row
 * per id, as it did when it read these catalogs directly.
 */
export const PI_AI_PROVIDERS = [
  ["openai", "openai", "OPENAI_MODELS"],
  ["anthropic", "anthropic", "ANTHROPIC_MODELS"],
  ["gemini", "google", "GOOGLE_MODELS"],
  ["xai", "xai", "XAI_MODELS"],
  ["azure", "azure", "AZURE_MODELS"],
  ["openai-codex", "openai-codex", "OPENAI_CODEX_MODELS"],
  ["deepseek", "deepseek", "DEEPSEEK_MODELS"],
  ["groq", "groq", "GROQ_MODELS"],
  ["mistral", "mistral", "MISTRAL_MODELS"],
  ["together", "together", "TOGETHER_MODELS"],
  ["fireworks", "fireworks", "FIREWORKS_MODELS"],
  ["cerebras", "cerebras", "CEREBRAS_MODELS"],
  ["moonshotai", "moonshotai", "MOONSHOTAI_MODELS"],
  ["minimax", "minimax", "MINIMAX_MODELS"],
  ["zai", "zai", "ZAI_MODELS"],
  ["baseten", "baseten", "BASETEN_MODELS"],
  ["nvidia", "nvidia", "NVIDIA_MODELS"],
  ["huggingface", "huggingface", "HUGGINGFACE_MODELS"],
  // A tenant's own Bedrock key (BYOK): its models' windows and inputs come from pi-ai's catalog, never guessed.
  ["amazon-bedrock", "amazon-bedrock", "AMAZON_BEDROCK_MODELS"],
];

/** Each provider's pi-ai models, in PI_AI_PROVIDERS order. */
export async function loadPiAiCatalogs() {
  const out = [];
  for (const [provider, module, name] of PI_AI_PROVIDERS) {
    const mod = await import(`@earendil-works/pi-ai/providers/${module}.models`);
    if (!mod[name]) throw new Error(`@earendil-works/pi-ai/providers/${module}.models has no ${name}`);
    out.push([provider, mod[name]]);
  }
  return out;
}

const num = (v, what) => {
  if (v === undefined || v === null) return 0;
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${what} is not a number: ${JSON.stringify(v)}`);
  return v;
};
const required = (v, what) => {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${what} is not a number: ${JSON.stringify(v)}`);
  return v;
};

/** One pi-ai model as a CompactModelRow (model-catalog-data.ts), trailing optional fields left off when zero. */
export function compactRow(provider, m) {
  const at = `${provider}/${m.id}`;
  const tiers = (m.cost.tiers ?? []).map((t, i) => [
    required(t.inputTokensAbove, `${at} tier ${i} inputTokensAbove`),
    required(t.input, `${at} tier ${i} input`),
    required(t.output, `${at} tier ${i} output`),
    num(t.cacheRead, `${at} tier ${i} cacheRead`),
    num(t.cacheWrite, `${at} tier ${i} cacheWrite`),
  ]);
  const row = [
    provider,
    m.id,
    m.reasoning ? 1 : 0,
    required(m.contextWindow, `${at} contextWindow`),
    required(m.maxTokens, `${at} maxTokens`),
    m.input.includes("image") ? 1 : 0,
    required(m.cost.input, `${at} cost.input`),
    required(m.cost.output, `${at} cost.output`),
    num(m.cost.cacheRead, `${at} cost.cacheRead`),
    num(m.cost.cacheWrite, `${at} cost.cacheWrite`),
  ];
  if (tiers.length) row.push(tiers);
  else while (row.length > 8 && row[row.length - 1] === 0) row.pop();
  return row;
}

export async function renderFiles() {
  const version = JSON.parse(readFileSync(join(V2, "node_modules/@earendil-works/pi-ai/package.json"), "utf8")).version;
  const catalogs = await loadPiAiCatalogs();
  const rows = [];
  const maps = [];
  const mapIndex = new Map();
  const seenMapIds = new Set();
  for (const [provider, models] of catalogs) {
    for (const [key, m] of Object.entries(models)) {
      if (key !== m.id) throw new Error(`pi-ai ${provider} catalog key ${key} is not its model id ${m.id}`);
      rows.push(compactRow(provider, m));
      const id = `${provider}/${m.id}`.toLowerCase();
      if (m.thinkingLevelMap && !seenMapIds.has(id)) {
        seenMapIds.add(id);
        const json = JSON.stringify(m.thinkingLevelMap);
        if (!mapIndex.has(json)) {
          mapIndex.set(json, maps.length);
          maps.push([m.thinkingLevelMap, []]);
        }
        maps[mapIndex.get(json)][1].push(rows.length - 1);
      }
    }
  }
  const header = `// Generated by scripts/gen-pi-ai-catalog.mjs from @earendil-works/pi-ai ${version}. Do not edit by hand:\n// run \`node scripts/gen-pi-ai-catalog.mjs\` from v2/ after bumping pi-ai (tests/pi-ai-catalog-generated.test.ts checks it).\n`;
  const catalog =
    header +
    `import type { CompactModelRow } from "./model-catalog-data.ts";\n\n` +
    `/** pi-ai's models for the providers camelRun prices and sizes, as compact rows (model-catalog-data.ts). */\n` +
    `export const PI_AI_CATALOG_ROWS: readonly CompactModelRow[] = [\n` +
    rows.map((r) => `  ${JSON.stringify(r)},\n`).join("") +
    `];\n\n` +
    `/** pi-ai's per-model thinking-level maps: each distinct map once, with the PI_AI_CATALOG_ROWS indexes that use it. */\n` +
    `export const PI_AI_THINKING_LEVEL_MAPS: ReadonlyArray<readonly [map: Readonly<Record<string, string | null>>, rows: readonly number[]]> = [\n` +
    maps.map(([map, rowIdx]) => `  [${JSON.stringify(map)}, ${JSON.stringify(rowIdx)}],\n`).join("") +
    `];\n`;
  const openaiIds = Object.keys(catalogs.find(([p]) => p === "openai")[1]).sort();
  const ids =
    header +
    `\n/** The ids in pi-ai's OpenAI catalog: a bare model id among them is OpenAI's (model-ids.ts inferBareProvider). */\n` +
    `export const PI_AI_OPENAI_MODEL_IDS: ReadonlySet<string> = new Set([\n` +
    openaiIds.map((id) => `  ${JSON.stringify(id)},\n`).join("") +
    `]);\n`;
  return { [CATALOG_FILE]: catalog, [OPENAI_IDS_FILE]: ids };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const files = await renderFiles();
  const check = process.argv.includes("--check");
  let stale = 0;
  for (const [path, text] of Object.entries(files)) {
    let current = "";
    try {
      current = readFileSync(path, "utf8");
    } catch {}
    if (current === text) continue;
    if (check) {
      stale++;
      console.error(`${path} differs from the installed pi-ai; run node scripts/gen-pi-ai-catalog.mjs`);
    } else {
      writeFileSync(path, text);
      console.log(`wrote ${path} (${(Buffer.byteLength(text) / 1024).toFixed(1)} KiB)`);
    }
  }
  if (stale) process.exit(1);
}
