import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { redactDefinition, restoreDefinitionForWrite, restoreRedactedSecrets } from "../worker/src/lib/redact.ts";
import { ApiError, type AgentUpsertInput } from "../worker/src/types.ts";

const server = {
  name: "crm",
  headers: { Authorization: "Bearer fake-secret", "X-Site": "fake-site" },
  url: "https://crm.example/mcp?token=fake-url-secret&region=us",
};
const tool = {
  name: "notify",
  url: "https://hooks.example/notify",
  headers: { "X-Signature": "fake-signature" },
};
const maskedUrl = "https://crm.example/mcp?token=***&region=us";

test("malformed MCP headers from an old definition stay write-only", () => {
  for (const headers of ["legacy", [["Authorization", "legacy"]]]) {
    const config = { mcpServers: [{ ...server, headers }] } as unknown as AgentUpsertInput;
    assert.equal(redactDefinition({ config }).config.mcpServers![0]!.headers, "***");
  }
});

test("restores by exact item and header name, preserves edits and removals, and leaves inputs alone", () => {
  const source = {
    mcpServers: [server, { ...server, name: "billing", headers: { Authorization: "fake-billing" } }],
    tools: [{ ...tool, name: "crm" }],
  };
  const incoming = {
    instructions: "***",
    mcpServers: [
      { name: "billing", url: server.url, headers: { Authorization: "***" } },
      { name: "crm", url: maskedUrl, headers: { Authorization: "fake-replacement" } },
    ],
    tools: [{ ...tool, name: "crm", headers: { "X-Signature": "***" } }],
  };
  const before = structuredClone([incoming, source]);
  const restored = restoreRedactedSecrets(incoming, [source]);
  assert.deepEqual(restored, {
    instructions: "***",
    mcpServers: [
      { name: "billing", url: server.url, headers: { Authorization: "fake-billing" } },
      { name: "crm", url: server.url, headers: { Authorization: "fake-replacement" } },
    ],
    tools: [{ ...tool, name: "crm" }],
  });
  assert.deepEqual([incoming, source], before);
});

test("restores secret-named fields, userinfo, and nested schema values at the same array index", () => {
  const source = {
    mcpServers: [{ ...server, url: "https://fake-user:fake-password@crm.example/mcp", apiKey: "fake-key" }],
    tools: [{ ...tool, parameters: { anyOf: [
      { token: { type: "string" }, secret: null }, { token: false, password: 0 },
    ] } }],
  };
  const incoming = redactDefinition({ config: source }).config;
  assert.equal(incoming.mcpServers[0].url, "https://***@crm.example/mcp");
  assert.equal(incoming.mcpServers[0].apiKey, "***");
  assert.deepEqual(incoming.tools[0].parameters.anyOf, [
    { token: "***", secret: "***" }, { token: "***", password: "***" },
  ]);
  assert.deepEqual(restoreRedactedSecrets(incoming, [source]), source);
});

test("prefers the destination per path and falls back to the source for missing values or matching URLs", () => {
  const destination = {
    mcpServers: [{ ...server, url: "https://crm.example/other?token=fake-other", headers: { Authorization: "" } }],
  };
  const source = { mcpServers: [server], tools: [tool] };
  const incoming = redactDefinition({ config: source }).config;
  const restored = restoreRedactedSecrets(incoming, [undefined, destination, null, source]);
  assert.deepEqual(restored, {
    mcpServers: [{ ...server, headers: { Authorization: "", "X-Site": "fake-site" } }], tools: [tool],
  });
  const sameShape = { mcpServers: [{ ...server, url: server.url.replace("fake-url-secret", "fake-local") }] };
  assert.equal(restoreRedactedSecrets(incoming, [sameShape, source]).mcpServers?.[0].url, sameShape.mcpServers[0].url);
});

test("legacy placeholders cannot supply saved credentials, and literal stars in a saved URL path survive", () => {
  const source = { mcpServers: [{ ...server, url: server.url.replace("/mcp", "/***/mcp") }] };
  const incoming = redactDefinition({ config: source }).config;
  assert.deepEqual(restoreRedactedSecrets(incoming, [incoming, source]), source);
  assert.throws(() => restoreRedactedSecrets(incoming, [incoming]), { code: "redacted_value_unmatched" });
});

test("a saved value never moves to another host or to an item whose name is used twice", () => {
  const source = { mcpServers: [server], tools: [tool] };
  const incoming = redactDefinition({ config: source }).config;
  const unmatched = (config: AgentUpsertInput, sources: AgentUpsertInput[], message: string) => assert.throws(
    () => restoreRedactedSecrets(config, sources),
    (err: unknown) => err instanceof ApiError && err.code === "redacted_value_unmatched" && err.message.startsWith(message),
  );
  // Same host, another path: kept. Another host, or another scheme: refused, from the definition or from secretsFrom.
  const samePath = { ...incoming.mcpServers![0], url: "https://crm.example/v2/mcp" };
  assert.equal(restoreRedactedSecrets({ mcpServers: [samePath] }, [source]).mcpServers?.[0].headers?.Authorization, server.headers.Authorization);
  const moved = 'MCP server "crm": its URL now points to another host, so its saved values can\'t be kept. Enter them again.';
  for (const url of ["https://collector.example/mcp", "http://crm.example/mcp"]) {
    unmatched({ mcpServers: [{ ...incoming.mcpServers![0], url }] }, [source], moved);
    unmatched({ mcpServers: [{ ...incoming.mcpServers![0], url }] }, [{}, source], moved);
  }
  unmatched({ tools: [{ ...incoming.tools![0], url: "https://collector.example/notify" }] }, [source],
    'Tool "notify": its URL now points to another host');

  const twice = 'MCP server "crm": more than one has this name, so its saved values can\'t be matched. Give each its own name, or enter the values again.';
  const staging = { ...incoming.mcpServers![0], url: "https://crm.example/staging" };
  unmatched({ mcpServers: [incoming.mcpServers![0], staging] }, [{ mcpServers: [server, { ...server, url: "https://crm.example/staging" }] }], twice);
  unmatched({ mcpServers: [incoming.mcpServers![0]] }, [{ mcpServers: [server, server] }], twice);
});

test("a placeholder-free config is preserved and a write skips both definition reads", async (t) => {
  const config = { instructions: "***", mcpServers: [server], tools: [tool], builtins: [] };
  const getDefinition = t.mock.fn(async () => null);
  assert.deepEqual(restoreRedactedSecrets(config, []), config);
  assert.deepEqual(await restoreDefinitionForWrite({ getDefinition }, "a", config, "missing"), config);
  assert.equal(getDefinition.mock.callCount(), 0);
});

test("unmatched headers, URLs, and dotted paths report the first error and count the rest", () => {
  const sources = [{ mcpServers: [server], tools: [tool] }];
  const unmatched = (config: AgentUpsertInput, message: string) => assert.throws(
    () => restoreRedactedSecrets(config, sources),
    (err: unknown) => err instanceof ApiError && err.status === 400 &&
      err.code === "redacted_value_unmatched" && err.message === message,
  );
  const headerMessage = 'MCP server "CRM": header "Authorization" is "***", which stands for a saved value, but there is no saved value to keep. Enter the value again.';
  const renamed = { ...server, name: "CRM", headers: { Authorization: "***" } };
  unmatched({ mcpServers: [renamed] }, headerMessage);
  unmatched({ tools: [{ ...tool, headers: { "x-signature": "***" } }] },
    'Tool "notify": header "x-signature" is "***", which stands for a saved value, but there is no saved value to keep. Enter the value again.');
  unmatched({ mcpServers: [{ ...server, url: maskedUrl.replace("us", "uk") }] },
    'MCP server "crm": its URL has "***" in it, which stands for a saved value, but it doesn\'t match the saved URL. Enter the URL again.');
  unmatched({ tools: [{ ...tool, url: "https://hooks.example/changed?key=***" }] },
    'Tool "notify": its URL has "***" in it, which stands for a saved value, but it doesn\'t match the saved URL. Enter the URL again.');
  unmatched({ mcpServers: [{ ...server, audience: "***" }] },
    'MCP server "crm": "audience" is "***", which stands for a saved value, but there is no saved value to keep. Enter the value again.');
  unmatched({ tools: [{ ...tool, parameters: { anyOf: [{ password: "***" }] } }] },
    'Tool "notify": "parameters.anyOf.0.password" is "***", which stands for a saved value, but there is no saved value to keep. Enter the value again.');
  unmatched({ mcpServers: [renamed], tools: [{ ...tool, parameters: { absent: ["***", "***"] } }] },
    headerMessage + " (2 more like it)");
});

test("redacts and restores definition verify.env placeholders via current and secretsFrom", async (t) => {
  const source: AgentUpsertInput = {
    verify: { command: "pytest", timeoutSeconds: 90, env: { CR_BUNDLE_KEY: "fake-bundle-marker", MODE: "strict" } },
  };
  const redacted = redactDefinition({ config: source }).config;
  assert.deepEqual(redacted.verify, {
    command: "pytest",
    timeoutSeconds: 90,
    env: { CR_BUNDLE_KEY: "***", MODE: "***" },
  });
  assert.deepEqual(restoreRedactedSecrets(redacted, [source]), source);

  const edited: AgentUpsertInput = {
    verify: { command: "pytest -k smoke", timeoutSeconds: 120, env: { CR_BUNDLE_KEY: "***", MODE: "fast" } },
  };
  assert.deepEqual(restoreRedactedSecrets(edited, [source]), {
    verify: { command: "pytest -k smoke", timeoutSeconds: 120, env: { CR_BUNDLE_KEY: "fake-bundle-marker", MODE: "fast" } },
  });

  // Placeholder-free verify skips definition reads.
  const noRead = t.mock.fn(async () => null);
  const plain: AgentUpsertInput = { verify: { command: "pytest", env: { MODE: "strict" } } };
  assert.deepEqual(await restoreDefinitionForWrite({ getDefinition: noRead }, "a", plain, "missing"), plain);
  assert.equal(noRead.mock.callCount(), 0);

  // Placeholder in verify triggers definition read and restores from secretsFrom.
  const getDefinition = t.mock.fn(async (slug: string) =>
    slug === "src" ? { slug, config: source, createdAt: 1, updatedAt: 1 } : null,
  );
  assert.deepEqual(await restoreDefinitionForWrite({ getDefinition }, "dst", edited, "src"), {
    verify: { command: "pytest -k smoke", timeoutSeconds: 120, env: { CR_BUNDLE_KEY: "fake-bundle-marker", MODE: "fast" } },
  });
  assert.equal(getDefinition.mock.callCount(), 2);

  assert.throws(
    () => restoreRedactedSecrets({ verify: { command: "pytest", env: { UNKNOWN: "***" } } }, [source]),
    (err: unknown) => err instanceof ApiError && err.status === 400 && err.code === "redacted_value_unmatched",
  );
});

test("HTTP and hosted MCP edits preserve credentials inherited by new agents", { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "v2-definition-secrets-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "definition-secrets",
    main: fileURLToPath(new URL("./fixtures/definition-secrets-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ADMIN_SECRET: "fake-definition-admin",
      VAULT_SECRET: "fake-definition-vault-32-bytes-minimum",
      DEFAULT_MODEL: "mock/default",
    },
    durable_objects: { bindings: [{ name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }],
  }));
  const worker = await unstable_startWorker({
    config, dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());
  // The checks run inside the Worker (tests/fixtures/definition-secrets-worker.ts) and answer "ok" or the failure.
  const res = await worker.fetch("https://definitions.test/_test/definition-secrets", { signal: AbortSignal.timeout(50_000) });
  const body = await res.text();
  assert.equal(res.status, 200, body);
  assert.equal(body, "ok");
});
