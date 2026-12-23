import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { agentUrl, createAgentSnippets, newAgentBody, runAgentSnippets, type AgentSnippets, type NewAgentBody } from "@/lib/agent-code";

const ORIGIN = "https://run.camelai.com";
const TOOLS = ["files", "web_fetch"] as const;

/** Runs a curl snippet in sh with curl and jq stubbed: prints each curl argument on its own line, NUL-separated. */
function curlArgs(snippet: string) {
  const script = [
    `curl() { for arg in "$@"; do printf '%s\\0' "$arg"; done; }`,
    "jq() { cat > /dev/null; }",
    snippet.replace(/ \| jq [^\n]*$/m, ""),
  ].join("\n");
  return execFileSync("sh", ["-c", script], { encoding: "utf8" }).split("\0").slice(0, -1);
}

/** Runs a TypeScript snippet (it has no type annotations) with fetch stubbed; returns the request and what it logged. */
async function runTypescript(snippet: string) {
  const calls: { url: string; init: RequestInit }[] = [];
  const logged: unknown[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ id: "agt_1", text: "Hello." }), { status: 200 });
  };
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  await new AsyncFunction("fetch", "process", "console", snippet)(fetch, { env: { CAMELRUN_API_KEY: "cr_live_test" } }, { log: (value: unknown) => logged.push(value) });
  return { calls, logged };
}

const hasPython = (() => {
  try {
    execFileSync("python3", ["--version"]);
    return true;
  } catch {
    return false;
  }
})();

/** Runs a Python snippet with urlopen stubbed: what it printed, and the request it built. */
function pythonRequest(snippet: string) {
  const stub = [
    "import io, json, os, urllib.request",
    "os.environ['CAMELRUN_API_KEY'] = 'cr_live_test'",
    "seen = {}",
    "def urlopen(req):",
    "    seen.update(url=req.full_url, method=req.get_method(), body=json.loads(req.data), agent=req.get_header('User-agent'))",
    "    return io.StringIO(json.dumps({'id': 'agt_1', 'text': 'Hello.'}))",
    "urllib.request.urlopen = urlopen",
  ].join("\n");
  const out = execFileSync("python3", ["-I", "-c", `${stub}\n${snippet}\nprint(json.dumps(seen))`], { encoding: "utf8" });
  const lines = out.trim().split("\n");
  return { printed: lines[0], request: JSON.parse(lines.at(-1)!) };
}

describe("newAgentBody", () => {
  const blank = { ownSetup: true, model: "", instructions: "", builtins: [...TOOLS] };

  it("sends the tools alone for a blank form, so the agent follows the account default", () => {
    expect(newAgentBody(blank)).toEqual({ builtins: ["files", "web_fetch"] });
  });

  it("sends the definition alone while it's used as it is", () => {
    expect(newAgentBody({ ...blank, definition: "support-agent", ownSetup: false, model: "openai/gpt-5" })).toEqual({ definition: "support-agent" });
  });

  it("sends the form's own setup, trimmed, with a customized definition and a repository", () => {
    expect(newAgentBody({ definition: "support-agent", ownSetup: true, model: " openai/gpt-5 ", instructions: " Be brief. ", builtins: ["bash"], repoId: "repo_1" }))
      .toEqual({ definition: "support-agent", model: "openai/gpt-5", instructions: "Be brief.", builtins: ["bash"], repoId: "repo_1" });
  });
});

describe("agentUrl", () => {
  it("encodes a key for a URL, a shell line and a string literal", () => {
    expect(agentUrl(ORIGIN, "support-triage")).toBe(`${ORIGIN}/v2/agents/support-triage`);
    expect(agentUrl(ORIGIN, "it's (mine)! *")).toBe(`${ORIGIN}/v2/agents/it%27s%20%28mine%29%21%20%2A`);
  });
});

const tricky: NewAgentBody = {
  definition: "support-agent", model: "openai/gpt-5", instructions: "Don't say \"maybe\".\nUse $HOME and `ticks`.", builtins: ["files", "web_fetch"], repoId: "repo_1",
  sandbox: { instanceType: { vcpu: 8, memoryMib: 24576, diskMb: 40000 }, idleTimeoutSeconds: null, dockerfileStrict: false, dockerfile: "FROM debian" },
};

function noCommentLines(code: AgentSnippets) {
  // Pasted into zsh, a "# …" line prints "command not found".
  for (const snippet of [code.curl, code.typescript, code.python]) expect(snippet.split("\n").some(line => /^\s*(#|\/\/)/.test(line))).toBe(false);
}

describe("createAgentSnippets", () => {
  it("PUTs exactly the form's body to the agent's name in curl, quotes and newlines included", () => {
    const code = createAgentSnippets(ORIGIN, "support-triage", tricky);
    expect(code.curl.split("\n")[0]).toBe("export CAMELRUN_API_KEY=cr_live_...");
    const args = curlArgs(code.curl);
    expect(args.slice(0, 3)).toEqual(["-sS", "-X", "PUT"]);
    expect(args[3]).toBe(`${ORIGIN}/v2/agents/support-triage`);
    expect(args).toContain("Authorization: Bearer cr_live_...");
    expect(JSON.parse(args[args.indexOf("-d") + 1])).toEqual(tricky);
    // The answer holds the agent's own token: the snippet prints its id or the error, never the whole answer.
    expect(code.curl).toContain("| jq -r '.id // .error.message'");
    noCommentLines(code);
  });

  it("sends an empty body as {} and uses a placeholder name until the form has one", () => {
    const code = createAgentSnippets(ORIGIN, "  ", {});
    const args = curlArgs(code.curl);
    expect(args[3]).toBe(`${ORIGIN}/v2/agents/my-agent`);
    expect(args[args.indexOf("-d") + 1]).toBe("{}");
  });

  it("runs as TypeScript, sending the same body and printing the agent's id", async () => {
    const { calls, logged } = await runTypescript(createAgentSnippets(ORIGIN, "support-triage", tricky).typescript);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${ORIGIN}/v2/agents/support-triage`);
    expect(calls[0].init.method).toBe("PUT");
    expect(calls[0].init.headers).toEqual({ Authorization: "Bearer cr_live_test", "Content-Type": "application/json" });
    expect(JSON.parse(String(calls[0].init.body))).toEqual(tricky);
    expect(logged).toEqual(["agt_1"]);
  });

  it.skipIf(!hasPython)("runs as Python, sending the same body and printing the agent's id", () => {
    const { printed, request } = pythonRequest(createAgentSnippets(ORIGIN, "support-triage", tricky).python);
    expect(request).toMatchObject({ url: `${ORIGIN}/v2/agents/support-triage`, method: "PUT", body: tricky });
    // run.camelai.com refuses urllib's default User-Agent.
    expect(request.agent).not.toMatch(/^Python-urllib/);
    expect(printed).toBe("agt_1");
  });
});

describe("runAgentSnippets", () => {
  it("posts one message that waits for the reply, in curl", () => {
    const code = runAgentSnippets(ORIGIN, "ch_ch_abc_t_5550001_0123456789");
    const args = curlArgs(code.curl);
    expect(args[1]).toBe(`${ORIGIN}/v2/agents/ch_ch_abc_t_5550001_0123456789/runs`);
    expect(args).not.toContain("PUT");
    expect(JSON.parse(args[args.indexOf("-d") + 1])).toEqual({ prompt: "Say hello.", wait: true });
    expect(code.curl).toContain("| jq -r '.text // .error.message'");
    noCommentLines(code);
  });

  it("keeps a prompt with quotes intact", () => {
    const args = curlArgs(runAgentSnippets(ORIGIN, "a", "It's \"done\"?").curl);
    expect(JSON.parse(args[args.indexOf("-d") + 1])).toEqual({ prompt: "It's \"done\"?", wait: true });
  });

  it("runs as TypeScript and prints the reply", async () => {
    const { calls, logged } = await runTypescript(runAgentSnippets(ORIGIN, "support-triage").typescript);
    expect(calls[0].url).toBe(`${ORIGIN}/v2/agents/support-triage/runs`);
    expect(calls[0].init.method).toBe("POST");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ prompt: "Say hello.", wait: true });
    expect(logged).toEqual(["Hello."]);
  });

  it.skipIf(!hasPython)("runs as Python and prints the reply", () => {
    const { printed, request } = pythonRequest(runAgentSnippets(ORIGIN, "support-triage").python);
    expect(request).toMatchObject({ url: `${ORIGIN}/v2/agents/support-triage/runs`, method: "POST", body: { prompt: "Say hello.", wait: true } });
    expect(printed).toBe("Hello.");
  });

  it.skipIf(!hasPython)("prints the API's error in Python too, as curl and TypeScript do", () => {
    const refuse = [
      "import io, json, os, urllib.error, urllib.request",
      "os.environ['CAMELRUN_API_KEY'] = 'cr_live_test'",
      "def urlopen(req):",
      "    body = json.dumps({'error': {'code': 'unauthorized', 'message': 'Invalid API key'}}).encode()",
      "    raise urllib.error.HTTPError(req.full_url, 401, 'Unauthorized', {}, io.BytesIO(body))",
      "urllib.request.urlopen = urlopen",
    ].join("\n");
    for (const snippet of [runAgentSnippets(ORIGIN, "support-triage").python, createAgentSnippets(ORIGIN, "triage-2", { builtins: [...TOOLS] }).python]) {
      expect(execFileSync("python3", ["-I", "-c", `${refuse}\n${snippet}`], { encoding: "utf8" }).trim()).toBe("Invalid API key");
    }
  });
});
