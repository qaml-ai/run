import { Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowRight, ChevronRight } from "lucide-react";
import { AiLogo } from "@/components/ai-logos";
import { SetupBand } from "@/components/brand";
import { DocsLink } from "@/components/info-tip";
import { type Billing } from "@/lib/api";
import { AI_TOOLS, isChatTool, isCodingTool, readGetStarted, stepFrom, useGetStarted, writeGetStarted, type StepId } from "@/lib/get-started";
import { skipSetup, startFrom, type useOnboarding } from "@/lib/onboarding";
import { endOnboardingVisit, trackOnboarding, flushOnboardingEvents } from "@/lib/onboarding-events";
import { navigate, useSearch } from "@/lib/router";
import { cn, lazyNamed } from "@/lib/utils";
import { chosePath, toolId, useScreen } from "./start/tracking";
import { FundingProvider } from "./start/funding";
import { goTo, QUIET_LINK, ScreenHeader } from "./start/parts";

// Each path is its own chunk, loaded when someone takes it (and warmed while they choose).
const loadHandoff = () => import("./start/handoff");
const loadWebsite = () => import("./start/website");
const loadDemo = () => import("./start/demo");
const loadCode = () => import("./start/code");
const Handoff = lazyNamed(loadHandoff, "Handoff");
const FromWebsite = lazyNamed(loadWebsite, "FromWebsite");
const Demo = lazyNamed(loadDemo, "Demo");
const CodeSteps = lazyNamed(loadCode, "CodeSteps");

/**
 * Get started: one important piece of work in camelRun, quickly. Two doors: build my first agent, or a demo on my
 * website. Where they use AI today picks the path: hand it to their AI or start from their website.
 * `?step=` names the screen, so Back goes back a screen. Without it, the last screen opens.
 */
export function GetStartedPage({ billing, onboarding, reloadBilling, admin = true }: {
  admin?: boolean;
  billing?: Billing;
  onboarding: ReturnType<typeof useOnboarding>;
  /** Reads the credit again once a run has settled. */
  reloadBilling?: () => unknown;
}) {
  const [entry] = useState(() => startFrom(location.search) ? "start_code" : location.pathname === "/console/" ? "home" : "start");
  // Home shows this page at /console/; its own address is /console/start.
  useEffect(() => {
    if (location.pathname !== "/console/") return;
    history.replaceState(history.state, "", `/console/start${location.search}`);
    dispatchEvent(new PopStateEvent("popstate"));
  }, []);

  const search = useSearch();
  const state = useGetStarted();
  const step: StepId = startFrom(search) ?? stepFrom(search) ?? state.step ?? "first";
  useEffect(() => {
    if (readGetStarted().step !== step) writeGetStarted(current => ({ ...current, step }));
  }, [step]);

  const viewed = useRef(false);
  const ensureView = useCallback(() => {
    viewed.current ||= trackOnboarding({ type: "view", screen: "get_started", option: entry });
    return viewed.current;
  }, [entry]);
  const mounted = useRef(false);
  const left = useRef(false);
  useEffect(() => {
    mounted.current = true;
    function leave(option: "close" | "navigate") {
      // Both StrictMode cleanups can be queued if navigation happens in the first tick.
      if (left.current) return;
      left.current = true;
      if (ensureView()) trackOnboarding({ type: "action", action: "leave", option });
      endOnboardingVisit();
    }
    const close = (event: PageTransitionEvent) => {
      // A page in the back/forward cache can resume the same visit.
      if (!event.persisted) leave("close");
    };
    // Queue the close before the helper's pagehide flush, even if it was installed by the shell.
    window.addEventListener("pagehide", close, true);
    return () => {
      window.removeEventListener("pagehide", close, true);
      mounted.current = false;
      // StrictMode immediately remounts effects in development.
      queueMicrotask(() => {
        if (!mounted.current) leave("navigate");
      });
    };
  }, [ensureView]);
  function skip() {
    ensureView();
    trackOnboarding({ type: "action", action: "skip" });
    flushOnboardingEvents();
    skipSetup();
    navigate("");
  }
  const onRan = () => void onboarding.reload();
  let screen: ReactNode;
  if (step === "first") screen = <FirstScreen skip={skip} />;
  else if (step === "where") screen = <WhereScreen />;
  else if (isCodingTool(step) || isChatTool(step)) {
    // "Build another" starts a new watch with its own run stream and follow-ups.
    screen = <Handoff key={step} tool={step} onboarding={onboarding} onRan={onRan} />;
  } else if (step === "website") screen = <FromWebsite onRan={onRan} />;
  else if (step === "demo") screen = <Demo />;
  else screen = <CodeSteps key={search} billing={billing} onboarding={onboarding} />;

  return (
    // Keyed by screen, so each one starts at its own top and fades in.
    <div key={step} className="animate-in fade-in flex flex-col gap-6 duration-200 motion-reduce:animate-none">
      <FundingProvider billing={billing} admin={admin} reload={reloadBilling}>
        <Visit ensureView={ensureView} />
        <Suspense fallback={null}>{screen}</Suspense>
      </FundingProvider>
    </div>
  );
}

// Before any screen's passive effects, after the shell has set progress in its layout effect.
function Visit({ ensureView }: { ensureView: () => boolean }) {
  useEffect(() => { ensureView(); }, [ensureView]);
  return null;
}

// ---- 1. Two doors

function FirstScreen({ skip }: { skip: () => void }) {
  useScreen("first");
  function choose(build: boolean) {
    chosePath();
    trackOnboarding({ type: "choice", question: "first_choice", option: build ? "build" : "demo" });
    goTo(build ? "where" : "demo");
  }
  return (
    <>
      <SetupBand eyebrow="GET STARTED" title="Let's get your first agent working">
        camelRun runs AI agents in the cloud, each with its own computer, web access and files.
      </SetupBand>
      <div className="grid gap-3 sm:grid-cols-2">
        <Door
          primary
          title="Build my first agent"
          onClick={() => choose(true)}
        >
          Set one up for your own work, with help from the AI you already use.
        </Door>
        <Door title="Show me a demo" onClick={() => choose(false)}>
          Skip building for now. Paste any website and watch an agent find what a visitor could trip on.
        </Door>
      </div>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <button
          type="button"
          className={QUIET_LINK}
          onClick={skip}
        >
          Skip setup
        </button>
        <DocsLink page="quickstart" className="ml-auto" />
      </div>
    </>
  );
}

/** One of the two doors: the whole card is the button. The main one is ink. */
function Door({ title, children, primary = false, onClick }: { title: string; children: ReactNode; primary?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onPointerEnter={() => !primary && void loadDemo()}
      onFocus={() => !primary && void loadDemo()}
      onClick={onClick}
      className={cn(
        "group/door focus-visible:ring-ring relative flex cursor-pointer flex-col justify-between gap-5 border p-5 sm:min-h-32 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        primary
          ? "bg-primary text-primary-foreground border-primary hover:bg-primary/88"
          : "bg-card hover:border-border-strong hover:bg-muted/40",
      )}
    >
      <span className="flex flex-col gap-1.5">
        <span className="pr-6 text-[15px]/[22px] font-semibold sm:pr-0">{title}</span>
        <span className={cn("text-[13px]/5 text-pretty", primary ? "text-primary-foreground/70" : "text-muted-foreground")}>{children}</span>
      </span>
      <ArrowRight
        aria-hidden="true"
        className={cn(
          "size-4 self-end max-sm:absolute max-sm:top-[23px] max-sm:right-5 transition-transform duration-150 group-hover/door:translate-x-0.5 motion-reduce:transition-none",
          primary ? "text-primary-foreground" : "text-muted-foreground group-hover/door:text-foreground",
        )}
      />
    </button>
  );
}

// ---- 2. Where do you use AI today?

function WhereScreen() {
  useScreen("where");
  const tiles = AI_TOOLS.filter(tool => tool.id !== "none");
  const none = AI_TOOLS.find(tool => tool.id === "none")!;
  return (
    <>
      <ScreenHeader back={{ step: "first", label: "Back" }} title="Where do you use AI today?">
        Tap the one you use most.
      </ScreenHeader>
      <div className="grid gap-2 sm:grid-cols-3">
        {tiles.map(tool => <ToolTile key={tool.id} tool={tool} />)}
        <ToolTile tool={none} className="sm:col-span-3" />
      </div>
      <p className="text-muted-foreground mt-2 text-[13px]/5">
        Just want an API key?{" "}
        <button type="button" className={cn(QUIET_LINK, "text-foreground")} onPointerEnter={() => void loadCode()} onFocus={() => void loadCode()} onClick={() => goTo("code")}>Skip to code</button>
      </p>
    </>
  );
}

function ToolTile({ tool, className }: { tool: (typeof AI_TOOLS)[number]; className?: string }) {
  return (
    <button
      type="button"
      onPointerEnter={() => void (tool.id === "none" ? loadWebsite() : loadHandoff())}
      onFocus={() => void (tool.id === "none" ? loadWebsite() : loadHandoff())}
      onClick={() => {
        trackOnboarding({ type: "choice", question: "where_ai", option: tool.id === "none" ? "none" : toolId(tool.id) });
        goTo(tool.step);
      }}
      className={cn(
        "group/tile bg-card hover:border-border-strong hover:bg-muted/40 focus-visible:ring-ring flex h-14 cursor-pointer items-center gap-3 border px-4 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        className,
      )}
    >
      <AiLogo tool={tool.id} className={cn(tool.id === "none" || tool.id === "other" ? "text-muted-foreground" : "text-foreground")} />
      <span className="min-w-0 flex-1 text-sm/5 font-medium">{tool.name}</span>
      {tool.id === "none" && <span className="text-muted-foreground text-[13px]/5 max-sm:hidden">We&apos;ll start from your website</span>}
      <ChevronRight
        aria-hidden="true"
        className="text-muted-foreground size-4 shrink-0 opacity-0 transition-[opacity,transform] duration-150 group-hover/tile:translate-x-0.5 group-hover/tile:opacity-100 group-focus-visible/tile:opacity-100 motion-reduce:transition-none"
      />
    </button>
  );
}
