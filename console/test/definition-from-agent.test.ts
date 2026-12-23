import { afterEach, describe, expect, it, vi } from "vitest";
import { agentSetup } from "../web/pages/definitions";

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

function serve(agent: Record<string, unknown>) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), "http://localhost").pathname;
    if (path === "/console/v2/agents/agt_1") return json(agent);
    return new Response("not found", { status: 404 });
  }));
}

afterEach(() => vi.unstubAllGlobals());

describe("start a definition from an agent", () => {
  it("copies the agent's tool list, approvals, network, workspace and sandbox settings", async () => {
    serve({
      id: "agt_1", key: "reviewer", model: "openai/gpt-5", instructions: "Review.", builtins: ["files", "bash"],
      builtinTools: ["read", "grep"], approvalRequired: ["bash"], network: { allowedHosts: ["example.com"] },
      workspace: { readOnly: true }, sandbox: { packages: { pip: ["requests"] } },
      tools: [], mcpServers: [],
    });
    const setup = await agentSetup("agt_1");
    expect(setup.skipped).toEqual([]);
    expect(setup.config).toMatchObject({
      model: "openai/gpt-6.2-sol",
      builtins: ["files", "bash"], builtinTools: ["read", "grep"], approvalRequired: ["bash"],
      network: { allowedHosts: ["example.com"] }, workspace: { readOnly: true }, sandbox: { packages: { pip: ["requests"] } },
    });
  });

  it("keeps custom provider ids intact when copying a session", async () => {
    serve({ id: "agt_1", key: "custom", model: "my-provider/gpt-5" });
    expect((await agentSetup("agt_1")).config.model).toBe("my-provider/gpt-5");
  });

  it("keeps an empty tool list and an empty host list", async () => {
    serve({ id: "agt_1", key: "quiet", builtins: ["files"], builtinTools: [], network: { allowedHosts: [] }, tools: [], mcpServers: [] });
    const { config } = await agentSetup("agt_1");
    expect(config.builtinTools).toEqual([]);
    expect(config.network).toEqual({ allowedHosts: [] });
  });

  it("names a setting it can't read back instead of dropping it quietly", async () => {
    serve({ id: "agt_1", key: "masked", builtins: [], sandbox: { env: { TOKEN: "***" } }, tools: [], mcpServers: [] });
    const setup = await agentSetup("agt_1");
    expect(setup.config.sandbox).toBeUndefined();
    expect(setup.skipped).toEqual(["sandbox environment"]);
  });

  it("keeps the chosen resources while omitting a masked environment", async () => {
    const instanceType = { vcpu: 0.5, memoryMib: 1024, diskMb: 10000 };
    serve({ id: "agt_1", key: "masked", builtins: [], sandbox: { instanceType, env: { TOKEN: "***" } } });
    const setup = await agentSetup("agt_1");
    expect(setup.config.sandbox).toEqual({ instanceType });
    expect(setup.skipped).toEqual(["sandbox environment"]);
  });
});
