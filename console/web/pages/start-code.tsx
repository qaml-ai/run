import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowRight, Check, Loader2 } from "lucide-react";
import { Advanced } from "@/components/advanced";
import { Button } from "@/components/ui/button";
import { OutOfCredit } from "./start/funding";
import { runPath } from "./start/parts";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { CodeBlock, CopyButton, ErrorAlert } from "@/components/common";
import { DocsLink } from "@/components/info-tip";
import { SecretReveal } from "@/components/secret-reveal";
import { onStarterCredit } from "@/components/billing-banner";
import { api, canonicalApiOrigin, type Billing } from "@/lib/api";
import { claudeCodeCommand, mcpUrl as connectorUrl } from "@/lib/mcp-nudge";
import { FIRST_AGENT_KEY } from "@/lib/onboarding";
import { trackOnboarding } from "@/lib/onboarding-events";
import { usePreview } from "@/lib/preview";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";

/** Create a key and call an agent from code. */

const LINK = "text-foreground underline underline-offset-4";

function errorOption(error: unknown) {
  const code = (error as { code?: string } | null)?.code;
  return code && ["scope_denied", "forbidden", "unauthorized", "rate_limited", "token_limit_exceeded", "invalid_request"].includes(code)
    ? code : "other";
}

/**
 * Credit for Get started's runs: out of credit (none of your own and no starter credit), and blocked when there's no
 * free credit for your own model key either, so a run can only fail.
 */
function creditCheck(billing?: Billing) {
  const outOfCredit = !!billing && billing.balanceUsd <= 0 && !onStarterCredit(billing);
  return { outOfCredit, blocked: outOfCredit && (billing?.infraCreditUsd ?? 0) <= 0 };
}

// ---- Step 2: create an API key

/** One button: a key named "Quickstart". The key is shown once, here, and filled into step 3's code. */
export function CreateKey({ count, created, onCreated, onContinue, onUseMcp, codeStep = 3 }: {
  /** Keys the account already has. */
  count: number;
  /** The step the code is in, for "It's filled into step 3's code". */
  codeStep?: number;
  created?: string;
  onCreated: (token: string) => void;
  /** Moves on to step 3: after creating a key, or to use a key the account already has. */
  onContinue: () => void;
  onUseMcp?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function create() {
    setBusy(true);
    setError(undefined);
    try {
      const res = await api<{ token: string }>("/v2/tokens", { method: "POST", body: { name: "Quickstart" } });
      trackOnboarding({ type: "action", action: "api_key_created" });
      onCreated(res.token);
    } catch (caught) {
      trackOnboarding({ type: "action", action: "api_key_error", option: errorOption(caught) });
      setError((caught as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (created) {
    return (
      <div className="flex flex-col gap-4">
        <SecretReveal value={created} docs="authentication" docsLabel="API keys docs">
          Keep it on your server, never in a browser or app.
        </SecretReveal>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Button type="button" variant="outline" onClick={onContinue}>
            Continue
            <ArrowRight data-icon="inline-end" />
          </Button>
          <span className="text-muted-foreground text-[13px]/5">It&apos;s filled into step {codeStep}&apos;s code until you leave this page.</span>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <ErrorAlert error={error} title="The key wasn't created" className="mb-0" />
      {count > 0 && (
        <p className="text-[13px]/5">Keys are only shown once, so create one here to fill in the code below.</p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {/* Get started keeps its pixel type for its two brand moments; this is a plain primary, 40px like its neighbor. */}
        <Button size="lg" disabled={busy} onClick={() => void create()}>
          {busy && <Loader2 className="animate-spin" data-icon="inline-start" />}
          Create API key
        </Button>
        {count > 0 && (
          <Button type="button" size="lg" variant="outline" onClick={() => {
            trackOnboarding({ type: "action", action: "use_existing_key" });
            onContinue();
          }}>Use a key I already have</Button>
        )}
      </div>
      <p className="text-muted-foreground text-[13px]/5">
        It&apos;s named Quickstart. Rotate or revoke it any time in{" "}
        <Link className={LINK} to="api-keys">API keys</Link>.
      </p>
      {onUseMcp && (
        <p className="text-muted-foreground text-[13px]/5">
          Using Claude Code or Codex over MCP? No API key needed —{" "}
          <button
            type="button"
            onClick={() => {
              trackOnboarding({ type: "action", action: "mcp_opened", option: "key_step" });
              onUseMcp();
            }}
            className="text-foreground cursor-pointer underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          >
            Connect MCP instead
          </button>
          .
        </p>
      )}
    </div>
  );
}

// ---- Step 3: call your agent from code

export type CodeTab = "curl" | "typescript" | "python" | "mcp";

/**
 * The quickstart in three languages, each at most 12 lines, matching docs/quickstart.md: `CAMELRUN_API_KEY`, a PUT
 * that creates the agent, then a run that waits for the reply. Lines stay under about 88 characters so step 3's code
 * shows whole on desktop (a real key makes the curl's first line about 90). No comment lines: pasted into zsh, `# …`
 * prints "command not found". curl prints the run's JSON and a trailing newline. TypeScript and Python read the key
 * from the environment; `commands` holds the line that sets it and runs the file.
 */
export function snippets(origin: string, key?: string, call?: AgentCall) {
  const apiKey = key ?? "cr_live_...";
  if (call) return callSnippets(origin, apiKey, call);
  const agent = `${origin}/v2/agents/${FIRST_AGENT_KEY}`;
  const instructions = "You are a concise assistant.";
  const prompt = "Say hello.";
  return {
    curl: [
      `export CAMELRUN_API_KEY=${apiKey}`,
      `AGENT=${agent}`,
      'AUTH="Authorization: Bearer $CAMELRUN_API_KEY"',
      'JSON="Content-Type: application/json"',
      "",
      `HTTP=$(curl -sS -o /dev/null -w '%{http_code}' -X PUT "$AGENT" \\`,
      `  -H "$AUTH" -H "$JSON" -H "If-None-Match: *" \\`,
      `  -d '{"instructions": "${instructions}"}') &&`,
      `{ [ "$HTTP" = 200 ] || [ "$HTTP" = 201 ] || [ "$HTTP" = 412 ]; } &&`,
      `curl -sS $AGENT/runs -H "$AUTH" -H "$JSON" \\`,
      `  -d '{"prompt": "${prompt}", "wait": true}' -w '\\n'`,
    ].join("\n"),
    // .mts runs as an ES module, so top-level await works under tsx (or Node 22.18+ on its own).
    typescript: [
      `const agent = "${agent}";`,
      "const auth = `Bearer ${process.env.CAMELRUN_API_KEY}`;",
      'const headers = { Authorization: auth, "Content-Type": "application/json" };',
      "const call = async (url: string, method: string, body: object) => {",
      '  const h = method === "PUT" ? { ...headers, "If-None-Match": "*" } : headers;',
      "  const res = await fetch(url, { method, headers: h, body: JSON.stringify(body) });",
      '  if (method === "PUT" && res.status === 412) return;',
      "  return res.ok ? res.json() : Promise.reject(new Error(await res.text()));",
      "};",
      `await call(agent, "PUT", { instructions: "${instructions}" });`,
      `const run = await call(\`\${agent}/runs\`, "POST", { prompt: "${prompt}", wait: true });`,
      "console.log(run.text);",
    ].join("\n"),
    // Standard library only: nothing to install. urlopen raises on an error answer. It names its User-Agent:
    // run.camelai.com refuses urllib's default one (Cloudflare error 1010).
    python: [
      "import json, os, urllib.request, urllib.error",
      `agent = "${agent}"`,
      `headers = {"Authorization": f"Bearer {os.environ['CAMELRUN_API_KEY']}",`,
      '           "Content-Type": "application/json", "User-Agent": "camelrun-quickstart"}',
      "def call(url, method, body):",
      "    req = urllib.request.Request(url, json.dumps(body).encode(), headers, method=method)",
      '    if method == "PUT": req.add_header("If-None-Match", "*")',
      "    try: return json.load(urllib.request.urlopen(req))",
      "    except urllib.error.HTTPError as err:",
      '        if method != "PUT" or err.code != 412: raise',
      `call(agent, "PUT", {"instructions": "${instructions}"})`,
      `print(call(f"{agent}/runs", "POST", {"prompt": "${prompt}", "wait": True})["text"])`,
    ].join("\n"),
    commands: {
      typescript: `CAMELRUN_API_KEY=${apiKey} npx tsx agent.mts`,
      python: `CAMELRUN_API_KEY=${apiKey} python3 agent.py`,
    },
  };
}

/** An agent that already exists, and what the code asks it. */
export interface AgentCall {
  key: string;
  id: string;
  prompt: string;
}

/** The same three languages, for an agent Get started already built: one request, no PUT. */
function callSnippets(origin: string, apiKey: string, { key, id, prompt }: AgentCall) {
  const segment = encodeURIComponent(key || id).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16));
  const url = `${origin}/v2/agents/${segment}/runs`;
  const json = JSON.stringify(prompt);
  return {
    curl: [
      `export CAMELRUN_API_KEY=${apiKey}`,
      "",
      `curl -sS '${url}' \\`,
      '  -H "Authorization: Bearer $CAMELRUN_API_KEY" \\',
      '  -H "Content-Type: application/json" \\',
      `  -d '{"prompt": ${json.replace(/'/g, "'\\''")}, "wait": true}' -w '\\n'`,
    ].join("\n"),
    typescript: [
      `const res = await fetch(${JSON.stringify(url)}, {`,
      '  method: "POST",',
      "  headers: {",
      "    Authorization: `Bearer ${process.env.CAMELRUN_API_KEY}`,",
      '    "Content-Type": "application/json",',
      "  },",
      `  body: JSON.stringify({ prompt: ${json}, wait: true }),`,
      "});",
      "console.log((await res.json()).text);",
    ].join("\n"),
    python: [
      "import json, os, urllib.request",
      "",
      "req = urllib.request.Request(",
      `    ${JSON.stringify(url)},`,
      `    json.dumps({"prompt": ${json}, "wait": True}).encode(),`,
      `    {"Authorization": f"Bearer {os.environ['CAMELRUN_API_KEY']}",`,
      '     "Content-Type": "application/json", "User-Agent": "camelrun-quickstart"},',
      ")",
      'print(json.load(urllib.request.urlopen(req))["text"])',
    ].join("\n"),
    commands: {
      typescript: `CAMELRUN_API_KEY=${apiKey} npx tsx agent.mts`,
      python: `CAMELRUN_API_KEY=${apiKey} python3 agent.py`,
    },
  };
}

/**
 * One copyable terminal line to run a saved file or connect an MCP client. Long commands wrap to fit the column.
 */
function RunCommand({ file, client, command, copyLabel, onCopy }: { command: string; copyLabel?: string; onCopy?: () => void } & (
  | { file: string; client?: never }
  | { client: string; file?: never }
)) {
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-muted-foreground text-[13px]/5">
        {client ?? <>Save it as <code className="text-foreground font-mono text-xs">{file}</code>, then run:</>}
      </p>
      <div className="bg-muted flex min-h-9 w-full max-w-full min-w-0 items-start gap-2 border py-0.5 pr-0.5 pl-3.5 [contain:inline-size]">
        <code className="min-w-0 flex-1 py-1.5 font-mono text-xs/5 [overflow-wrap:anywhere]">{command}</code>
        <CopyButton value={command} label={copyLabel ?? (client ? `Copy ${client} command` : "Copy command")} className="hover:bg-accent" onCopy={onCopy} />
      </div>
    </div>
  );
}

/** Step 3's code in 12px: at 13px a real key pushes the curl's first line past the box on desktop. */
const SNIPPET = "[&_pre]:text-xs/5";
const MONO = "text-foreground font-mono text-xs";

/** Under the TypeScript and Python code: the language's SDK, for later. The code above needs nothing installed. */
function SdkLine({ install }: { install: string }) {
  return (
    <p className="text-muted-foreground text-[13px]/5 text-pretty">
      There&apos;s an SDK too: <code className={cn(MONO, "whitespace-nowrap")}>{install}</code>.{" "}
      <DocsLink page="quickstart" />
    </p>
  );
}

/** Step 3's connection options and the live result once the agent runs. */
export function CallFromCode({ apiKey, hasKeys, done, agent, fromCode = true, billing, tab, onTabChange, call, keyStep = 2, reply, notice, progress }: {
  call?: AgentCall;
  keyStep?: number;
  reply?: string;
  notice?: ReactNode;
  progress?: ReactNode;
  /** The key created in step 2 on this page, if any. */
  apiKey?: string;
  hasKeys: boolean;
  done: boolean;
  /** The agent the code ran (see `codeAgent`). */
  agent?: ResultTarget;
  /** The run was seen arriving from the snippet (see `RunResult`). */
  fromCode?: boolean;
  /** Out of credit, the code's run can't go through: the step says so above its waiting line. */
  billing?: Billing;
  tab?: CodeTab;
  onTabChange?: (tab: CodeTab) => void;
}) {
  const preview = usePreview();
  const [internalTab, setInternalTab] = useState<CodeTab>("curl");
  const activeTab = tab ?? internalTab;
  const setActiveTab = (value: CodeTab) => {
    if (value !== activeTab) {
      trackOnboarding({ type: "action", action: "code_tab", option: value });
      if (value === "mcp") trackOnboarding({ type: "action", action: "mcp_opened", option: "tab" });
    }
    if (tab === undefined) setInternalTab(value);
    onTabChange?.(value);
  };
  const copied = (option: string) => () => trackOnboarding({ type: "action", action: "snippet_copied", option });
  const origin = canonicalApiOrigin();
  const mcpUrl = connectorUrl();
  const code = snippets(origin, apiKey, call);
  const { outOfCredit, blocked } = creditCheck(billing);
  return (
    <div className="flex flex-col gap-3">
      <div className="text-[13px]/5">
        {activeTab === "mcp" ? (
          <p>
            Connect Claude Code or Codex to your camelRun account over OAuth — no API key needed. Then ask it to create an agent and say hello.
          </p>
        ) : (
          <>
            {call ? (
              <p>
                It sends <code className="font-mono text-xs">{call.key}</code> a message and prints its reply. It answers with
                what it already did here, because it remembers.
              </p>
            ) : (
              <p>
                It {preview ? "starts a session" : "creates an agent"} named <code className="font-mono text-xs">{FIRST_AGENT_KEY}</code> and sends it a message. Run it
                again and the {preview ? "session" : "agent"} still remembers the first time.
              </p>
            )}
            {!apiKey && (
              <p className="text-muted-foreground mt-1">
                {hasKeys
                  ? <>Put one of your keys where it says <code className="font-mono text-xs">cr_live_...</code></>
                  : `Create a key in step ${keyStep} and it's filled in here.`}
              </p>
            )}
          </>
        )}
      </div>
      <Tabs value={activeTab} onValueChange={value => setActiveTab(value as CodeTab)} className="min-w-0 gap-3">
        <TabsList aria-label="How to connect">
          <TabsTrigger value="curl">curl</TabsTrigger>
          <TabsTrigger value="typescript">TypeScript</TabsTrigger>
          <TabsTrigger value="python">Python</TabsTrigger>
          <TabsTrigger value="mcp">MCP</TabsTrigger>
        </TabsList>
        <TabsContent value="curl" className="flex min-w-0 flex-col gap-3">
          <CodeBlock code={code.curl} language="terminal" className={SNIPPET} onCopy={copied("curl")} />
          <p className="text-muted-foreground text-[13px]/5">
            Paste it into a terminal — nothing to install.
          </p>
        </TabsContent>
        <TabsContent value="typescript" className="flex min-w-0 flex-col gap-3">
          <CodeBlock code={code.typescript} filename="agent.mts" language="typescript" className={SNIPPET} onCopy={copied("typescript")} />
          <RunCommand file="agent.mts" command={code.commands.typescript} onCopy={copied("typescript_command")} />
          <SdkLine install="npm install @camelai/run@^2" />
        </TabsContent>
        <TabsContent value="python" className="flex min-w-0 flex-col gap-3">
          <CodeBlock code={code.python} filename="agent.py" language="python" className={SNIPPET} onCopy={copied("python")} />
          <RunCommand file="agent.py" command={code.commands.python} onCopy={copied("python_command")} />
          <SdkLine install="pip install camelai-run" />
        </TabsContent>
        <TabsContent value="mcp" className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <RunCommand client="Claude Code" command={claudeCodeCommand(mcpUrl)} onCopy={copied("mcp_claude_code")} />
            <p className="text-muted-foreground text-[13px]/5">Then open Claude Code and run <code className={MONO}>/mcp</code> to sign in.</p>
          </div>
          <RunCommand client="Codex" command={`codex mcp add camelrun --url ${mcpUrl} && codex mcp login camelrun`} onCopy={copied("mcp_codex")} />
          <RunCommand client="ChatGPT & Cursor" command={mcpUrl} copyLabel="Copy MCP URL" onCopy={copied("mcp_url")} />
        </TabsContent>
      </Tabs>
      {activeTab !== "mcp" && (
        <Advanced contents="Anthropic or OpenAI SDK, async runs and webhooks">
          <div className="border-l pl-3.5 ml-1.5 grid gap-4 pt-1">
            <div className="grid gap-2">
              <p className="text-muted-foreground text-[13px]/5 text-pretty">
                Already using <code className={MONO}>@anthropic-ai/sdk</code> or <code className={MONO}>openai</code>? Point <code className={MONO}>baseURL</code> at camelRun with your API key:
              </p>
              <div className="grid gap-1.5">
                <div className="flex items-center gap-2">
                  <span className="w-20 shrink-0 text-muted-foreground text-[13px]/5">Anthropic</span>
                  <code className={cn(MONO, "min-w-0 flex-1 [overflow-wrap:anywhere]")}>{`${origin}/anthropic`}</code>
                  <CopyButton value={`${origin}/anthropic`} label="Copy Anthropic baseURL" className="hover:bg-accent shrink-0" onCopy={copied("anthropic_base_url")} />
                </div>
                <div className="flex items-center gap-2">
                  <span className="w-20 shrink-0 text-muted-foreground text-[13px]/5">OpenAI</span>
                  <code className={cn(MONO, "min-w-0 flex-1 [overflow-wrap:anywhere]")}>{`${origin}/openai/v1`}</code>
                  <CopyButton value={`${origin}/openai/v1`} label="Copy OpenAI baseURL" className="hover:bg-accent shrink-0" onCopy={copied("openai_base_url")} />
                </div>
              </div>
            </div>
            <p className="text-muted-foreground text-[13px]/5 text-pretty">
              With <code className={cn(MONO, "whitespace-nowrap")}>&quot;wait&quot;: false</code> the call returns at once, and the reply comes by <Link className={LINK} to="integrations/webhooks">webhook</Link> or when you read the run.
            </p>
          </div>
        </Advanced>
      )}
      {notice ?? (outOfCredit && <OutOfCredit blocked={blocked} />)}
      {progress || <RunListener reply={reply} done={done} agent={agent} fromCode={fromCode} mcp={activeTab === "mcp"} />}
    </div>
  );
}

/** Past this long with no run, the waiting line says what to check. */
const STUCK_MS = 45_000;

function RunListener({ done, agent, fromCode, mcp, reply }: { reply?: string; done: boolean; agent?: ResultTarget; fromCode: boolean; mcp: boolean }) {
  const [stuck, setStuck] = useState(false);
  const hinted = useRef(false);
  useEffect(() => {
    if (stuck && !done && !hinted.current) {
      hinted.current = true;
      trackOnboarding({ type: "action", action: "run_wait_hint", option: mcp ? "mcp" : "code" });
    }
  }, [stuck, done, mcp]);
  useEffect(() => {
    if (done) return;
    const timer = setTimeout(() => setStuck(true), STUCK_MS);
    return () => clearTimeout(timer);
  }, [done]);
  return (
    <div role="status" aria-live="polite" className="pt-1">
      {done && agent ? (
        <RunResult reply={reply} agent={agent} fromCode={fromCode} />
      ) : (
        <>
          <p className="text-muted-foreground flex min-h-8 items-center gap-2.5 text-[13px]/5">
            <span aria-hidden="true" className="bg-chart-1 size-1.5 shrink-0 motion-safe:animate-pulse" />
            {mcp ? "Waiting for a run over MCP…" : "Waiting for a run from your code…"}
          </p>
          {stuck && (
            <p className="text-muted-foreground pl-4 text-[13px]/5">
              {mcp
                ? "Nothing yet? Finish the OAuth sign-in in your browser, then ask Claude Code or Codex to create an agent and say hello."
                : "Nothing yet? Check your terminal for an error. If it says the key is invalid, create a new one in step 2."}
            </p>
          )}
        </>
      )}
    </div>
  );
}

type ResultTarget = { id: string; key: string; agent?: string | null };

function RunResult({ agent, fromCode = true, primary = false, reply }: { agent: ResultTarget; fromCode?: boolean; primary?: boolean; reply?: string }) {
  const preview = usePreview();
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-3 text-[13px]/5">
      <span className="flex min-w-0 flex-1 basis-60 items-start gap-2">
        <Check aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
        <span className="min-w-0">
          {fromCode
            ? <>Your code ran {preview && "the session "}<span className="font-mono">{agent.key}</span></>
            : <>{preview && "The session "}<span className="font-mono">{agent.key}</span> ran most recently</>}
          {reply ? <span className="text-muted-foreground line-clamp-2">{reply}</span> : "."}
        </span>
      </span>
      <Button
        variant={primary ? "default" : "outline"}
        size={primary ? "default" : "sm"}
        className="max-sm:ml-6"
        render={<Link to={runPath(preview, agent.id, agent.agent)} onClick={() => trackOnboarding({ type: "action", action: "next_link", option: "open_agent" })} />}
      >
        Open agent
      </Button>
    </div>
  );
}
