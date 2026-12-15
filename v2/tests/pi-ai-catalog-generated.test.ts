// pi-ai's provider catalogs are bundled as compact rows (worker/src/pi-ai-catalog.generated.ts, written by
// scripts/gen-pi-ai-catalog.mjs), not as pi-ai's provider JSON. This fails when the installed pi-ai differs from the
// generated files: after a pi-ai bump, run `node scripts/gen-pi-ai-catalog.mjs` from v2/ and commit the result.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { loadPiAiCatalogs, renderFiles } from "../scripts/gen-pi-ai-catalog.mjs";
import { catalogThinkingLevelMap, lookupCatalogModel, type ModelCostSpec } from "../worker/src/model-catalog-data.ts";
import { parsePiModelRef } from "../worker/src/model-ids.ts";

test("the generated pi-ai catalog files match the installed @earendil-works/pi-ai", async () => {
  for (const [path, text] of Object.entries(await renderFiles())) {
    assert.equal(readFileSync(path, "utf8"), text, `${path} is stale: run node scripts/gen-pi-ai-catalog.mjs from v2/`);
  }
});

test("every pi-ai model matches upstream except the documented OpenAI Astra context window", async () => {
  const seen = new Set<string>();
  let checked = 0;
  for (const [provider, models] of await loadPiAiCatalogs()) {
    for (const m of Object.values(models) as any[]) {
      const id = `${provider}/${m.id}`;
      if (seen.has(id.toLowerCase())) continue;
      seen.add(id.toLowerCase());
      const cost: ModelCostSpec = { input: m.cost.input, output: m.cost.output };
      if (m.cost.cacheRead > 0) cost.cacheRead = m.cost.cacheRead;
      if (m.cost.cacheWrite > 0) cost.cacheWrite = m.cost.cacheWrite;
      if (m.cost.tiers?.length) {
        cost.tiers = m.cost.tiers.map((t: any) => ({
          inputTokensAbove: t.inputTokensAbove,
          input: t.input,
          output: t.output,
          ...(t.cacheRead > 0 ? { cacheRead: t.cacheRead } : {}),
          ...(t.cacheWrite > 0 ? { cacheWrite: t.cacheWrite } : {}),
        }));
      }
      assert.deepEqual(lookupCatalogModel(id), {
        id,
        provider,
        modelId: m.id,
        reasoning: Boolean(m.reasoning),
        contextWindow: id === "openai/gpt-6.3-astra" ? 1_050_000 : m.contextWindow,
        maxTokens: m.maxTokens,
        input: m.input.includes("image") ? ["text", "image"] : ["text"],
        cost,
      }, id);
      assert.deepEqual(catalogThinkingLevelMap(id), m.thinkingLevelMap, `${id} thinkingLevelMap`);
      if (provider === "openai") assert.equal(parsePiModelRef(m.id).provider, "openai", `bare ${m.id}`);
      checked++;
    }
  }
  assert.ok(checked > 500, `checked ${checked} models`);
});
