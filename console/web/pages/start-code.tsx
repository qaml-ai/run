import { Fragment, useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { AlertCircle, ArrowRight, ArrowUp, Check, Info, Loader2, TriangleAlert } from "lucide-react";
import { Advanced } from "@/components/advanced";
import { AgentMarkdown } from "@/components/agent-markdown";
import { Button } from "@/components/ui/button";
import { PixelButton } from "@/components/ui/pixel-button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { CodeBlock, CopyButton, ErrorAlert } from "@/components/common";
import { DocsLink } from "@/components/info-tip";
import { SecretReveal } from "@/components/secret-reveal";
import { useAgentPreviews } from "@/lib/agent-previews";
import { onStarterCredit, STARTER_MODEL, starterCredit } from "@/components/billing-banner";
import { api, ApiError, canonicalApiOrigin, type AgentSummary, type Billing, type RunRecord, type StoredMessage } from "@/lib/api";
import { useBillingContext, useLocalCreditNotice } from "@/lib/billing-context";
import { formatUsd, formatUsdPrecise } from "@/lib/format";
import { claudeCodeCommand } from "@/lib/mcp-nudge";
import { FIRST_AGENT_KEY, PLAYGROUND_KEY } from "@/lib/onboarding";
import { trackOnboarding } from "@/lib/onboarding-events";
import { usePreview } from "@/lib/preview";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";
import { isCreditErrorCode, sanitizeErrorSummary } from "@/pages/agent/errors";
import { ONBOARDING_OPTION } from "../../../v2/shared/onboarding-events";

/** Get started's three step bodies: talk to the playground agent, create a key, call an agent from code. */

const LINK = "text-foreground underline underline-offset-4";

function errorOption(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && ONBOARDING_OPTION.test(code) ? code : undefined;
}

/** "Add credit or use your own model key to run models.", with both ways out as links. */
function CreditWays({ canAddCredit }: { canAddCredit: boolean }) {
  useLocalCreditNotice();
  return (
    <>
      {canAddCredit
        ? <Link className={LINK} to="settings/billing?add=credit">Add credit</Link>
        : "Ask an admin to add credit,"} or{" "}
      <Link className={LINK} to="models">use your own model key</Link> to run models.
    </>
  );
}

/**
 * Credit for Get started's runs: out of credit (none of your own and no starter credit), and blocked when there's no
 * free credit for your own model key either, so a run can only fail.
 */
function creditCheck(billing?: Billing) {
  const outOfCredit = !!billing && billing.balanceUsd <= 0 && !onStarterCredit(billing);
  return { outOfCredit, blocked: outOfCredit && (billing?.infraCreditUsd ?? 0) <= 0 };
}

/** Out of credit, beside what it stops (step 1's Send, step 3's run): what to do about it. */
function OutOfCredit({ id, blocked, canAddCredit }: { id?: string; blocked: boolean; canAddCredit: boolean }) {
  return (
    <p id={id} className="flex items-start gap-2 text-[13px]/5">
      {blocked
        ? <TriangleAlert aria-hidden="true" className="text-destructive mt-0.5 size-4 shrink-0" />
        : <Info aria-hidden="true" className="text-muted-foreground mt-0.5 size-4 shrink-0" />}
      <span className={cn(!blocked && "text-muted-foreground")}>{blocked && <>You&apos;re out of credit. </>}<CreditWays canAddCredit={canAddCredit} /></span>
    </p>
  );
}

function runError(error: unknown): Pick<Exchange, "error" | "creditError"> {
  const { code, message, starterCreditModel } = (error ?? {}) as Partial<ApiError>;
  if (isCreditErrorCode(code) || (error instanceof ApiError && error.status === 402)) {
    return {
      creditError: true,
      error: starterCreditModel ? `Your starter credit only covers ${starterCreditModel}.` : "You're out of credit.",
    };
  }
  const summary = sanitizeErrorSummary(message);
  return { error: summary ? `The agent couldn't answer: ${summary}` : "The agent couldn't answer. Try again." };
}

// ---- Step 1: talk to an agent

/** Suggestions for the first message: the composer starts empty, and a click on one sends it. */
export const STARTERS = ["Explain what you are in two sentences", "Write a haiku about agents that remember", "Tell me a fun fact about camels"];
export const FOLLOW_UP = "What did I just ask you?";
type MessageKind = `starter_${number}` | "follow_up" | "typed";

interface Exchange {
  id: number;
  prompt: string;
  reply?: string;
  error?: string;
  creditError?: boolean;
  costUsd?: number;
}

/** The latest prompt and its reply in an agent's history (the last reply, and the message that asked for it). */
export function lastExchange(messages: StoredMessage[]): Exchange | undefined {
  const said = messages.filter(message =>
    (message.role === "user" || message.role === "assistant") && !!message.content?.text?.trim());
  for (let at = said.length - 1; at > 0; at--) {
    if (said[at].role !== "assistant") continue;
    for (let before = at - 1; before >= 0; before--) {
      const prompt = said[before];
      if (prompt.role === "user") return { id: prompt.seq, prompt: prompt.content.text!, reply: said[at].content.text! };
    }
    return undefined;
  }
  return undefined;
}

export type PlaygroundChat = ReturnType<typeof usePlayground>;

/** The playground's starter setup, written only when the account has no playground yet. */
export const PLAYGROUND_INSTRUCTIONS = "You are a friendly, concise assistant answering in the camelRun console's playground.";

/** Sends that start together (two composers, a double click) share one lookup, so only one of them sets it up. */
let resolvingPlayground: Promise<string> | undefined;

/**
 * The account's playground agent id. It's read by key, not found in the agent list (that holds the 200 most recently
 * active agents, so an older playground can be missing from it). Only a confirmed 404 sets it up; any other error is
 * shown, and an existing playground's instructions and tools are never replaced (#1453). Two tabs sending their first
 * message at the same moment can both see 404 until the API can create only if absent (#1403); both then write the
 * same starter setup.
 */
export function resolvePlayground(starterModel?: string): Promise<string> {
  resolvingPlayground ??= (async () => {
    const path = `/v2/agents/${PLAYGROUND_KEY}`;
    try {
      return (await api<{ id: string }>(path)).id;
    } catch (caught) {
      if (!(caught instanceof ApiError && caught.status === 404)) throw caught;
    }
    const created = await api<{ id: string }>(path, {
      method: "PUT",
      body: { ...(starterModel ? { model: starterModel } : {}), instructions: PLAYGROUND_INSTRUCTIONS, builtins: [] },
    });
    return created.id;
  })().finally(() => { resolvingPlayground = undefined; });
  return resolvingPlayground;
}

/**
 * Step 1's conversation with the account's `playground` agent (created on the first message). It lives with the page,
 * not the step, so closing and reopening step 1 keeps it. With nothing said yet on this page, `loadLast` reads the
 * playground's last exchange once (one history read), so a reload or a later visit still shows what was said.
 */
export function usePlayground({ agents, billing, onRan, onSettled }: {
  agents?: AgentSummary[];
  /** On starter credit, the playground is made on the one model that credit pays for. */
  billing?: Billing;
  /** A run started or finished: the steps can be read again. */
  onRan: () => void;
  /** The run finished (or failed) and what it cost is charged: the credit can be read again. */
  onSettled?: () => void;
}) {
  const [draft, setDraft] = useState("");
  const [exchanges, setExchanges] = useState<Exchange[]>([]);
  const [busy, setBusy] = useState(false);
  const [agentId, setAgentId] = useState<string>();
  const playgroundId = agentId ?? agents?.find(agent => agent.key === PLAYGROUND_KEY)?.id;
  const said = useRef(0);
  const sent = useRef(0);
  said.current = exchanges.length;
  const read = useRef<string | undefined>(undefined);

  const loadLast = useCallback(() => {
    if (!playgroundId || said.current > 0 || read.current === playgroundId) return;
    read.current = playgroundId;
    void (async () => {
      try {
        const history = await api<{ messages: StoredMessage[] }>(
          `/v2/agents/${encodeURIComponent(playgroundId)}/history?before=latest&limit=10`,
        );
        const last = lastExchange(history.messages ?? []);
        if (!last) return;
        setExchanges(list => (list.length ? list : [last]));
        setAgentId(id => id ?? playgroundId);
      } catch {
        // Step 1 still works without it: only the earlier messages aren't shown.
      }
    })();
  }, [playgroundId]);

  async function send(text: string, kind: MessageKind = "typed") {
    const prompt = text.trim();
    if (!prompt || busy) return;
    trackOnboarding({ type: "action", action: "playground_message", option: kind, value: ++sent.current });
    const id = Date.now();
    const update = (patch: Partial<Exchange>) =>
      setExchanges(list => list.map(exchange => (exchange.id === id ? { ...exchange, ...patch } : exchange)));
    setBusy(true);
    setDraft("");
    setExchanges(list => [...list, { id, prompt }]);
    try {
      const agent = playgroundId
        ?? await resolvePlayground(billing && onStarterCredit(billing) ? billing.starterCreditModel ?? STARTER_MODEL : undefined);
      setAgentId(agent);
      const runs = `/v2/agents/${encodeURIComponent(agent)}/runs`;
      let record = await api<RunRecord>(runs, { method: "POST", body: { prompt, wait: true } });
      onRan();
      while (record.status === "queued" || record.status === "running") {
        await new Promise(resolve => setTimeout(resolve, 1000));
        record = await api<RunRecord>(`${runs}/${encodeURIComponent(record.id)}`);
      }
      trackOnboarding({
        type: "action", action: "playground_reply",
        option: record.error || record.status !== "completed" ? errorOption(record.error) ?? "error" : "ok",
      });
      update({
        reply: record.error && !record.text ? undefined : record.text ?? "",
        ...(record.error && runError(record.error)),
        costUsd: record.usage?.costUsd,
      });
      if (record.error) setDraft(current => current || prompt);
      onRan();
      onSettled?.();
    } catch (caught) {
      trackOnboarding({ type: "action", action: "playground_reply", option: errorOption(caught) ?? "error" });
      update(runError(caught));
      setDraft(current => current || prompt);
    } finally {
      setBusy(false);
    }
  }

  return { draft, setDraft, exchanges, busy, agentId, send, loadLast };
}

/**
 * Step 1: a small chat with the playground agent, built like the agent's Chat tab (the same message bubbles, composer,
 * Send, Enter to send and Shift+Enter for a new line), without attachments or Queue and Interrupt. The composer starts
 * empty; suggestions above it send on a click. After the first reply a follow-up suggestion shows that the agent
 * remembers. With no credit to run on, Send and the suggestions are off and the credit note says why.
 */
export function Playground({ chat, billing, onContinue }: {
  chat: PlaygroundChat;
  billing?: Billing;
  /** Shown once the agent has replied here: closes this step and opens the next. */
  onContinue?: () => void;
}) {
  const preview = usePreview();
  const { draft, setDraft, exchanges, busy, agentId, send, loadLast } = chat;
  const replied = exchanges.some(exchange => exchange.reply !== undefined);
  const followedUp = exchanges.some(exchange => exchange.prompt === FOLLOW_UP);
  // Starter credit still pays for the playground's model.
  const onStarter = !!billing && onStarterCredit(billing);
  const { canAddCredit } = useBillingContext();
  const { outOfCredit, blocked } = creditCheck(billing);
  const reason = useId();
  const last = exchanges.at(-1);
  // Opening the step (again, or after a reload) shows the last thing said to the playground.
  useEffect(() => loadLast(), [loadLast]);

  const submit = (text: string, kind?: MessageKind) => {
    if (!blocked) void send(text, kind);
  };
  // The starters until something is said, then the follow-up once there's a reply to follow.
  const suggestions = exchanges.length === 0 ? STARTERS : replied && !followedUp ? [FOLLOW_UP] : [];

  return (
    <div className="flex flex-col gap-4">
      {exchanges.length > 0 && (
        <div className="flex flex-col gap-6 pb-2" aria-live="polite">
          {exchanges.map(exchange => (
            <Fragment key={exchange.id}>
              <div className="flex justify-end">
                <div className="bg-muted max-w-[85%] border px-3.5 py-2.5 text-sm/5">
                  <div className="break-words whitespace-pre-wrap">{exchange.prompt}</div>
                </div>
              </div>
              {exchange.reply !== undefined ? (
                <div className="flex min-w-0 flex-col gap-2">
                  <AgentMarkdown text={exchange.reply || "(No text in this reply.)"} />
                  {exchange === last && !!exchange.costUsd && (
                    <p className="text-muted-foreground text-xs">
                      This reply cost <span className="font-mono">{formatUsdPrecise(exchange.costUsd)}</span>
                      {billing && (onStarter
                        ? <>. <span className="font-mono">{formatUsd(starterCredit(billing))}</span> of starter credit left</>
                        : <>. <span className="font-mono">{formatUsd(billing.balanceUsd)}</span> of credit left</>)}.
                    </p>
                  )}
                </div>
              ) : exchange.error ? (
                <p role="alert" className="text-destructive flex items-start gap-2 text-[13px]/5">
                  <AlertCircle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                  <span>
                    {exchange.error}
                    {exchange === last && exchange.creditError && !outOfCredit && <> <CreditWays canAddCredit={canAddCredit} /></>}
                  </span>
                </p>
              ) : (
                <p className="text-muted-foreground flex items-center gap-2 text-[13px]/5">
                  <span aria-hidden="true" className="bg-chart-1 size-1.5 motion-safe:animate-pulse" />
                  Working…
                </p>
              )}
            </Fragment>
          ))}
        </div>
      )}

      {outOfCredit && <OutOfCredit id={reason} blocked={blocked} canAddCredit={canAddCredit} />}

      {suggestions.length > 0 && (
        <div className="flex flex-col gap-2">
          <p className="text-muted-foreground text-[13px]/5">
            {replied
              ? preview ? "This session remembers. Try a follow-up." : "Agents remember. Try a follow-up."
              : "Send one of these, or write your own."}
          </p>
          <div className="flex flex-wrap gap-2">
            {suggestions.map((prompt, index) => (
              <Button
                key={prompt}
                type="button"
                variant="outline"
                className="h-auto max-w-full py-1.5 text-left whitespace-normal"
                disabled={busy || blocked}
                aria-describedby={blocked ? reason : undefined}
                onClick={() => submit(prompt, prompt === FOLLOW_UP ? "follow_up" : `starter_${index + 1}`)}
              >
                {prompt}
              </Button>
            ))}
          </div>
        </div>
      )}

      <form
        className="w-full"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          submit(draft);
        }}
      >
        <div className="focus-within:border-ring focus-within:ring-1 focus-within:ring-ring bg-card border p-2 transition-shadow">
          <textarea
            aria-label="Message"
            rows={2}
            disabled={blocked}
            aria-describedby={blocked ? reason : undefined}
            className="placeholder:text-placeholder max-h-48 min-h-14 w-full resize-none bg-transparent px-2 py-1 text-base/6 outline-none disabled:cursor-not-allowed md:text-sm/6"
            placeholder={blocked ? (canAddCredit ? "Add credit to send a message" : "Ask an admin to add credit") : "Message the agent…"}
            value={draft}
            onChange={event => setDraft(event.target.value)}
            onKeyDown={event => {
              // An IME's Enter confirms its text, not the message (Safari reports that Enter as keyCode 229).
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                submit(draft);
              }
            }}
          />
          <div className="flex items-center gap-2">
            <div className="flex-1" />
            <Button
              type="submit"
              size="sm"
              disabled={busy || blocked || !draft.trim()}
              aria-describedby={blocked ? reason : undefined}
              className={cn(busy && "cursor-progress")}
            >
              {busy ? <Loader2 className="animate-spin" data-icon="inline-start" /> : <ArrowUp data-icon="inline-start" />}
              Send
            </Button>
          </div>
        </div>
      </form>

      {replied && (agentId || onContinue) && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          {agentId ? (
            <Link className="text-muted-foreground hover:text-foreground text-[13px]/5 underline underline-offset-4" to={`${preview ? "sessions" : "agents"}/${agentId}`}>
              Open the full chat
            </Link>
          ) : <span />}
          {onContinue && (
            <Button type="button" variant="outline" onClick={onContinue}>
              Continue
              <ArrowRight data-icon="inline-end" />
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

// ---- Step 2: create an API key

/** One button: a key named "Quickstart". The key is shown once, here, and filled into step 3's code. */
export function CreateKey({ count, created, onCreated, onContinue, onUseMcp }: {
  /** Keys the account already has. */
  count: number;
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
          <span className="text-muted-foreground text-[13px]/5">It&apos;s filled into step 3&apos;s code until you leave this page.</span>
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
        {/* The first-key moment wears the brand button (console/DESIGN.md); the secondary beside it is the same 40px. */}
        <PixelButton
          size="lg"
          loading={busy}
          disabled={busy}
          onClick={() => void create()}
          className="focus-visible:ring-ring cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        >
          Create API key
        </PixelButton>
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
export function snippets(origin: string, key?: string) {
  const apiKey = key ?? "cr_live_...";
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
      `curl -sS --fail-with-body -X PUT $AGENT -H "$AUTH" -H "$JSON" \\`,
      `  -d '{"instructions": "${instructions}"}' > /dev/null &&`,
      `curl -sS $AGENT/runs -H "$AUTH" -H "$JSON" \\`,
      `  -d '{"prompt": "${prompt}", "wait": true}' -w '\\n'`,
    ].join("\n"),
    // .mts runs as an ES module, so top-level await works under tsx (or Node 22.18+ on its own).
    typescript: [
      `const agent = "${agent}";`,
      "const auth = `Bearer ${process.env.CAMELRUN_API_KEY}`;",
      'const headers = { Authorization: auth, "Content-Type": "application/json" };',
      "const call = async (url: string, method: string, body: object) => {",
      "  const res = await fetch(url, { method, headers, body: JSON.stringify(body) });",
      "  return res.ok ? res.json() : Promise.reject(new Error(await res.text()));",
      "};",
      "",
      `await call(agent, "PUT", { instructions: "${instructions}" });`,
      `const run = await call(\`\${agent}/runs\`, "POST", { prompt: "${prompt}", wait: true });`,
      "console.log(run.text);",
    ].join("\n"),
    // Standard library only: nothing to install. urlopen raises on an error answer. It names its User-Agent:
    // run.camelai.com refuses urllib's default one (Cloudflare error 1010).
    python: [
      "import json, os, urllib.request",
      "",
      `agent = "${agent}"`,
      `headers = {"Authorization": f"Bearer {os.environ['CAMELRUN_API_KEY']}",`,
      '           "Content-Type": "application/json", "User-Agent": "camelrun-quickstart"}',
      "",
      "def call(url, method, body):",
      "    req = urllib.request.Request(url, json.dumps(body).encode(), headers, method=method)",
      "    return json.load(urllib.request.urlopen(req))",
      "",
      `call(agent, "PUT", {"instructions": "${instructions}"})`,
      `print(call(f"{agent}/runs", "POST", {"prompt": "${prompt}", "wait": True})["text"])`,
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
export function CallFromCode({ apiKey, hasKeys, done, agent, fromCode = true, billing, tab, onTabChange }: {
  /** The key created in step 2 on this page, if any. */
  apiKey?: string;
  hasKeys: boolean;
  done: boolean;
  /** The agent the code ran (see `codeAgent`). */
  agent?: AgentSummary;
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
  const mcpUrl = `${origin}/mcp`;
  const code = snippets(origin, apiKey);
  const { canAddCredit } = useBillingContext();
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
            <p>
              It {preview ? "starts a session" : "creates an agent"} named <code className="font-mono text-xs">{FIRST_AGENT_KEY}</code> and sends it a message. Run it
              again and the {preview ? "session" : "agent"} still remembers the first time.
            </p>
            {!apiKey && (
              <p className="text-muted-foreground mt-1">
                {hasKeys
                  ? <>Put one of your keys where it says <code className="font-mono text-xs">cr_live_...</code></>
                  : "Create a key in step 2 and it's filled in here."}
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
            <p className="text-muted-foreground text-[13px]/5">Then open or restart Claude Code and run <code className={MONO}>/mcp</code> to sign in.</p>
          </div>
          <RunCommand client="Codex" command={`codex mcp add camelrun --url ${mcpUrl} && codex mcp login camelrun`} onCopy={copied("mcp_codex")} />
          <RunCommand client="ChatGPT & Cursor" command={mcpUrl} copyLabel="Copy MCP URL" onCopy={copied("mcp_url")} />
        </TabsContent>
      </Tabs>
      {activeTab !== "mcp" && (
        <Advanced contents="Anthropic or OpenAI Agents, webhooks">
          <div className="border-l pl-3.5 ml-1.5 grid gap-4 pt-1">
            <div className="grid gap-2">
              <p className="text-muted-foreground text-[13px]/5 text-pretty">
                Drop-in <code className={MONO}>baseURL</code> for Anthropic Managed Agents (<code className={MONO}>@anthropic-ai/sdk</code>) and OpenAI&apos;s beta Agents API (<code className={MONO}>openai</code>). Agent session endpoints only — not <code className={MONO}>/v1/messages</code>, <code className={MONO}>/chat/completions</code>, or <code className={MONO}>/responses</code>.
              </p>
              <div className="grid gap-1.5">
                <div className="flex flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-2">
                  <span className="text-muted-foreground shrink-0 text-[13px]/5 sm:w-32">Anthropic Agents</span>
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <code className={cn(MONO, "min-w-0 flex-1 [overflow-wrap:anywhere]")}>{`${origin}/anthropic`}</code>
                    <CopyButton value={`${origin}/anthropic`} label="Copy Anthropic baseURL" className="hover:bg-accent shrink-0" onCopy={copied("anthropic_base_url")} />
                  </div>
                </div>
                <div className="flex flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-2">
                  <span className="text-muted-foreground shrink-0 text-[13px]/5 sm:w-32">OpenAI Agents</span>
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <code className={cn(MONO, "min-w-0 flex-1 [overflow-wrap:anywhere]")}>{`${origin}/openai/v1`}</code>
                    <CopyButton value={`${origin}/openai/v1`} label="Copy OpenAI baseURL" className="hover:bg-accent shrink-0" onCopy={copied("openai_base_url")} />
                  </div>
                </div>
              </div>
            </div>
            <p className="text-muted-foreground text-[13px]/5 text-pretty">
              With <code className={cn(MONO, "whitespace-nowrap")}>&quot;wait&quot;: false</code> the call returns at once, and the reply comes by <Link className={LINK} to="integrations/webhooks">webhook</Link> or when you read the run.
            </p>
          </div>
        </Advanced>
      )}
      {outOfCredit && <OutOfCredit blocked={blocked} canAddCredit={canAddCredit} />}
      <RunListener done={done} agent={agent} fromCode={fromCode} mcp={activeTab === "mcp"} />
    </div>
  );
}

/** Past this long with no run, the waiting line says what to check. */
const STUCK_MS = 45_000;

function RunListener({ done, agent, fromCode, mcp }: { done: boolean; agent?: AgentSummary; fromCode: boolean; mcp: boolean }) {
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
        <RunResult agent={agent} fromCode={fromCode} />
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

/**
 * What step 3 waited for: the agent the code ran, its latest reply (one history read), and the way to it. Without
 * `fromCode` (no run was seen arriving, and it isn't the snippet's agent) it only claims the agent ran most recently.
 * `primary` makes Open agent the view's one primary action, as on the finished page.
 */
export function RunResult({ agent, fromCode = true, primary = false, onOpen }: {
  agent: AgentSummary; fromCode?: boolean; primary?: boolean; onOpen?: () => void;
}) {
  const preview = usePreview();
  const previews = useAgentPreviews([agent]);
  const reply = previews[agent.id];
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
        render={<Link to={`${preview ? "sessions" : "agents"}/${agent.id}`} onClick={onOpen} />}
      >
        {preview ? "Open session" : "Open agent"}
      </Button>
    </div>
  );
}
