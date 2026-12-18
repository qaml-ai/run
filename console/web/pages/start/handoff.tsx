import { useEffect, type ReactNode } from "react";
import { ArrowUpRight, KeyRound, ShieldCheck } from "lucide-react";
import { Accordion, AccordionContent, AccordionItem } from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import { useAgentRuns } from "./live";
import { useApi } from "@/lib/api";
import { useRead } from "@/lib/client/request";
import { getSession } from "@/lib/client/sessions";
import { toolId, useOpenStep, useScreen } from "./tracking";
import { trackOnboarding } from "@/lib/onboarding-events";
import { useArrival, WATCH_LIMIT } from "./arrival";
import { ErrorAlert } from "@/components/common";
import { CreditNotice, useFunding } from "./funding";
import {
  CHAT_PROMPT, CODING_PROMPT, isChatTool, readGetStarted, toolName, useGetStarted, writeGetStarted,
  type ChatTool, type CodingTool, type GetStartedState,
} from "@/lib/get-started";
import { claudeCodeParts, CODEX_LOGIN, codexParts, mcpUrl } from "@/lib/mcp-nudge";
import type { useOnboarding } from "@/lib/onboarding";
import { usePageName } from "@/lib/nav";
import { formatElapsed } from "@/lib/time-words";
import { cn } from "@/lib/utils";
import { submit } from "./actions";
import { AgentRunCard, Conversation, DevLink, EndRow, FinishBand, OpenAgent } from "./agent-card";
import { CommandBox, CopyLabelButton, Dot, goToCode, LINK, MONO, PromptCard, ScreenHeader, StepTrigger, useNow, useWhenDone } from "./parts";
import { Link, navigate } from "@/lib/router";

/** How long after copying the prompt to show the next steps if no agent arrives. */
const QUIET_MS = 4 * 60_000;

const APP_URL: Partial<Record<ChatTool, string>> = { claude: "https://claude.ai/new", chatgpt: "https://chatgpt.com/" };
const CHATGPT_PLANS = [
  { id: "business", label: "Business, Enterprise or Edu" },
  { id: "personal", label: "Free, Go, Plus or Pro" },
] as const;

type ConnectorStep = { text: string; address?: boolean };
const CHATGPT_STEPS: ConnectorStep[] = [
  { text: "In ChatGPT on the web, open Plugins, choose +, then Add custom MCP server." },
  { text: "Name it camelRun and paste this address:", address: true },
  { text: "Choose OAuth to sign in, tick I understand and want to continue, then Create as a plugin." },
  { text: "Install it and sign in to camelRun." },
];
const CHAT_CONNECT: Record<ChatTool, { steps: ConnectorStep[]; note?: string }> = {
  claude: {
    note: "On a Team or Enterprise plan, an owner adds it first.",
    steps: [
      { text: "In Claude, open Customize, then Connectors. Choose Add, then Custom, then Web." },
      { text: "Paste this address and choose Continue:", address: true },
      { text: "Choose Add, then Connect, and sign in to camelRun." },
    ],
  },
  chatgpt: {
    note: "On a Business plan, only an admin can add connectors. If that's not you, send these steps to yours.",
    steps: CHATGPT_STEPS,
  },
  other: {
    steps: [
      { text: "Add camelRun as a custom connector or MCP server with this address:", address: true },
      { text: "Sign in to camelRun when it asks." },
    ],
  },
};

type HandoffState = NonNullable<GetStartedState["handoff"]>;
const updateHandoff = (change: Partial<HandoffState>) =>
  writeGetStarted(current => current.handoff ? { ...current, handoff: { ...current.handoff, ...change } } : current);

type Tool = ChatTool | CodingTool;
function doItHere(tool: Tool) {
  trackOnboarding({ type: "action", action: "do_it_here", option: toolId(tool) });
  navigate(`start?step=website&via=${isChatTool(tool) ? "chat" : "coding"}`);
}

function openAI(tool: Tool) {
  if (tool === "claude" || tool === "chatgpt") trackOnboarding({ type: "action", action: "open_ai", option: tool });
}

/** What their tool needs to connect, what to do after, and how to take it out again. */
function connectFor(tool: CodingTool, url: string): { command?: string[]; lines?: string[]; after: ReactNode; remove: ReactNode } {
  const code = (text: string) => <code className={cn(MONO, "text-foreground whitespace-nowrap")}>{text}</code>;
  if (tool === "claude-code") {
    return {
      command: claudeCodeParts(url),
      lines: [`${claudeCodeParts(url).slice(0, -1).join(" ")} \\`, `  ${url}`],
      after: <>Then in Claude Code, run {code("/mcp")}, choose {code("camelrun")} and sign in.</>,
      remove: <>{code("claude mcp remove camelrun")} takes it out</>,
    };
  }
  if (tool === "codex") {
    return {
      command: [...codexParts(url), "&&", CODEX_LOGIN],
      lines: [`${codexParts(url).join(" ")} &&`, `  ${CODEX_LOGIN}`],
      after: "The second half opens your browser to sign in.",
      remove: <>{code("codex mcp remove camelrun")} takes it out</>,
    };
  }
  return {
    after: "Cursor asks to install camelrun. Choose Install, then sign in when it asks.",
    remove: "you can take it out in Cursor's MCP settings",
  };
}

/** Cursor's one-click install link for camelRun's MCP server. */
const cursorInstall = (url: string) =>
  `cursor://anysphere.cursor-deeplink/mcp/install?name=camelrun&config=${encodeURIComponent(btoa(JSON.stringify({ url })))}`;

/**
 * Hand it to your AI: connect camelRun, paste one prompt, and come back to the result. One step is open at a
 * time. Under them sits the status card, the page's anchor: it watches the account's agents (not the connection),
 * says when their agent arrives and follows its first run, then turns into the result where it sits.
 */
export function Handoff({ tool, onboarding, onRan }: { tool: CodingTool | ChatTool; onboarding: ReturnType<typeof useOnboarding>; onRan?: () => void }) {
  const chat = isChatTool(tool);
  const name = tool === "other" ? "your AI" : toolName(tool);
  const Name = tool === "other" ? "Your AI" : name;
  const app = chat ? APP_URL[tool] : undefined;
  const url = mcpUrl();
  const state = useGetStarted();
  const handoff = state.handoff?.tool === tool ? state.handoff : undefined;
  const canConnect = tool !== "chatgpt" || handoff?.plan === "business";

  const funding = useFunding();
  useEffect(() => {
    if (readGetStarted().handoff?.tool === tool) return;
    writeGetStarted(current => ({ ...current, handoff: { tool, known: [], open: 1 } }));
  }, [tool]);

  function begin(change: Partial<HandoffState>) {
    const current = readGetStarted().handoff;
    if (current?.tool !== tool) return;
    if (!current.since || Date.now() >= (current.restartedAt ?? current.since) + WATCH_LIMIT) {
      change.restartedAt = undefined;
      change.since = Date.now();
      change.known = (onboarding.agentList ?? []).map(row => row.id);
    }
    updateHandoff(change);
  }
  const watch = useArrival(canConnect ? handoff : undefined, toolId(tool), updateHandoff, () => readGetStarted().handoff);
  const session = handoff?.agentId;
  const detail = useRead(getSession, session ?? "", {}, !!session);
  const agent = detail.data;
  const asked = handoff?.asked ?? [];
  const { runs, first: earliest, error } = useAgentRuns(session,
    handoff?.runId ? [handoff.runId, ...asked.map(q => q.runId)] : [], 0, toolId(tool));
  const first = handoff?.runId ? runs[handoff.runId] : earliest;
  useEffect(() => {
    if (first && !handoff?.runId && readGetStarted().handoff?.agentId === first.sessionId) {
      updateHandoff({ runId: first.id });
    }
  }, [first, handoff?.runId]);
  const done = first?.status === "completed";
  useWhenDone(done, onRan);

  // The tab says how it's going, so it's noticed from the other app.
  usePageName(done ? "First run finished" : first?.status === "running" ? `${agent?.key ?? "Your agent"} is running` : undefined);

  // Back from the other app after copying the prompt, both steps are done and closed: the status card is what matters.
  useEffect(() => {
    const current = readGetStarted().handoff;
    if (current?.tool === tool && current.copiedAt && current.open !== 0) {
      updateHandoff({ open: 0 });
    }
    // Only on arrival.
  }, [tool]);
  const open = handoff?.open ? [String(canConnect ? handoff.open : 1)] : [];
  useScreen(done && agent ? "setup_done" : "handoff", toolId(tool));
  useOpenStep(handoff?.agentId || !open.length ? undefined : open[0] === "1" ? "connect" : "prompt");
  const connector = chat ? CHAT_CONNECT[tool] : undefined;
  const coding = chat ? undefined : connectFor(tool, url);

  function buildAnother() {
    if (!handoff?.agentId) return;
    writeGetStarted(current => ({ ...current, handoff: { tool, plan: handoff.plan, known: [], open: 2 } }));
    scrollTo({ top: 0 });
  }

  return (
    <>
      {done && agent ? (
        <FinishBand name={agent.key} />
      ) : (
        <ScreenHeader back={{ step: "where", label: "Back" }} title={`Hand it to ${name}`}>
          {chat
            ? `${Name} suggests agents for your work and builds the one you pick in your camelRun account. It runs on its own computer in the cloud, so it keeps working after you close the chat.`
            : `${name} looks at your project and builds the agent you pick in your camelRun account. It runs on its own computer in the cloud, so it keeps working after you close ${name}.`}
        </ScreenHeader>
      )}

      {!handoff?.agentId && (
        <Accordion
          value={open}
          onValueChange={value => {
            if (value[0]) trackOnboarding({ type: "step_open", step: value[0] === "1" ? "connect" : "prompt", option: "user" });
            updateHandoff({ open: value[0] ? (Number(value[0]) as 1 | 2) : 0 });
          }}
          className="bg-card border"
        >
          <AccordionItem value="1" className="px-4 sm:px-5">
            <StepTrigger
              n={1}
              title={`Connect camelRun to ${name}`}
              line={chat ? "Add it as a connector, then sign in." : tool === "cursor" ? "One click, then sign in." : "One command in your terminal, then sign in."}
              state={handoff?.open === 2 || handoff?.copiedAt ? "done" : "current"}
            />
            <AccordionContent className="flex flex-col gap-3.5 sm:pl-[38px]">
              <Trust>
                This lets {name} create and run agents in your camelRun account.{" "}
                {coding
                  ? <>It can&apos;t see your computer, and {coding.remove}.</>
                  : `camelRun sees only what ${name} sends it, and you can remove it in the same settings.`}
              </Trust>
              {tool === "chatgpt" && (
                <div className="flex flex-col gap-2">
                  <p className="text-[13px]/5">Which ChatGPT plan are you on?</p>
                  <div className="flex flex-wrap gap-2">
                    {CHATGPT_PLANS.map(({ id, label }) => (
                      <Button
                        key={id}
                        size="sm"
                        variant={handoff?.plan === id ? "default" : "outline"}
                        aria-pressed={handoff?.plan === id}
                        onClick={() => {
                          trackOnboarding({ type: "choice", question: "chatgpt_plan", option: id });
                          updateHandoff(id === "personal" ? { plan: id, copiedAt: undefined, since: undefined, restartedAt: undefined, retryAt: undefined, known: [] } : { plan: id });
                        }}
                      >
                        {label}
                      </Button>
                    ))}
                  </div>
                  {!handoff?.plan && (
                    <p className="text-muted-foreground text-xs/4">Not sure? ChatGPT shows your plan under your name, bottom left.</p>
                  )}
                </div>
              )}
              {tool === "chatgpt" && handoff?.plan === "personal" && (
                <>
                  <p className="text-[13px]/5 text-pretty">
                    ChatGPT doesn&apos;t let these plans add camelRun yet. You can still build your first agent here:
                    paste your website or say what you want, and camelRun builds it.
                  </p>
                  <div className="pt-1">
                    <Button onClick={() => doItHere(tool)}>Do it here</Button>
                  </div>
                </>
              )}
              {connector && canConnect && (
                <>
                  {connector.note && <p className="text-[13px]/5 text-pretty">{connector.note}</p>}
                  <ol className="grid list-decimal gap-2 pl-5 text-[13px]/5 text-pretty">
                    {connector.steps.map(step => (
                      <li key={step.text}>
                        {step.text}
                        {step.address && <div className="mt-2"><CommandBox parts={[url]} label="Copy address" /></div>}
                      </li>
                    ))}
                  </ol>
                </>
              )}
              {coding?.command && <CommandBox parts={coding.command} lines={coding.lines} />}
              {tool === "cursor" && (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                  <Button render={<a href={cursorInstall(url)} />}>Add camelRun to Cursor</Button>
                  <span className="text-muted-foreground flex min-w-0 items-center gap-1 text-[13px]/5">
                    Or add this URL as an MCP server:
                    <code className={cn(MONO, "text-foreground")}>{url}</code>
                    <CopyLabelButton value={url} label="Copy" />
                  </span>
                </div>
              )}
              {coding && <p className="text-[13px]/5 text-pretty">{coding.after}</p>}
              {canConnect && (
                <div className="pt-1">
                  <Button variant="outline" onClick={() => {
                    trackOnboarding({ type: "action", action: "connected_clicked", option: toolId(tool) });
                    trackOnboarding({ type: "step_open", step: "prompt", option: "next" });
                    if (chat) begin({ open: 2 });
                    else updateHandoff({ open: 2 });
                  }}>I&apos;ve connected it</Button>
                </div>
              )}
            </AccordionContent>
          </AccordionItem>

          <AccordionItem value="2" disabled={!canConnect} className="px-4 sm:px-5">
            <StepTrigger
              n={2}
              title={`Paste this into ${name}`}
              line={tool === "chatgpt" ? "One prompt, in a new chat."
                : chat ? "One prompt, in a chat about your work or a new one." : `One prompt, as your next message in ${name}.`}
              state={!canConnect ? "later" : handoff?.copiedAt ? "done" : handoff?.open === 2 ? "current" : "later"}
            />
            <AccordionContent className="flex flex-col gap-3.5 sm:pl-[38px]">
              {!chat && <p className="text-[13px]/5 text-pretty">Open the session where you already work and paste this as your next message.</p>}
              <PromptCard
                name={Name}
                prompt={chat ? CHAT_PROMPT : CODING_PROMPT}
                lines={chat ? [
                  "Suggest three agents from what it knows about your work, or first ask you one question.",
                  "Wait for your pick.",
                  "Ask you before setting up any login or key.",
                  "Build it in your camelRun account and run it once.",
                ] : [
                  "Look around your project first, and ask you nothing yet.",
                  "Suggest three agents for it and star one. At least one needs no keys.",
                  "Wait for your pick. If it needs a key, ask you for it. It never reads one from your files.",
                  "Build it in your camelRun account and run it once.",
                ]}
                onCopy={() => {
                  trackOnboarding({ type: "action", action: "prompt_copied", option: toolId(tool) });
                  begin({ copiedAt: Date.now() });
                }}
                extra={app && (
                  <Button variant="outline" render={<a href={app} onClick={() => openAI(tool)} target="_blank" rel="noreferrer" />}>
                    Open {name}
                    <ArrowUpRight aria-hidden="true" data-icon="inline-end" />
                    <span className="sr-only"> (opens in a new tab)</span>
                  </Button>
                )}
                hint={tool === "chatgpt" && (
                  <>In a new chat, type <span className="font-medium">@camelRun</span> and choose it, then paste the prompt.</>
                )}
              />
              {!chat && (
                <Trust>
                  Only what {name} sends leaves your machine. If the agent needs a key, {name} asks you for it by name, and a
                  read-only token for one repo is enough. The agent never sees the key itself; camelRun adds it only when
                  calling the sites you allow.
                </Trust>
              )}
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      )}

      <ErrorAlert error={detail.error ?? error} />
      {handoff?.since && !first && <CreditNotice />}
      {handoff?.agentId ? (
        <AgentRunCard
          title={<span className="font-mono text-[15px]">{agent?.key ?? "Your agent"}</span>}
          line={`In your camelRun account, made from ${name}`}
          task={first?.prompt}
          run={first}
          starting="Waiting for its first run…"
          extra={<KeysLine names={(agent?.credentials ?? []).map(item => item.credential).filter((name): name is string => !!name)} />}
          savedAgent
          slug={agent?.agent}
        >
          <Conversation session={handoff.agentId}
            name={agent?.key ?? "your agent"}
            asked={asked}
            runs={runs}
            onAsk={async prompt => {
              const { runId } = await submit(funding, "ask", { id: handoff.agentId! }, prompt, { value: prompt, session: handoff.agentId! });
              if (readGetStarted().handoff?.agentId === handoff.agentId) updateHandoff({ asked: [...asked, { runId, prompt }] });
            }}
          />
        </AgentRunCard>
      ) : (
        handoff && <Waiting tool={tool} name={Name} chat={chat} app={app} since={handoff.copiedAt} {...watch} />
      )}

      {done && handoff?.agentId && agent && (chat ? (
        <EndRow
          link={<DevLink agentKey={agent.key} />}
          secondary={<Button variant="outline" onClick={buildAnother}>Build another</Button>}
          primary={<OpenAgent agentId={handoff.agentId} slug={agent.agent} variant="default" />}
        />
      ) : (
        <EndRow
          secondary={<OpenAgent agentId={handoff.agentId} slug={agent.agent} />}
          primary={<Button onClick={() => goToCode(agent.key)}>Call it from code</Button>}
        >
          {agent.key} stays in your camelRun account with its files and memory. Ask it again here or from {name}, or call
          it from your code.
        </EndRow>
      ))}
    </>
  );
}

/** A line about what's shared and what isn't, set off by a shield. */
function Trust({ children }: { children: ReactNode }) {
  return (
    <p className="flex items-start gap-2.5 text-[13px]/5 text-pretty">
      <ShieldCheck aria-hidden="true" className="text-muted-foreground mt-0.5 size-4 shrink-0" />
      <span>{children}</span>
    </p>
  );
}

interface CredentialRow {
  key: string;
  envName?: string;
  allowedHosts?: string[];
}

/** The keys it uses, quietly, with where camelRun adds each one and the way to remove them. */
function KeysLine({ names }: { names: string[] }) {
  const list = useApi<{ credentials: CredentialRow[] }>(names.length ? "/v2/credentials" : undefined);
  if (!names.length) return null;
  return (
    <p className="text-muted-foreground flex items-start gap-2.5 border-t px-4 py-2.5 text-[13px]/5 sm:px-5">
      <KeyRound aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <span className="min-w-0">
        Uses{" "}
        {names.map((key, at) => {
          const hosts = list.data?.credentials.find(item => item.key === key)?.allowedHosts ?? [];
          return (
            <span key={key}>
              {at > 0 && ", "}
              <code className={cn(MONO, "text-foreground")}>{key}</code>
              {hosts.length > 0 && <>, added only on calls to <span className={MONO}>{hosts.join(", ")}</span></>}
            </span>
          );
        })}
        <span aria-hidden="true"> · </span>
        <Link to="integrations/credentials" className={LINK}>Remove</Link>
      </span>
    </p>
  );
}

/** Count from the copy, then offer a way back to the chat or a way to build here. */
function Waiting({ tool, name, chat, app, since, expired, restart }: {
  tool: Tool; name: string; chat: boolean; app?: string; since?: number; expired: boolean; restart: () => void;
}) {
  const now = useNow(!!since && !expired, 1_000);
  const waited = since ? Math.max(0, now - since) : 0;
  const quiet = expired || waited >= QUIET_MS;
  const openWebsite = () => doItHere(tool);
  return (
    // Once the prompt's been copied, this is what the page is about: it takes the ink edge.
    <section aria-label="Your agent" className={cn("bg-card border transition-colors", since && "border-foreground")}>
      <div role="status" aria-live="polite" className="flex items-start gap-4 px-4 py-4 sm:px-5">
        {expired ? (
          <>
            <div className="min-w-0 flex-1">
              <h2 className="flex items-center gap-2.5 text-[15px]/[22px] font-semibold">
                <Dot tone="idle" />
                Stopped checking
              </h2>
              <p className="text-muted-foreground mt-0.5 pl-4 text-[13px]/5 text-pretty">Paused after 30 minutes.</p>
            </div>
            <button type="button" className={cn(LINK, "shrink-0 text-[13px]/5")} onClick={restart}>Check again</button>
          </>
        ) : since ? (
          <>
            <div className="min-w-0 flex-1">
              <h2 className="flex items-center gap-2.5 text-[15px]/[22px] font-semibold">
                <Dot tone="live" />
                Waiting for your agent…
              </h2>
              <p className="text-muted-foreground mt-0.5 pl-4 text-[13px]/5 text-pretty">
                {name} {chat ? "suggests" : "looks around, suggests"} three agents and waits for your pick. Once it builds one, it appears here.
              </p>
            </div>
            <span className="text-muted-foreground shrink-0 text-[13px]/5 tabular-nums">{formatElapsed(waited)}</span>
          </>
        ) : (
          <p className="text-muted-foreground text-[13px]/5">Your agent will show up here, with its first result.</p>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5 border-t px-4 py-3 sm:px-5">
        {quiet ? (
          <>
            <p className="min-w-0 flex-1 text-[13px]/5 text-pretty">
              Nothing yet? {name} may be waiting for your pick.
            </p>
            {app ? (
              <>
                <Button render={<a href={app} onClick={() => openAI(tool)} target="_blank" rel="noreferrer" />}>Back to {name}</Button>
                <button type="button" className={cn(LINK, "text-[13px]/5")} onClick={openWebsite}>Do it here instead</button>
              </>
            ) : (
              <Button variant="outline" onClick={openWebsite}>Do it here instead</Button>
            )}
          </>
        ) : (
          <p className="text-muted-foreground text-[13px]/5">
            {chat ? "Can't add a connector?" : "Rather not connect anything?"}{" "}
            <button type="button" className={LINK} onClick={openWebsite}>Do it here instead</button>
          </p>
        )}
      </div>
    </section>
  );
}
