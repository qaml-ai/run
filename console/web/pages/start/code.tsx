import { useEffect, useState } from "react";
import { Accordion, AccordionContent, AccordionItem } from "@/components/ui/accordion";
import { useAgentRuns } from "./live";
import { useRead } from "@/lib/client/request";
import { getSession } from "@/lib/client/sessions";
import { ErrorAlert } from "@/components/common";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import { useArrival, type ArrivalWatch } from "./arrival";
import type { Session } from "@/lib/client/types";
import { AgentRunCard } from "./agent-card";
import { arrived } from "@/lib/setup-jobs";
import { isHelper } from "@/lib/setup-runs";
import { useOpenStep, useScreen } from "./tracking";
import { trackOnboarding } from "@/lib/onboarding-events";
import { CreditNotice } from "./funding";
import { pollWhileVisible, type Billing } from "@/lib/api";
import { startFrom, FIRST_AGENT_KEY, userTokens, type useOnboarding } from "@/lib/onboarding";
import { Link, useSearch } from "@/lib/router";
import { displayName, useGetStarted, writeGetStarted } from "@/lib/get-started";
import { CallFromCode, CreateKey, type CodeTab } from "../start-code";
import { LINK, ScreenHeader, StepTrigger } from "./parts";

type StepId = "key" | "code";
const WAIT_POLL_MS = 3_000;
/** What the code asks an agent Get started built: an answer only it can give, since it remembers. */
const FOLLOW_UP = "Sum up your last run in one sentence.";

/**
 * The key and code steps. From "Just want an API key? Skip to code" they make `my-first-agent`, as today. From "Call it
 * from code" (`&agent=`), the code calls the agent Get started just built, and step 2 waits for that call.
 */
export function CodeSteps({ billing, onboarding }: { billing?: Billing; onboarding: ReturnType<typeof useOnboarding> }) {
  const search = useSearch();
  const requested = new URLSearchParams(search).get("agent");
  const ref = requested ?? FIRST_AGENT_KEY;
  const [opened] = useState(Date.now);
  const [open, setOpen] = useState<string[]>();
  const valid = !!ref && ref !== "." && ref !== ".." && !/[\/\\\x00-\x1f]/.test(ref);
  const lookup = useRead(getSession, ref, {}, valid);
  // The default snippet creates its target on first use. Never substitute that target for a failed deep link.
  const resolved = lookup.data;
  const target = resolved && (resolved.id === ref || resolved.key === ref) && /^[a-zA-Z0-9_-]+$/.test(resolved.id) ? resolved : undefined;
  const callKey = requested !== null ? target?.key || target?.id : undefined;
  const started = useGetStarted();
  const name = callKey ? displayName(started, callKey) : "";
  const [apiKey, setApiKey] = useState<string>();
  const [tab, setTab] = useState<CodeTab>("curl");
  const [mcp, setMcp] = useState<ArrivalWatch & { session?: Session }>();
  function selectTab(next: CodeTab) {
    if (tab === next) return;
    setTab(next);
    setMcp(next === "mcp" ? { since: Date.now(), known: (onboarding.agentList ?? []).map(row => row.id) } : undefined);
  }
  // MCP can choose any key. Keep its trigger snapshot independent of the prompt on the handoff page.
  useArrival(mcp, "code", (change, found) => {
    setMcp(current => current && current.since === mcp?.since
      ? { ...current, ...change, session: found ?? current.session } : current);
  });
  const observed = mcp ? mcp.session : target;
  const tokenCount = userTokens(onboarding.tokenList).length;

  const [watch, setWatch] = useState(false);
  useEffect(() => {
    if (open?.includes("code")) setWatch(true);
  }, [open]);
  // The snippet's PUT can succeed even when its first run is refused.
  useEffect(() => {
    if (watch && !mcp && requested === null && target && target.createdAt >= opened) arrived(target.id, "code");
  }, [watch, mcp, requested, target, opened]);
  // Resume an observed call by id. Never count a pre-existing run on the session as a code call.
  const pinned = started.code && started.code.session === observed?.id ? started.code.run : undefined;
  const { first, error } = useAgentRuns(watch ? observed?.id : undefined, pinned ? [pinned] : [], mcp ? 0 : opened, "code");
  useEffect(() => {
    if (!first) return;
    if (first.status === "failed" || first.status === "cancelled") {
      if (pinned === first.id) writeGetStarted(state => ({ ...state, code: undefined }));
    } else if (!pinned) {
      writeGetStarted(state => ({ ...state, code: { session: first.sessionId, run: first.id } }));
    }
  }, [first?.id, first?.status, pinned]);

  const done: Record<StepId, boolean> = {
    key: !!apiKey || tokenCount > 0,
    code: first?.status === "completed",
  };
  const resolvedTarget = requested === null || !!target;
  const finished = done.code && observed && !isHelper(observed.id);
  useScreen(finished ? "setup_done" : "code", finished ? "code" : undefined);
  useOpenStep(resolvedTarget && open ? open.includes("code") ? "code" : "key" : undefined);
  const ready = onboarding.loaded || onboarding.failed;
  useEffect(() => {
    if (ready && !open) setOpen([startFrom(search) || done.key ? "code" : "key"]);
  }, [ready, open, done.key, search]);
  useEffect(() => {
    if (mcp || requested !== null || target || !open?.includes("code")) return;
    return pollWhileVisible(lookup.reload, WAIT_POLL_MS);
  }, [mcp, requested, target, open, lookup.reload]);

  function show(steps: string[], option: "user" | "next") {
    for (const step of steps) if (!open?.includes(step)) trackOnboarding({ type: "step_open", step, option });
    setOpen(steps);
  }
  if (requested !== null && !target) {
    if (lookup.loading) return <Skeleton className="h-32" />;
    if (lookup.error && lookup.error.status !== 404) return <ErrorAlert error={lookup.error} />;
    return (
      <>
        <ScreenHeader back={{ onClick: () => history.back(), label: "Back" }} title="Call an agent from code" />
        <section className="bg-card flex flex-col gap-4 border p-4 sm:p-5">
          <p className="text-sm/5">We couldn&apos;t find that agent. It may have been deleted.</p>
          <div className="flex flex-wrap items-center gap-4 text-[13px]/5">
            <Button render={<Link to="start" onClick={() => writeGetStarted(state => ({ ...state, step: "first" }))} />}>Back to Get started</Button>
            <Link className={LINK} to="agents">See your agents</Link>
          </div>
        </section>
      </>
    );
  }
  return (
    <>
      <ScreenHeader back={callKey ? { onClick: () => history.back(), label: "Back" } : { step: "where", label: "Back" }} title={callKey ? `Call ${name} from code` : "Call an agent from code"}>
        {callKey
          ? <>Create an API key, then send it a message from your terminal or your app. In code, it&apos;s <code className="text-foreground font-mono text-xs">{callKey}</code>.</>
          : "Create an API key, then run a few lines from your terminal. They make an agent and send it its first message."}
      </ScreenHeader>
      <Accordion value={open ?? []} onValueChange={value => show(value as string[], "user")} className="bg-card border">
        <AccordionItem value="key" className="px-4 sm:px-5">
          <StepTrigger
            n={1}
            title="Create an API key"
            line={done.key ? (apiKey ? "You created a key named Quickstart." : `You have ${tokenCount} API key${tokenCount === 1 ? "" : "s"}.`) : "Your code sends this key with every request. You'll see it once."}
            state={done.key ? "done" : "current"}
          />
          <AccordionContent className="pb-5 sm:pl-[38px]">
            <CreateKey
              count={tokenCount}
              created={apiKey}
              codeStep={2}
              onCreated={token => {
                setApiKey(token);
                void onboarding.tokens.reload();
              }}
              onContinue={() => show(["code"], "next")}
              onUseMcp={() => { selectTab("mcp"); show(["code"], "next"); }}
            />
          </AccordionContent>
        </AccordionItem>
        <AccordionItem value="code" className="px-4 sm:px-5">
          <StepTrigger
            n={2}
            title={callKey ? "Send it a message" : "Call an agent from code or MCP"}
            line={done.code && observed ? <>Your code ran <span className="font-mono">{observed.key}</span>.</> : callKey ? "One request, and it answers from what it already did." : "Run a few lines from your terminal, or connect Claude Code or Codex."}
            state={done.code ? "done" : done.key ? "current" : "later"}
          />
          <AccordionContent className="pb-5 sm:pl-[38px]">
            <ErrorAlert error={error} />
            <CallFromCode
              apiKey={apiKey}
              hasKeys={tokenCount > 0}
              done={done.code}
              agent={observed}
              reply={first?.text}
              notice={!first && <CreditNotice />}
              progress={first && !done.code && (
                <AgentRunCard title={observed!.key || observed!.id} run={first} savedAgent slug={observed?.agent} />
              )}
              billing={billing}
              tab={tab}
              onTabChange={selectTab}
              call={callKey && target ? { id: target.id, key: callKey, prompt: FOLLOW_UP } : undefined}
              keyStep={1}
            />
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </>
  );
}
