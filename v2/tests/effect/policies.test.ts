import { describe, expect, it } from "@effect/vitest";
import { Effect, Redacted, Schema } from "effect";
import { toApiError } from "../../worker/src/effect/errors.ts";
import {
  normalizeApprovalRequired as normalizeApprovalRequiredEffect, normalizeBuiltinTools as normalizeBuiltinToolsEffect, resolveAgentPolicyEffect,
} from "../../worker/src/lib/agent-policy.ts";
import { approvalListMatchesEffect } from "../../worker/src/lib/approval.ts";
import { normalizeDelegateRoster as normalizeDelegateRosterEffect } from "../../worker/src/lib/delegate-roster.ts";
import { readResponseBytesBounded, readResponseBytesBoundedEffect, ResponseTooLargeError } from "../../worker/src/lib/egress.ts";
import { languageInputEffect } from "../../worker/src/lib/language.ts";
import { HostPatternSchema, normalizeNetworkPolicyEffect, sandboxNetworkKey } from "../../worker/src/lib/network-policy.ts";
import { redactDefinition, restoreRedactedSecretsEffect } from "../../worker/src/lib/redact.ts";
import { assertMockModelAllowedEffect, requireProductionBindingEffect, testOverrideUrl } from "../../worker/src/lib/runtime-env.ts";
import { normalizeSandboxEnvironmentEffect } from "../../worker/src/lib/sandbox-env.ts";
import { assertSandboxPolicyConfirmedEffect, sandboxPolicyKeys } from "../../worker/src/lib/sandbox-policy.ts";
import { assertCanMintScopes as assertCanMintScopesEffect, assertScopeEffect } from "../../worker/src/lib/scopes.ts";
import { normalizeInstanceTypeEffect, VmSizeSchema } from "../../worker/src/lib/vm-size.ts";
import { assertSafeWebhookUrl, assertSafeWebhookUrlEffect, isValidSlackResponseUrl } from "../../worker/src/lib/webhook-url.ts";
import { normalizeWebToolsEffect } from "../../worker/src/lib/web-tool-policy.ts";
import { normalizeWorkspaceAccessEffect, workspaceAccessKey } from "../../worker/src/lib/workspace-access.ts";
import { ApiError, type AuthContext } from "../../worker/src/types.ts";

describe("Effect policies", () => {
  it.effect("normalizes network and web-tool lists while preserving empty allowlists", () =>
    Effect.gen(function* () {
      expect(Schema.decodeUnknownSync(HostPatternSchema)(" API.Example.com. ")).toBe("api.example.com");
      const network = yield* normalizeNetworkPolicyEffect({
        blockedHosts: ["B.Example.com.", "a.example.com", "b.example.com"],
      });
      expect(network).toEqual({ allowedHosts: [], blockedHosts: ["a.example.com", "b.example.com"] });
      expect(sandboxNetworkKey(network)).toBe("blocked:a.example.com,b.example.com");
      expect(yield* normalizeWebToolsEffect({
        search: { allowedDomains: ["Example.com/Docs/", "example.com/Docs"], userLocation: { city: null, country: "US" } },
        fetch: { allowedDomains: [], maxContentTokens: 12 },
      })).toEqual({
        search: { allowedDomains: ["example.com/Docs"], userLocation: { country: "US" } },
        fetch: { allowedDomains: [], maxContentTokens: 12 },
      });
      const conflict = yield* Effect.flip(normalizeNetworkPolicyEffect({
        allowedHosts: ["a.example.com"], blockedHosts: ["b.example.com"],
      }));
      expect(toApiError(conflict)).toMatchObject({ status: 400, code: "invalid_request" });
    }));

  it.effect("validates every policy layer and distinguishes absent fields from explicit clears", () =>
    Effect.gen(function* () {
      expect(yield* normalizeApprovalRequiredEffect(["docs__*", "!docs__find", "docs__*", "docs__find"]))
        .toEqual(["docs__*", "!docs__find", "docs__find"]);
      expect(yield* normalizeBuiltinToolsEffect(["bash", "bash"])).toEqual(["bash"]);
      expect(yield* approvalListMatchesEffect(["docs__*", "!docs__find", "docs__find"], "docs__find")).toBe(true);
      expect(yield* resolveAgentPolicyEffect({}, {
        network: { allowedHosts: [] }, builtinTools: ["bash"], sandbox: { instanceType: "standard-1" },
      }, { network: null, builtinTools: [], sandbox: { instanceType: "standard-2" } })).toEqual({
        network: null, builtinTools: [], sandbox: null, instanceType: null,
      });
      const invalid = yield* Effect.flip(resolveAgentPolicyEffect({}, {
        network: { allowedHosts: ["not a host"] },
      }, { network: null }));
      expect(toApiError(invalid)).toMatchObject({ status: 400, code: "invalid_request" });
    }));

  it.effect("preserves workspace keys, environment ordering and VM size defaults", () =>
    Effect.gen(function* () {
      const access = yield* normalizeWorkspaceAccessEffect({
        readOnlyPaths: ["/workspace/docs", "docs/sub", "./ref"], sessionDir: true, memoryDir: null,
      });
      expect(workspaceAccessKey(access)).toBe("sd;rop:docs\nref");
      expect(yield* normalizeWorkspaceAccessEffect({ readOnly: true, readOnlyPaths: "ignored" })).toEqual({ readOnly: true });
      expect(yield* normalizeSandboxEnvironmentEffect({
        packages: { system: ["units", "git", "units", "git=1:2.47.2-0.2"] },
        setup: [{ command: "  echo ok  ", cwd: "/workspace" }], files: [{ path: "/workspace/x", data: "" }],
      })).toEqual({
        packages: { system: ["units", "git=1:2.47.2-0.2"] },
        setup: [{ command: "  echo ok  " }], files: [{ path: "x", data: "" }],
      });
      expect(Schema.decodeUnknownSync(VmSizeSchema)("standard-2")).toBe("standard-2");
      expect(yield* normalizeInstanceTypeEffect("standard-2", {})).toBeNull();
      const unsupported = yield* Effect.flip(normalizeInstanceTypeEffect("standard-1", {}));
      expect(toApiError(unsupported)).toMatchObject({ status: 501, code: "instance_type_unsupported" });
      const unconfirmed = yield* Effect.flip(assertSandboxPolicyConfirmedEffect(
        "the workspace", sandboxPolicyKeys(null, access), undefined,
      ));
      expect(toApiError(unconfirmed)).toMatchObject({ status: 503, code: "sandbox_policy_unconfirmed" });
    }));

  it.effect("canonicalizes language tags and deduplicates roster entries before limiting the roster", () =>
    Effect.gen(function* () {
      expect(yield* languageInputEffect("EN-us")).toBe("en-US");
      expect(yield* Effect.flip(languageInputEffect("en-x-private"))).toMatchObject({ code: "invalid_language" });
      expect(yield* normalizeDelegateRosterEffect({ definitions: Array<string>(22).fill("child") }))
        .toEqual({ definitions: ["child"], inline: null });
    }));

  it.effect("rejects unsafe webhook addresses and keeps the loopback test exception", () =>
    Effect.gen(function* () {
      const publicUrl = "https://hooks.example.com/events";
      expect((yield* assertSafeWebhookUrlEffect(` ${publicUrl} `)).href).toBe(publicUrl);
      for (const url of [
        "https://169.254.169.254/", "https://[::ffff:127.0.0.1]/", "https://[64:ff9b::7f00:1]/",
        "https://[2002:7f00:1::]/", "https://service.internal/", "https://user:password@hooks.example.com/events",
      ]) {
        const failure = yield* Effect.flip(assertSafeWebhookUrlEffect(url));
        expect(toApiError(failure)).toMatchObject({ status: 400, code: "invalid_webhook_url" });
        expect(() => assertSafeWebhookUrl(url)).toThrow(ApiError);
      }
      const loopback = "http://127.0.0.1:1234/";
      expect((yield* assertSafeWebhookUrlEffect(loopback)).href).toBe(loopback);
      expect(yield* Effect.flip(assertSafeWebhookUrlEffect(loopback, { STRIPE_MODE: "live" })))
        .toMatchObject({ _tag: "BadRequestError", message: "Webhook URLs must use https://" });
      expect(isValidSlackResponseUrl("https://team.slack.com/actions/test")).toBe(true);
      expect(isValidSlackResponseUrl("https://team.slack.com.example.com/actions/test")).toBe(false);
    }));

  it.effect("limits the agents scope alias to agent operations", () =>
    Effect.gen(function* () {
      const auth: AuthContext = { kind: "tenant", tenantId: "test", scopes: ["agents", "tokens:write"] };
      yield* assertScopeEffect(auth, ["agent:read", "billing:read"]);
      yield* assertCanMintScopesEffect(auth, ["agent:*"]);
      expect(yield* Effect.flip(assertScopeEffect(auth, "billing:read")))
        .toMatchObject({ _tag: "ForbiddenError", message: "Missing required scope: billing:read" });
      expect(yield* Effect.flip(assertCanMintScopesEffect(auth, ["*"])))
        .toMatchObject({ _tag: "ForbiddenError", message: "Scoped API keys cannot mint wildcard (*) tokens" });
    }));

  it.effect("restores masked values only at the saved origin and keeps credentials redacted", () =>
    Effect.gen(function* () {
      const saved = { mcpServers: [{
        name: "crm", url: "https://crm.example.com/mcp?token=fixture-token", headers: { Authorization: "fixture-header" },
      }] };
      const incoming = redactDefinition({ config: saved }).config;
      expect(incoming.mcpServers[0]).toMatchObject({
        url: "https://crm.example.com/mcp?token=***", headers: { Authorization: "***" },
      });
      const restored = yield* restoreRedactedSecretsEffect(incoming, [saved]);
      expect(String(restored)).toBe("<redacted>");
      expect(Redacted.value(restored)).toEqual(saved);
      const moved = { mcpServers: [{ ...incoming.mcpServers[0], url: "https://other.example.com/mcp" }] };
      expect(yield* Effect.flip(restoreRedactedSecretsEffect(moved, [saved])))
        .toMatchObject({ _tag: "BadRequestError", code: "redacted_value_unmatched" });
    }));

  it.effect("preserves production mock checks, binding failures and test URL rules", () =>
    Effect.gen(function* () {
      const env = { CAMELFS_BACKEND: "cloudflare" };
      const loopback = "http://localhost:1234/v1/";
      expect(testOverrideUrl({}, ` ${loopback} `)).toBe("http://localhost:1234/v1");
      expect(testOverrideUrl(env, loopback)).toBeUndefined();
      expect(yield* requireProductionBindingEffect({}, "MEDIA_BUCKET", undefined)).toBeUndefined();
      const missing = yield* Effect.flip(requireProductionBindingEffect(env, "MEDIA_BUCKET", undefined));
      expect(toApiError(missing)).toMatchObject({ status: 503, code: "binding_missing" });
      const disabled = yield* Effect.flip(assertMockModelAllowedEffect(env, "mock/echo", async () => false));
      expect(toApiError(disabled)).toMatchObject({ status: 400, code: "mock_model_disabled" });
      yield* assertMockModelAllowedEffect(env, "mock/echo", async () => true);
    }));

  it.effect("accepts exactly the egress byte limit and cancels overflowing streams", () =>
    Effect.gen(function* () {
      expect(yield* readResponseBytesBoundedEffect(new Response("abc"), 3))
        .toEqual(new Uint8Array([97, 98, 99]));
      let pulled = false;
      const declaredBody = new ReadableStream({ pull: () => { pulled = true; } }, { highWaterMark: 0 });
      const declared = new Response(declaredBody, { headers: { "content-length": "4" } });
      expect(yield* Effect.flip(readResponseBytesBoundedEffect(declared, 3))).toMatchObject({ code: "payload_too_large" });
      expect(pulled).toBe(false);
      const canceled = Promise.withResolvers<void>();
      const stream = new ReadableStream<Uint8Array>({
        pull: (controller) => controller.enqueue(new Uint8Array(2)),
        cancel: () => canceled.resolve(),
      });
      const overflow = yield* Effect.flip(readResponseBytesBoundedEffect(new Response(stream), 3));
      expect(toApiError(overflow)).toMatchObject({
        status: 413, code: "payload_too_large", message: "response body exceeds 3 bytes",
      });
      yield* Effect.promise(() => canceled.promise);
      yield* Effect.promise(() => expect(readResponseBytesBounded(new Response("abcd"), 3))
        .rejects.toBeInstanceOf(ResponseTooLargeError));
    }));
});
