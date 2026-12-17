import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { docs, openapi, reference } from "../scripts/v3-docs.ts";
import { v3Routes } from "../worker/src/v3-routes.ts";

test("v3 reference and OpenAPI match every REST method and hosted MCP tool", () => {
  const regenerate = "Run node --experimental-strip-types v2/scripts/v3-docs.ts at the repository root";
  assert.equal(readFileSync(new URL("README.md", docs), "utf8"), reference(), regenerate);
  const spec = readFileSync(new URL("openapi.json", docs), "utf8");
  assert.equal(spec, openapi, regenerate);
  const { paths } = JSON.parse(spec);
  for (const [name, [method, route]] of Object.entries(v3Routes)) {
    const path = route.replace(/:(\w+)/g, "{$1}");
    const operation = paths[path][method.toLowerCase()];
    assert.equal(operation.operationId, name);
    if (method === "GET" || name === "query_sql") {
      const { schema } = operation.responses["2XX"].content["application/json"];
      assert.ok(schema.allOf.some((part: { $ref?: string }) => part.$ref === "#/components/schemas/ReadMetadata"), name);
    }
  }
});
