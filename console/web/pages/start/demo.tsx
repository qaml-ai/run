import { useState, type FormEvent } from "react";
import { ChevronDown, Loader2 } from "lucide-react";
import { ErrorAlert } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { trackOnboarding } from "@/lib/onboarding-events";
import { useScreen } from "./tracking";
import { useAgentRuns } from "./live";
import { CreditNotice, useFunding, fundingError } from "./funding";
import { cleanSite, readGetStarted, demoAsk, demoInstructions, guideKeyFor, splitOpening, useGetStarted, writeGetStarted, type GetStartedState } from "@/lib/get-started";
import { pagesRead } from "@/lib/work-steps";
import { submit as send } from "./actions";
import { AgentRunCard, Conversation, DevLink, EndRow, OpenAgent, RealAgentLine, working } from "./agent-card";
import { goTo, MONO, ScreenHeader } from "./parts";

type DemoState = NonNullable<GetStartedState["demo"]>;
const save = (change: Partial<DemoState> | undefined) =>
  writeGetStarted(current => ({ ...current, demo: change && current.demo ? { ...current.demo, ...change } : (change as DemoState | undefined) }));

/**
 * The demo: paste a site, and a camelRun agent reads it while its steps appear in plain lines (the real read takes
 * 45–80 seconds). Then it opens the chat: the site in three lines, up to three things a visitor could trip on with both
 * sides quoted and linked, and three visitor questions to tap. It ends on building your own, or calling it from code.
 */
export function Demo() {
  useScreen("demo");
  const funding = useFunding();
  const demo = useGetStarted().demo;
  const { runs, error } = useAgentRuns(demo?.agentId, demo ? [demo.runId, ...demo.asked.map(q => q.runId)] : []);
  const read = demo ? runs[demo.runId] : undefined;
  const done = read?.status === "completed";

  const opening = done ? splitOpening(read.text) : undefined;
  const pages = pagesRead(read?.steps ?? []);

  return (
    <>
      <ScreenHeader back={{ step: "first", label: "Back" }} title="Watch an agent read a website">
        {done && demo
          ? <>It read {demo.site}. Here&apos;s what a visitor could trip on, and questions to try.</>
          : "Paste any website, yours or one you know well. A camelRun agent reads it, shows what a visitor could trip on, then answers questions with links to the pages." + (working(read) ? " It takes about a minute." : "")}
      </ScreenHeader>

      <ErrorAlert error={error} />
      {!demo && <><CreditNotice /><DemoForm /></>}

      {demo && !done && (
        <>
          {working(read) && <RealAgentLine>This is a real camelRun agent at work in your account. It reads up to 40 pages.</RealAgentLine>}
          <AgentRunCard
            title={<>Guide to <span className={MONO}>{demo.site}</span></>}
            line={pages ? `${pages} ${pages === 1 ? "page" : "pages"} read so far` : "Finding its pages"}
            run={read}
            site={demo.site}
            starting="Opening the site…"
            limit={7}
            showReply={false}
            onRetry={async () => {
              // The original focus is part of this guide's instructions.
              const { runId } = await send(funding, "demo", { id: demo.agentId }, demoAsk(demo.site));
              trackOnboarding({ type: "action", action: "demo_started", option: "website" });
              if (readGetStarted().demo?.runId === demo.runId) save({ runId });
            }}
          />
        </>
      )}

      {demo && done && opening && (
        <>
          <AgentRunCard
            title={<>Guide to <span className={MONO}>{demo.site}</span></>}
            line={<><span className={MONO}>{demo.key}</span> · yours to keep</>}
            run={read}
            site={demo.site}
            answer={opening.body}
          >
            <Conversation session={demo.agentId}
              name={demo.key}
              asked={demo.asked}
              runs={runs}
              site={demo.site}
              suggestions={opening.questions}
              placeholder="Ask it what a visitor would…"
              onAsk={async (prompt, source) => {
                const { runId } = await send(funding, "ask", { id: demo.agentId }, prompt, { value: prompt, session: demo.agentId });
                trackOnboarding({ type: "action", action: "demo_question", option: source, value: demo.asked.length + 1 });
                save({ asked: [...demo.asked, { runId, prompt }] });
              }}
            />
          </AgentRunCard>
          <EndRow
            link={<DevLink agentKey={demo.key} />}
            secondary={<OpenAgent agentId={demo.agentId} />}
            primary={<Button onClick={() => goTo("where")}>Build my own</Button>}
          >
            This guide stays in your account and remembers what it read. Want an agent for your own work?
          </EndRow>
        </>
      )}
    </>
  );
}

/** The site, and what to focus on, if anything (closed until asked for). */
function DemoForm() {
  const funding = useFunding();
  const draft = readGetStarted().attempts?.demo?.at(-1)?.form;
  const [value, setValue] = useState(draft?.value ?? "");
  const [focus, setFocus] = useState(draft?.focus ?? "");
  const [focusOpen, setFocusOpen] = useState(!!focus);
  const [invalid, setInvalid] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!funding.ready || sending) return;
    const site = cleanSite(value);
    if (!site) {
      setInvalid(true);
      return;
    }
    setSending(true);
    setError(undefined);
    try {
      const note = focus.trim() || undefined;
      const target = { base: guideKeyFor(site), instructions: demoInstructions(site, note) };
      const { id, key, runId } = await send(funding, "demo", target, demoAsk(site), { value: site, focus: note });
      trackOnboarding({ type: "action", action: "demo_started", option: "website" });
      save({ site, focus: note, agentId: id, key, runId, asked: [] });
    } catch (caught) {
      if (!fundingError(caught)) setError((caught as Error).message);
      setSending(false);
    }
  }
  return (
    <form onSubmit={submit} noValidate className="flex max-w-xl flex-col gap-3">
      <div className="flex flex-col gap-2">
        <label htmlFor="demo-site" className="text-sm/5 font-medium">Website</label>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input
            id="demo-site"
            autoFocus
            inputMode="url"
            autoComplete="url"
            placeholder="yoursite.com"
            value={value}
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? "demo-site-error" : undefined}
            onChange={event => {
              setValue(event.target.value);
              setInvalid(false);
            }}
            className="h-10 min-w-0 flex-1 md:text-sm/5"
          />
          <Button type="submit" size="lg" disabled={sending || !funding.ready}>
            {sending && <Loader2 className="animate-spin" data-icon="inline-start" />}
            Start
          </Button>
        </div>
        {invalid && <p id="demo-site-error" className="text-destructive text-[13px]/5">That doesn&apos;t look like a website. Try something like yoursite.com.</p>}
      </div>
      <Collapsible open={focusOpen} onOpenChange={setFocusOpen}>
        <CollapsibleTrigger className="group/focus text-muted-foreground hover:text-foreground focus-visible:ring-ring flex cursor-pointer items-center gap-1.5 text-[13px]/5 font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background">
          Anything to focus on?
          <span className="font-normal">(optional)</span>
          <ChevronDown aria-hidden="true" className="size-3.5 transition-transform duration-150 group-data-panel-open/focus:rotate-180 motion-reduce:transition-none" />
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="flex flex-col gap-1.5 pt-2.5">
            <Textarea
              aria-label="Anything to focus on"
              rows={2}
              value={focus}
              onChange={event => setFocus(event.target.value)}
              placeholder="Shipping and returns, say, or the docs."
              className="text-[13px]/5"
            />
            <p className="text-muted-foreground text-xs/4">It still reads the whole site, and pays extra attention to this.</p>
          </div>
        </CollapsibleContent>
      </Collapsible>
      <ErrorAlert error={error} title="We couldn't start reading it" className="mb-0" />
    </form>
  );
}
