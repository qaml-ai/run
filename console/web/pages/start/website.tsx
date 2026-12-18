import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { ArrowRight, Loader2 } from "lucide-react";
import { ErrorAlert } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { trackOnboarding } from "@/lib/onboarding-events";
import { useScreen } from "./tracking";
import { finished, useAgentRuns } from "./live";
import { CreditNotice, fundingError, useFunding } from "./funding";
import {
  claimSentence, cleanSite, parseSuggestions, readGetStarted, siteUrl, suggestionSchema, SENTENCE_STARTER, sentenceAsk, STARTER_KEY, starterAsk, starterInstructions, useGetStarted, writeGetStarted,
  type AgentDraft, type GetStartedState,
} from "@/lib/get-started";
import { usePageName } from "@/lib/nav";
import { useSearch } from "@/lib/router";
import { pagesRead } from "@/lib/work-steps";
import { buildAgent, submit as send } from "./actions";
import { AgentRunCard, Conversation, DevLink, EndRow, FinishBand, OpenAgent, RealAgentLine, stopped, working } from "./agent-card";
import { elapsed } from "./results";
import { Dot, LINK, MONO, ScreenHeader, useWhenDone } from "./parts";

type Starter = NonNullable<GetStartedState["starter"]>;
type Pending = "site" | "sentence" | "building" | { pick: string };
const save = (change: Partial<Starter> | undefined) =>
  writeGetStarted(current => ({ ...current, starter: change && current.starter ? { ...current.starter, ...change } : (change as Starter | undefined) }));

/**
 * Start from your website: for people who don't use AI much yet, and wherever "Do it here" leads. Our starter agent
 * reads the site and suggests three agents, each with what its first run hands over. A tap builds one and runs it live.
 * From a handoff it takes a sentence right away. From a coding tool it also takes a public GitHub repo.
 */
export function FromWebsite({ onRan }: { onRan?: () => void }) {
  const funding = useFunding();
  const via = new URLSearchParams(useSearch()).get("via");
  const coding = via === "coding";
  const state = useGetStarted();
  const starter = state.starter;
  const built = starter?.built;
  const { runs: starterRuns, refreshed, error: readError } = useAgentRuns(!built ? starter?.agentId : undefined,
    starter ? [...new Set([starter.runId, ...(starter.sentence ? [starter.sentence.runId] : [])])] : []);
  const reading = starter?.site ? starterRuns[starter.runId] : undefined;
  const { runs, error: runError } = useAgentRuns(built?.agentId, built ? [built.runId, ...built.asked.map(q => q.runId)] : []);
  const run = built ? runs[built.runId] : undefined;
  const done = run?.status === "completed";
  const origin = starter?.sentence ? "sentence" : "website";
  const suggestions = !built && reading?.status === "completed";
  useScreen(done ? "setup_done" : suggestions ? "suggestions" : built ? undefined : "website", done ? origin : undefined);
  useWhenDone(done, onRan);
  usePageName(done ? "First run finished" : undefined);

  // "None of these?": once the starter has written the agent from their sentence, build it straight away.
  const sentenceRun = starter?.sentence ? starterRuns[starter.sentence.runId] : undefined;
  const [anotherSite, setAnotherSite] = useState(false);
  const [sentenceError, setSentenceError] = useState<string>();
  const [pending, setPending] = useState<Pending>();
  const sentence = starter?.sentence;
  const writing = pending === "building" || !!sentence && (!finished(sentenceRun) || sentenceRun?.status === "completed" && !sentence.started);
  const busy = !!pending || writing;
  async function buildSentence(ownsClaim?: () => boolean) {
    if (!sentence || sentenceRun?.status !== "completed" || (ownsClaim && !ownsClaim())) return;
    const draft = parseSuggestions(sentenceRun.text)[0];
    if (!draft) {
      setSentenceError("It couldn't turn that into an agent. Try saying it another way.");
      return;
    }
    setPending("building");
    setSentenceError(undefined);
    try {
      const next = await buildAgent(draft, funding, "sentence", ownsClaim);
      if (readGetStarted().starter?.sentence?.runId === sentence.runId && (!ownsClaim || ownsClaim())) save({ built: next });
    } catch (caught) {
      if (!fundingError(caught) && (!ownsClaim || ownsClaim())) setSentenceError((caught as Error).message);
    } finally {
      setPending(undefined);
    }
  }

  // Recheck credit after the writer settles. Claim its run once, before creating a definition.
  useEffect(() => {
    if (!sentence || refreshed !== sentence.runId || built || pending || !funding.ready || sentenceRun?.status !== "completed" || sentence.started) return;
    void claimSentence(sentence.runId).then(ownsClaim => {
      if (ownsClaim) void buildSentence(ownsClaim);
    });
  }, [sentence, sentenceRun, built, pending, funding.ready, refreshed]);

  async function writeSentence(text: string) {
    if (busy) return;
    trackOnboarding({ type: "text", question: "sentence_used", length: text.length });
    if (text === sentence?.text && sentenceRun?.status === "completed") return buildSentence();
    setSentenceError(undefined);
    const target = starter && (starter.site || sentence?.text === text) ? { id: starter.agentId }
      : { base: "sentence-writer", instructions: SENTENCE_STARTER };
    setPending("sentence");
    try {
      const { id, runId } = await send(funding, "sentence", target, sentenceAsk(text), { value: text });
      // A delayed replay of the writer response must not reset another tab's claim.
      writeGetStarted(current => {
        if (current.starter?.sentence?.runId === runId) return current;
        return { ...current, starter: { ...current.starter, agentId: id, runId: starter?.site ? starter.runId : runId, sentence: { text, runId } } };
      });
    } finally {
      setPending(undefined);
    }
  }
  const retrySentence = sentence && pending !== "building" && sentence.started && sentenceRun?.status === "completed";
  const showForm = !starter || !built && (anotherSite || suggestions || sentenceRun?.status === "completed");

  return (
    <>
      {done && built ? (
        <FinishBand name={built.draft.name} />
      ) : coding ? (
        <ScreenHeader back={{ onClick: () => history.back(), label: "Back" }} title="Do it here instead">
          Paste a website or a public GitHub repo, and we&apos;ll read it and suggest three agents for it. Or say what you
          want in a sentence.
        </ScreenHeader>
      ) : (
        <ScreenHeader back={{ step: "where", label: "Back" }} title="Start from your website">
          Paste your site. We&apos;ll read it and suggest three agents that could do real work for you today.
        </ScreenHeader>
      )}

      <ErrorAlert error={runError ?? readError} />
      {showForm && !stopped(sentenceRun) && <CreditNotice />}
      {!starter && (
        <>
          <SiteForm coding={coding} pending={pending} setPending={setPending} />
          {(coding || via === "chat") && (
            <SentenceForm
              label="Or say what you want in a sentence."
              placeholder={coding ? "Check our API docs for examples that no longer work" : "Find grants that fit our youth literacy program"}
              onSentence={writeSentence}
              pending={pending}
              error={sentenceError}
            />
          )}
        </>
      )}

      {starter?.site && !built && reading?.status !== "completed" && (
        <>
          {working(reading) && <RealAgentLine>A camelRun agent is reading it. It takes about 15 seconds.</RealAgentLine>}
          <AgentRunCard
            title={<>Reading <span className={MONO}>{starter.site}</span></>}
            run={reading}
            site={starter.site}
            starting="Opening it…"
            showReply={false}
            choosingSite={anotherSite}
            onAnotherSite={() => setAnotherSite(true)}
            onRetry={async () => {
              const { runId } = await send(funding, "site", { id: starter.agentId }, starterAsk(siteUrl(starter.site!)),
                undefined, { outputSchema: suggestionSchema });
              if (readGetStarted().starter?.runId === starter.runId) save({ runId });
              setAnotherSite(false);
            }}
          />
          {anotherSite && stopped(reading) && <SiteForm coding={coding} previous={starter} pending={pending} setPending={setPending} onStarted={() => setAnotherSite(false)} />}
        </>
      )}

      {starter && !starter.site && !built && (
        <>
          {working(sentenceRun) && <RealAgentLine>A camelRun agent is writing your agent from your sentence.</RealAgentLine>}
          <AgentRunCard title="Writing your agent" line={`“${starter.sentence?.text}”`} run={sentenceRun} starting="Reading your sentence…" showReply={false}
            onRetry={sentence && (() => writeSentence(sentence.text))} />
          {retrySentence && <SentenceForm label="Or say what you want in a sentence." placeholder="Find grants that fit our youth literacy program" initial={sentence.text} onSentence={writeSentence} pending={pending} />}
          {sentenceError && <p role="alert" className="text-destructive text-[13px]/5">{sentenceError} <button type="button" className={LINK} onClick={() => save(undefined)}>Start over</button></p>}
        </>
      )}

      {starter?.site && reading?.status === "completed" && !built && (
        <Suggestions
          starter={starter}
          read={reading!}
          sentenceRun={sentenceRun}
          error={sentenceError}
          pending={pending}
          writing={writing}
          onPick={async draft => {
            if (busy) return;
            setPending({ pick: draft.name });
            try {
              const next = await buildAgent(draft, funding, "website");
              if (readGetStarted().starter?.runId === starter.runId) save({ built: next, sentence: undefined });
            } finally {
              setPending(undefined);
            }
          }}
          onSentence={writeSentence}
          onStartOver={() => save(undefined)}
        />
      )}

      {built && (
        <>
          {working(run) && <RealAgentLine />}
          <AgentRunCard title={built.draft.name} line={built.draft.line} task={built.draft.firstTask} run={run}
            savedAgent onRetry={async () => {
              const { runId } = await send(funding, "build", { id: built.agentId }, built.draft.firstTask, undefined, { origin });
              if (readGetStarted().starter?.built?.runId === built.runId) save({ built: { ...built, runId } });
            }}
          >
            <Conversation session={built.agentId}
              name={built.draft.name}
              asked={built.asked}
              runs={runs}
              onAsk={async prompt => {
                const { runId } = await send(funding, "ask", { id: built.agentId }, prompt, { value: prompt, session: built.agentId });
                save({ built: { ...built, asked: [...built.asked, { runId, prompt }] } });
              }}
            />
          </AgentRunCard>
          {!done && starter?.site && (
            <p className="text-muted-foreground text-[13px]/5">
              Suggested from <span className={MONO}>{starter.site}</span>.{" "}
              {funding.ready && <button type="button" className={LINK} onClick={() => save({ built: undefined, sentence: undefined })}>Pick another</button>}
            </p>
          )}
          {done && (
            <EndRow
              link={<DevLink agentKey={built.key} />}
              secondary={
                <Button
                  variant="outline"
                  onClick={() => {
                    save(starter?.site ? { built: undefined, sentence: undefined } : undefined);
                    scrollTo({ top: 0 });
                  }}
                >
                  Build another
                </Button>
              }
              primary={<OpenAgent agentId={built.agentId} slug={built.key} variant="default" />}
            />
          )}
        </>
      )}
    </>
  );
}

/** One field, their site (or, from a coding tool, a public repo); the starter agent reads it. */
function SiteForm({ previous, coding, onStarted, pending, setPending }: {
  previous?: Starter; coding: boolean; onStarted?: () => void; pending?: Pending; setPending: (value?: Pending) => void;
}) {
  const funding = useFunding();
  const [value, setValue] = useState(() => previous ? "" : readGetStarted().attempts?.site?.at(-1)?.form?.value ?? "");
  const [invalid, setInvalid] = useState(false);
  const [error, setError] = useState<string>();
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!funding.ready || pending) return;
    const site = cleanSite(value);
    if (!site) {
      setInvalid(true);
      return;
    }
    setPending("site");
    setError(undefined);
    try {
      const url = siteUrl(site);
      const repo = /^(?:http:\/\/)?(?:www\.)?github\.com\/[^/]+\/[^/]+/i.test(site);
      trackOnboarding({ type: "action", action: "website_submitted", option: repo ? "repo" : "website" });
      const target = previous?.site === site ? { id: previous.agentId } : { base: STARTER_KEY, instructions: starterInstructions(url) };
      const { id, runId } = await send(funding, "site", target, starterAsk(url), { value: site }, { outputSchema: suggestionSchema });
      save({ site, agentId: id, runId, sentence: undefined });
      onStarted?.();
    } catch (caught) {
      if (!fundingError(caught)) setError((caught as Error).message);
    } finally {
      setPending(undefined);
    }
  }
  return (
    <form onSubmit={submit} noValidate className="flex max-w-xl flex-col gap-2">
      <label htmlFor="start-site" className="text-sm/5 font-medium">{coding ? "A website or a public GitHub repo" : "Your website"}</label>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input
          id="start-site"
          autoFocus
          inputMode="url"
          autoComplete="url"
          placeholder={coding ? "github.com/you/repo or yoursite.com" : "yoursite.com"}
          value={value}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? "start-site-error" : undefined}
          onChange={event => {
            setValue(event.target.value);
            setInvalid(false);
          }}
          className="h-10 min-w-0 flex-1 md:text-sm/5"
        />
        <Button type="submit" size="lg" disabled={!!pending || !funding.ready}>
          {pending === "site" && <Loader2 className="animate-spin" data-icon="inline-start" />}
          Suggest agents
        </Button>
      </div>
      {invalid && <p id="start-site-error" className="text-destructive text-[13px]/5">That doesn&apos;t look like a link. Try something like yoursite.com.</p>}
      <ErrorAlert error={error} title="We couldn't start reading it" className="mb-0" />
    </form>
  );
}

/** A sentence of what they want; the starter writes one agent from it, and it's built straight away. */
function SentenceForm({ label, placeholder, onSentence, pending, writing = false, error, initial = "" }: {
  label: ReactNode;
  placeholder: string;
  onSentence: (text: string) => Promise<void>;
  writing?: boolean;
  pending?: Pending;
  error?: string;
  initial?: string;
}) {
  const funding = useFunding();
  const [sentence, setSentence] = useState(() => readGetStarted().attempts?.sentence?.at(-1)?.form?.value ?? initial);
  const [failed, setFailed] = useState<string>();
  return (
    <form
      className="flex max-w-xl flex-col gap-2"
      onSubmit={async event => {
        event.preventDefault();
        if (!funding.ready || !sentence.trim() || pending || writing) return;
        setFailed(undefined);
        try {
          await onSentence(sentence.trim());
        } catch (caught) {
          if (!fundingError(caught)) setFailed((caught as Error).message);
        }
      }}
    >
      <label htmlFor="start-sentence" className="text-[13px]/5">{label}</label>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input id="start-sentence" placeholder={placeholder} value={sentence} onChange={event => setSentence(event.target.value)} className="h-10 min-w-0 flex-1 md:text-sm/5" />
        <Button type="submit" size="lg" variant="outline" disabled={!!pending || writing || !funding.ready}>
          {(pending === "sentence" || writing) && <Loader2 className="animate-spin" data-icon="inline-start" />}
          {writing ? "Writing it…" : "Build it"}
        </Button>
      </div>
      {(error || failed) && <p role="alert" className="text-destructive text-[13px]/5">{error ?? failed}</p>}
    </form>
  );
}

/** The three suggestions, each a card to tap, and a sentence for when none fits. */
function Suggestions({ pending, writing, starter, read, sentenceRun, error, onPick, onSentence, onStartOver }: {
  pending?: Pending;
  writing: boolean;
  starter: Starter;
  read: NonNullable<ReturnType<typeof useAgentRuns>["runs"][string]>;
  sentenceRun?: ReturnType<typeof useAgentRuns>["runs"][string];
  error?: string;
  onPick: (draft: AgentDraft) => Promise<void>;
  onSentence: (text: string) => Promise<void>;
  onStartOver: () => void;
}) {
  const funding = useFunding();
  const drafts = parseSuggestions(read.text, read.output).slice(0, 3);
  const picking = typeof pending === "object" ? pending.pick : undefined;
  const [pickError, setPickError] = useState<string>();
  const pages = pagesRead(read.steps);
  return (
    <div className="flex flex-col gap-5">
      <p className="text-muted-foreground flex items-center gap-2.5 text-[13px]/5">
        <Dot tone="done" />
        <span>
          Read {pages} {pages === 1 ? "page" : "pages"} of <span className={MONO}>{starter.site}</span>
          {elapsed(read, Date.now()) && ` in ${elapsed(read, Date.now())}`}.{" "}
          <button type="button" className={LINK} onClick={onStartOver}>Use another site</button>
        </span>
      </p>

      {drafts.length ? (
        <section aria-labelledby="start-picks" className="flex flex-col gap-3">
          <div>
            <h2 id="start-picks" className="text-base/6 font-semibold">Pick one to build</h2>
            <p className="text-muted-foreground text-[13px]/5">It runs once as soon as you pick it, so you see what it hands you.</p>
          </div>
          <ul className="flex flex-col gap-2">
            {drafts.map((draft, index) => (
              <li key={draft.name}>
                <button
                  type="button"
                  disabled={!!pending || writing || !funding.ready}
                  onClick={async () => {
                    trackOnboarding({ type: "action", action: "suggestion_picked", value: index + 1 });
                    setPickError(undefined);
                    try {
                      await onPick(draft);
                    } catch (caught) {
                      if (!fundingError(caught)) setPickError((caught as Error).message);
                    }
                  }}
                  className="group/card bg-card hover:border-border-strong hover:bg-muted/40 focus-visible:ring-ring flex w-full cursor-pointer items-start gap-4 border px-4 py-3.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-progress sm:px-5"
                >
                  <span className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className="text-[15px]/[22px] font-semibold">{draft.name}</span>
                    <span className="text-[13px]/5 text-pretty">{draft.line}</span>
                    {draft.firstRun && (
                      <span className="text-muted-foreground mt-1 text-[13px]/5 text-pretty">
                        <span className="text-foreground font-medium">First run: </span>
                        {draft.firstRun}
                      </span>
                    )}
                  </span>
                  <span className="text-muted-foreground group-hover/card:text-foreground mt-0.5 flex shrink-0 items-center gap-1.5 text-[13px]/5 font-medium transition-colors">
                    {picking === draft.name ? <Loader2 aria-hidden="true" className="size-3.5 animate-spin" /> : null}
                    {picking === draft.name ? "Building…" : "Build it"}
                    {picking !== draft.name && <ArrowRight aria-hidden="true" className="size-3.5 transition-transform duration-150 group-hover/card:translate-x-0.5 motion-reduce:transition-none" />}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <ErrorAlert error={pickError} title="It wasn't built" className="mb-0" />
        </section>
      ) : (
        <p role="alert" className="text-[13px]/5">It couldn&apos;t suggest agents from that site. Try another page of it, or say what you want below.</p>
      )}

      {sentenceRun && sentenceRun.status !== "completed" && sentenceRun.status !== "running" && (
        <AgentRunCard title="Writing your agent" run={sentenceRun} showReply={false} retryDisabled={!!pending}
          onRetry={starter.sentence && (() => onSentence(starter.sentence!.text))} />
      )}
      <SentenceForm
        label={<><span className="font-medium">None of these?</span> <span className="text-muted-foreground">Say what you want in a sentence.</span></>}
        placeholder="Tell me when local news mentions us"
        initial={starter.sentence?.text}
        pending={pending}
        writing={writing || !!picking}
        error={error}
        onSentence={onSentence}
      />
    </div>
  );
}
