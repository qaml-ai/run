import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Check } from "lucide-react";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Skeleton } from "@/components/ui/skeleton";
import { SetupBand } from "@/components/brand";
import { ErrorAlert } from "@/components/common";
import { DocsLink } from "@/components/info-tip";
import { onStarterCredit, STARTER_MODEL } from "@/components/billing-banner";
import { AGENT_IS, AGENT_PATTERNS_SHORT } from "@/lib/agents";
import { type AgentSummary, type Billing } from "@/lib/api";
import { type DocsPage } from "@/lib/docs";
import { codeAgent, FIRST_AGENT_KEY, skipSetup, startFrom, usePoll, userTokens, type useOnboarding } from "@/lib/onboarding";
import { flushOnboardingEvents, trackOnboarding } from "@/lib/onboarding-events";
import { usePreview } from "@/lib/preview";
import { Link, navigate } from "@/lib/router";
import { cn } from "@/lib/utils";
import { CallFromCode, CreateKey, Playground, RunResult, usePlayground, type CodeTab } from "./start-code";

type StepId = "try" | "key" | "code";
const ORDER: StepId[] = ["try", "key", "code"];
/**
 * The band's sentences on what an agent is, in the console's one wording (`lib/agents.ts`), the patterns in their short
 * form so the band stays two lines.
 */
const AGENT_LINE = `${AGENT_IS} ${AGENT_PATTERNS_SHORT}`;
const SESSION_LINE = "An agent is a model with your instructions and tools. Each session is one conversation with it, with its own memory and files.";
/** While step 3 is open and waiting, its steps refresh this often. */
const WAIT_POLL_MS = 3_000;

/**
 * Get started: one task list from "I just signed up" to "my code called an agent". A compact band, then three steps
 * as an accordion with only the current one open. When the code step finishes in this browser session, the page turns
 * into "Your agent is live": what the code ran and three ways on. Any other time a finished account opens the guide,
 * the band says "You're set up" above the three steps, done.
 */
export function GetStartedPage({ billing, onboarding, reloadBilling }: {
  billing?: Billing;
  onboarding: ReturnType<typeof useOnboarding>;
  /** Reads the credit again (the sidebar's and the playground's cost line), once a playground run has settled. */
  reloadBilling?: () => unknown;
}) {
  const preview = usePreview();
  // Home shows this page at /console/; its own address is /console/start (?start=code opens step 3).
  const [entry] = useState(() => startFrom(location.search) ? "start_code" : location.pathname === "/console/" ? "home" : "start");
  useEffect(() => {
    if (location.pathname !== "/console/") return;
    history.replaceState(history.state, "", `/console/start${location.search}`);
    dispatchEvent(new PopStateEvent("popstate"));
  }, []);

  const [apiKey, setApiKey] = useState<string>();
  const [codeTab, setCodeTab] = useState<CodeTab>("curl");
  const steps = onboarding.code;
  const done: Record<StepId, boolean> = {
    try: steps[0].done,
    key: !!apiKey || steps[1].done,
    code: steps[2].done,
  };
  const ready = onboarding.loaded || onboarding.failed;
  const current = ORDER.find(id => !done[id]);
  const finished = onboarding.loaded && !current;
  const agent = codeAgent(onboarding.agentList);
  // The console's own sign-in key isn't one of the account's keys.
  const tokenCount = userTokens(onboarding.tokenList).length;
  // The code step finished while this browser session watched it wait, so that run came from the snippet.
  const live = !!onboarding.live;
  const fromCode = live || agent?.key === FIRST_AGENT_KEY;
  const reload = () => void onboarding.reload();
  const chat = usePlayground({ agents: onboarding.agentList, billing, onRan: reload, onSettled: () => void reloadBilling?.() });

  // Only the current step is open at first (step 3 for ?start=code, none once all are done); people can open any step.
  const [open, setOpen] = useState<string[]>();
  const viewed = useRef(false);
  const opened = useRef(false);
  const viewedDone = useRef(false);
  const ensureView = useCallback(() => {
    viewed.current ||= trackOnboarding({ type: "view", screen: "get_started", option: entry });
    return viewed.current;
  }, [entry]);
  useEffect(() => {
    if (!ready || opened.current) return;
    opened.current = true;
    ensureView();
    const initial = startFrom(location.search) ? "code" : current;
    if (initial && !(finished && live)) trackOnboarding({ type: "step_open", step: initial, option: "auto" });
    setOpen(initial ? [initial] : []);
  }, [ready, ensureView, current, finished, live]);
  useEffect(() => {
    if (finished && live && !viewedDone.current) {
      viewedDone.current = true;
      trackOnboarding({ type: "view", screen: "setup_done" });
    }
  }, [finished, live]);

  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    let closed = false;
    const close = (event: PageTransitionEvent) => {
      // A page in the back/forward cache can resume the same visit.
      if (event.persisted || closed) return;
      closed = true;
      if (ensureView()) trackOnboarding({ type: "action", action: "leave", option: "close" });
      flushOnboardingEvents();
    };
    // Queue the close before the helper's pagehide flush, even if it was installed by the shell.
    window.addEventListener("pagehide", close, true);
    return () => {
      window.removeEventListener("pagehide", close, true);
      mounted.current = false;
      // StrictMode immediately remounts effects in development.
      queueMicrotask(() => {
        if (mounted.current || closed) return;
        if (ensureView()) trackOnboarding({ type: "action", action: "leave", option: "navigate" });
      });
    };
  }, [ensureView]);
  const openSteps = (ids: string[], option: "user" | "next") => {
    for (const step of ids) {
      if (!open?.includes(step)) trackOnboarding({ type: "step_open", step, option });
    }
    setOpen(ids);
  };
  const goTo = (id: StepId) => openSteps([id], "next");
  // Step 3 waits on agents and usage only: the key step is done or doesn't matter to it.
  usePoll(
    () => Promise.all([onboarding.agents.reload(), onboarding.usage.reload()]),
    WAIT_POLL_MS,
    !!open?.includes("code") && !done.code,
  );

  // The code's first run was charged when step 3 went from waiting to done: read the credit again (the sidebar's figure
  // would otherwise wait for its next poll).
  const waited = useRef(false);
  useEffect(() => {
    if (!onboarding.loaded) return;
    if (!done.code) waited.current = true;
    else if (waited.current) {
      waited.current = false;
      void reloadBilling?.();
    }
  }, [onboarding.loaded, done.code, reloadBilling]);

  if (finished && live) return <SetupDone agent={agent} />;

  const index = current ? ORDER.indexOf(current) + 1 : undefined;
  const loadError = onboarding.tokens.error ?? onboarding.agents.error ?? onboarding.usage.error;
  const keyLine = apiKey
    ? "You created a key named Quickstart."
    : tokenCount === 0 && done.code
      ? "Not needed — connected over MCP."
      : `You have ${tokenCount} API key${tokenCount === 1 ? "" : "s"}.`;

  const items: { id: StepId; title: string; todo: ReactNode; summary: ReactNode; body: ReactNode }[] = [
    {
      id: "try",
      title: "Talk to an agent",
      todo: billing && onStarterCredit(billing)
        ? <>Send it a message. It runs on <span className="font-mono">{billing.starterCreditModel ?? STARTER_MODEL}</span>, paid from your starter credit.</>
        : "Send it a message. No code or setup needed.",
      summary: <>You talked to an agent{preview && " in a session"} called <span className="font-mono">playground</span>.</>,
      body: <Playground chat={chat} billing={billing} onContinue={() => goTo(done.key ? "code" : "key")} />,
    },
    {
      id: "key",
      title: "Create an API key",
      todo: "Your code sends this key with every request. You'll see it once.",
      summary: keyLine,
      body: (
        <CreateKey
          count={tokenCount}
          created={apiKey}
          onCreated={token => {
            setApiKey(token);
            void onboarding.tokens.reload();
          }}
          onContinue={() => goTo("code")}
          onUseMcp={() => { setCodeTab("mcp"); goTo("code"); }}
        />
      ),
    },
    {
      id: "code",
      title: "Call an agent from code or MCP",
      todo: "Run a few lines from your terminal, or connect Claude Code or Codex over MCP.",
      summary: !agent
        ? "Your code ran an agent."
        : fromCode
          ? <>Your code ran <span className="font-mono">{agent.key}</span>.</>
          : <>{preview ? "The latest run was in the session" : "Your agents have run, most recently"} <span className="font-mono">{agent.key}</span>.</>,
      body: (
        <CallFromCode
          apiKey={apiKey} hasKeys={tokenCount > 0} done={done.code} agent={agent} fromCode={fromCode} billing={billing}
          tab={codeTab} onTabChange={setCodeTab}
        />
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      {finished ? (
        // CamelCool has no apostrophe of its own, so "You're set up" is the eyebrow, as on "Your agent is live".
        <SetupBand eyebrow="YOU'RE SET UP" title="Every step is done">
          Open a step to go through it again.
        </SetupBand>
      ) : (
        <SetupBand eyebrow={index ? `GET STARTED · STEP ${index} OF 3` : "GET STARTED"} title="Run your first agent">
          {preview ? SESSION_LINE : AGENT_LINE}
        </SetupBand>
      )}

      {onboarding.failed && <ErrorAlert error={loadError} title="Your progress didn't load" className="mb-0" />}

      {!ready ? (
        <div className="bg-card flex flex-col divide-y border" aria-busy="true">
          {ORDER.map(id => (
            <div key={id} className="flex items-start gap-3.5 px-4 py-4 sm:px-5">
              <Skeleton className="size-6" />
              <div className="flex flex-1 flex-col gap-2 pt-0.5">
                <Skeleton className="h-4 w-48" />
                <Skeleton className="h-3.5 w-72 max-w-full" />
              </div>
            </div>
          ))}
        </div>
      ) : (
        <Accordion value={open ?? []} onValueChange={value => openSteps(value as string[], "user")} className="bg-card border">
          {items.map((item, at) => {
            const state = done[item.id] ? "done" : item.id === current ? "current" : "later";
            return (
              <AccordionItem key={item.id} value={item.id} className="px-4 sm:px-5">
                <AccordionTrigger className="py-4">
                  <StepHeading n={at + 1} title={item.title} state={state} line={state === "done" ? item.summary : item.todo} />
                </AccordionTrigger>
                <AccordionContent className="pb-5 sm:pl-[38px]">{item.body}</AccordionContent>
              </AccordionItem>
            );
          })}
        </Accordion>
      )}

      <div className="mt-2 flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        {!finished && (
          <button
            type="button"
            className="text-muted-foreground hover:text-foreground decoration-muted-foreground/40 hover:decoration-foreground focus-visible:ring-ring cursor-pointer text-[13px]/5 font-medium underline underline-offset-4 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            onClick={() => {
              if (ensureView()) trackOnboarding({ type: "action", action: "skip" });
              flushOnboardingEvents();
              skipSetup();
              navigate("");
            }}
          >
            Skip setup
          </button>
        )}
        <DocsLink page="quickstart" className="ml-auto" />
      </div>
    </div>
  );
}

/** A step's row: the numbered box (a check once done), the title, and one line: what to do, or what was done. */
function StepHeading({ n, title, line, state }: { n: number; title: string; line: ReactNode; state: "done" | "current" | "later" }) {
  return (
    <span className="flex min-w-0 flex-1 items-start gap-3.5">
      <span
        aria-hidden="true"
        className={cn(
          "flex size-6 shrink-0 items-center justify-center border font-mono text-xs",
          state === "done" && "border-foreground bg-foreground text-background",
          state === "current" && "border-foreground",
          state === "later" && "text-muted-foreground group-data-panel-open/accordion-trigger:border-foreground group-data-panel-open/accordion-trigger:text-foreground",
        )}
      >
        {state === "done" ? <Check className="size-3.5" /> : n}
      </span>
      <span className="min-w-0">
        <span
          className={cn(
            "block text-[15px]/6 font-semibold",
            state === "later" && "text-muted-foreground group-data-panel-open/accordion-trigger:text-foreground",
          )}
        >
          {title}
          {state === "done" && <span className="sr-only"> (done)</span>}
        </span>
        <span className="text-muted-foreground block text-[13px]/5 font-normal">{line}</span>
      </span>
    </span>
  );
}

/**
 * Where to go once an agent runs from code: three quiet links, each with what it's for. No cards: one action leads.
 * Tools: the console turns on built-ins in the agent's Settings tab; MCP servers and tools that call your own API are
 * set from code (the Settings tab lists them under "Also connected"), so that line names where each kind is added.
 */
const next = (agent?: AgentSummary, preview = false): { id: string; title: string; text: string; to: string; docs?: DocsPage }[] => [
  {
    id: "tools",
    title: "Give it tools",
    text: preview
      ? "web search and other built-ins in its session's settings, or your own API and MCP servers from code"
      : "web search and other built-ins in its Settings, or your own API and MCP servers from code",
    to: agent ? `${preview ? "sessions" : "agents"}/${agent.id}/settings` : "agents",
    docs: "tools",
  },
  { id: "channels", title: "Connect Telegram, Slack or email", text: "people message your agent where they already are", to: "integrations/channels" },
  { id: "overview", title: "Watch it run", text: "what's running, what each run did, and what it cost", to: "overview" },
];

/**
 * The code step finished in this browser session: the band says the agent is live, the result row quotes what the code
 * ran with the page's one primary action, Open agent, and "Next" lists three ways on as plain links.
 */
function SetupDone({ agent }: { agent?: AgentSummary }) {
  const preview = usePreview();
  const nextLink = (option: string) => trackOnboarding({ type: "action", action: "next_link", option });
  return (
    <div className="animate-in fade-in flex flex-col gap-6 duration-150 motion-reduce:animate-none">
      <SetupBand eyebrow="YOU'RE SET UP" title="Your agent is live">
        {preview ? "Its memory and files stay in the session" : "It keeps its memory and files"}, so the next run picks up where this one left off.
      </SetupBand>
      {agent && (
        <div role="status" className="bg-card border px-4 py-4 sm:px-5">
          <RunResult agent={agent} primary onOpen={() => nextLink("open_agent")} />
        </div>
      )}
      <section aria-labelledby="setup-next" className="flex flex-col gap-2">
        <h2 id="setup-next" className="text-muted-foreground text-[13px]/5 font-medium">Next</h2>
        <ul className="flex flex-col gap-2">
          {next(agent, preview).map(item => (
            <li key={item.title} className="text-sm/5 text-pretty">
              <Link
                to={item.to}
                onClick={() => nextLink(item.id)}
                className="text-foreground decoration-foreground/30 hover:decoration-foreground focus-visible:ring-ring font-medium underline underline-offset-4 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
              >
                {item.title}
              </Link>
              <span className="text-muted-foreground">: {item.text}</span>
              {/* The dot stays at the end of the line when the docs link wraps. */}
              {item.docs && <><span aria-hidden="true" className="text-muted-foreground">{" ·"}</span> <DocsLink page={item.docs} className="align-top" /></>}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
