import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { ExternalLink, TriangleAlert } from "lucide-react";
import { DocsLink } from "@/components/info-tip";
import { InlineLink } from "@/components/obs/inline-link";
import { Button } from "@/components/ui/button";
import { elicitation } from "@/lib/elicitation";
import type { PendingInput } from "@/lib/client/types";
import { cn } from "@/lib/utils";
import { CONTROL, type Answering } from "./answer";
import { personName } from "@/pages/sessions/model";
import { agentObject, channelWord, personFullName, questionText } from "./live";
import type { SessionOwner } from "./owner";
import { AnswerProblem, Clamped, heldLook, HoldRow, holdsRow, off, Section, type Ref } from "./panel-parts";
import { SentRunScope } from "./sent-runs";

/**
 * Whoever opens a sign-in page connects their own account, and the session then acts with it. So only the person whose
 * message started the run may have the page: here, that's a run this browser's member sent (`sent`), which names no
 * other person. Anyone else, or a run nobody can place, gets the stricter answer. Your run in someone else's session
 * (`someoneElses`) gets no page either: the account would become theirs.
 */
export const isYourSignIn = (input: PendingInput, sent: boolean) => sent && input.actor === undefined;

/** The page to open, only if it's safe to: https, with no name or password in the address (as channels check it). */
function pageOf(input: PendingInput): URL | undefined {
  const asked = elicitation(input.prompt);
  if (asked?.mode !== "url" || !asked.url || !URL.canParse(asked.url)) return;
  const url = new URL(asked.url);
  return url.protocol === "https:" && url.hostname && !url.username && !url.password ? url : undefined;
}

const BOX = "mt-5 border px-3.5 py-3 text-[13px]/[19px]";

const Asked = ({ input }: { input: PendingInput }) => {
  const text = questionText(input);
  return text ? (
    <Section title="What it asked">
      <Clamped className="text-base/6 break-words whitespace-pre-line">“{text}”</Clamped>
    </Section>
  ) : null;
};

/** That you opened the page, for this tab's reloads. The page's address is never kept. */
function useOpened(inputId: string) {
  const scope = useContext(SentRunScope);
  const key = `camelrun.sign-in-opened:${scope}:${inputId}`;
  const [opened, setOpened] = useState(() => {
    try { return sessionStorage.getItem(key) !== null; } catch { return false; }
  });
  const open = () => {
    try { sessionStorage.setItem(key, "1"); } catch { /* Storage may be blocked: it lasts until a reload. */ }
    setOpened(true);
  };
  return [opened, open] as const;
}

const Decline = ({ input, answer }: { input: PendingInput; answer: Answering }) => {
  const busy = answer.phase !== "ready";
  return (
    <Button
      {...{ [CONTROL]: "decline" }} variant="outline" aria-disabled={busy || undefined} className={heldLook(answer, "decline")}
      onClick={() => { if (!busy) answer.decide({ kind: "decline", input, pressed: "decline" }); }}
    >
      Decline
    </Button>
  );
};

type YourRun = { input: PendingInput; answer: Answering; agent: string | null; actionsRef?: Ref };

/** Your own sign-in: what's asked, the site it goes to, and one step at a time: open the page, then say you've finished. */
export function YourSignIn({ input, answer, agent, actionsRef }: YourRun) {
  const [opened, open] = useOpened(input.id);
  const finished = useRef<HTMLButtonElement>(null);
  const justOpened = useRef(false);
  useEffect(() => {
    if (!opened || !justOpened.current) return;
    justOpened.current = false;
    finished.current?.focus({ preventScroll: true });
  }, [opened]);
  const page = pageOf(input);
  const busy = answer.phase !== "ready";
  const finish = () => {
    if (!busy) answer.decide({ kind: "finished", input, pressed: "finished" });
  };
  // The link opens the page itself; the panel moves on once the browser has followed it.
  const opening = () => {
    setTimeout(() => {
      justOpened.current = true;
      open();
    });
  };
  return (
    <>
      <Asked input={input} />
      {page ? (
        <div className="mt-4 border px-3.5 py-3">
          <p className="text-muted-foreground text-[13px]/[18px]">{opened ? "You opened a page on" : "The page is on"}</p>
          <p className="mt-0.5 text-base/6 font-semibold break-all">{page.host}</p>
          <div className="mt-1.5">
            <Clamped className="text-muted-foreground font-mono text-xs/[18px] break-all">{page.href}</Clamped>
          </div>
          {/(^|\.)xn--/.test(page.hostname) && (
            <p className="mt-2 flex items-start gap-1.5 text-[13px]/[18px]">
              <TriangleAlert aria-hidden="true" className="size-3.5 shrink-0 translate-y-0.5" />
              This name has letters from another alphabet, which can be made to look like a site you know. Open it only if you're sure.
            </p>
          )}
        </div>
      ) : (
        <p className="text-muted-foreground mt-4 text-sm/5">It didn't send an address this page can open safely, so all you can do here is decline.</p>
      )}
      {/* Someone else may still use this session one day, or already does and nothing here says so (one named "cus_8831"). */}
      {page && (
        <p className="mt-3 text-sm/5">
          The account you connect stays with this session, so {agentObject(agent)} may use it in later runs here.
        </p>
      )}
      <p className="text-muted-foreground mt-3 text-[13px]/[18px]">
        {!page ? null : opened
          ? `Finish there, then come back and tell ${agentObject(agent)}. `
          : "Check that it's a site you expect. It opens in a new tab. "}
        If you decline, {agentObject(agent)} carries on without it.
      </p>
      {holdsRow(answer) ? (
        <HoldRow answer={answer} agent={agent} actionsRef={actionsRef} className="mt-3.5" />
      ) : (
        <div ref={actionsRef} className="mt-3.5 flex flex-wrap items-center gap-2">
          {page && !opened && (
            <Button
              className={busy ? off : undefined}
              render={<a href={page.href} target="_blank" rel="noopener noreferrer" onClick={opening} onAuxClick={event => { if (event.button === 1) opening(); }} />}
            >
              Open sign-in page
              <ExternalLink aria-hidden="true" data-icon="inline-end" />
              <span className="sr-only">(opens in a new tab)</span>
            </Button>
          )}
          {page && opened && (
            <Button ref={finished} {...{ [CONTROL]: "finished" }} aria-disabled={busy || undefined} className={heldLook(answer, "finished")} onClick={finish}>
              I've finished
            </Button>
          )}
          <Decline input={input} answer={answer} />
          {page && (
            <span className={cn("text-[13px]/5 sm:ml-2", busy && off)}>
              {opened ? (
                <a href={page.href} target="_blank" rel="noopener noreferrer" className="decoration-muted-foreground hover:decoration-foreground focus-visible:ring-ring underline decoration-dashed underline-offset-[3px] outline-none focus-visible:ring-2 focus-visible:ring-offset-2">
                  Open the page again<span className="sr-only"> (opens in a new tab)</span>
                </a>
              ) : (
                <InlineLink onClick={() => { justOpened.current = true; open(); }}>I've already opened it</InlineLink>
              )}
            </span>
          )}
        </div>
      )}
      <AnswerProblem answer={answer} />
    </>
  );
}

/** Whose session it is, as far as the page knows, and so why your own sign-in has no page here. */
function whose(owner: SessionOwner | "unknown") {
  if (owner === "unknown") return "This page couldn't check whose session this is";
  if (owner.name) return owner.guessed ? `This looks like ${owner.name}'s session` : `This is ${owner.name}'s session`;
  if (owner.actsAs) return `This session acts as ${owner.actsAs}`;
  return owner.channel ? "This session answers people in one of your channels" : "Someone else uses this session";
}

/**
 * Your run, in a session that's someone else's or that the page couldn't check: whose it is, why the page isn't shown
 * and where to try it instead. Never the page or its address. The run is still yours, so you can decline.
 */
export function BlockedSignIn({ input, answer, agent, owner, onCheckAgain, actionsRef }: YourRun & {
  owner: SessionOwner | "unknown"; onCheckAgain: () => void;
}) {
  const whom = owner === "unknown" ? "for someone else"
    : `when it works for ${owner.name ? personName(owner.name) : owner.actsAs ? "them" : "other people"}`;
  return (
    <>
      <Asked input={input} />
      <div className={BOX}>
        <p className="font-medium break-words">{`${whose(owner)}, so the sign-in page isn't shown.`}</p>
        <p className="text-muted-foreground mt-1 text-pretty">
          The account you connect would stay with this session, and {agentObject(agent)} could use it {whom}.{" "}
          {owner !== "unknown" ? <>To try this sign-in yourself, send the message in <InlineLink to="sessions?new=1">a session of your own</InlineLink>.</>
            : <InlineLink onClick={onCheckAgain}>Check again</InlineLink>}
        </p>
      </div>
      <p className="text-muted-foreground mt-3 text-[13px]/[18px]">If you decline, {agentObject(agent)} carries on without it.</p>
      {holdsRow(answer) ? (
        <HoldRow answer={answer} agent={agent} actionsRef={actionsRef} className="mt-3.5" />
      ) : (
        <div ref={actionsRef} className="mt-3.5"><Decline input={input} answer={answer} /></div>
      )}
      <AnswerProblem answer={answer} />
    </>
  );
}

/** Where the person it's for can finish it, from who sent the message (`channel:slack:U123`, an app's own user). */
function where(actor: string | undefined, job: boolean, blocked: boolean): { lead: string; rest: ReactNode } {
  const name = personFullName(actor);
  const only = `Only ${name ?? "the person who sent the message"} can finish this sign-in.`;
  const why = "Whoever opens the page connects their own account, so it isn't shown here.";
  const docs = <DocsLink page="human-input" className="font-normal" />;
  const channel = /^channel:([^:]+):/.exec(actor ?? "")?.[1];
  if (channel === "slack" || channel === "telegram") {
    return { lead: only, rest: `${why} In ${channelWord(channel)}, they get it in a private message, with a Done button for when they've signed in.` };
  }
  if (channel === "email") return { lead: only, rest: <>{why} Email can't show it to them either. Your app needs to, and then answer through the API. {docs}</> };
  if (actor) return { lead: only, rest: <>{why} Your app needs to show it to them, then answer through the API. {docs}</> };
  return {
    lead: only,
    // Where the page is never shown, the browser you sent it from wouldn't show it either.
    rest: <>{why} {!blocked && "If that's you, open this session in the browser you sent it from. "}{job
      // A person can write in a schedule's session too, and the run doesn't say which it was.
      ? "If the schedule started this run, no one is here to sign in, so your app needs to answer through the API."
      : "If your app sent it, your app needs to answer through the API."} {docs}</>,
  };
}

/** Someone else's sign-in, or one nobody can place: who can finish it and where. Never the page or its address. */
export function TheirSignIn({ input, job, owner }: { input: PendingInput; job: boolean; owner?: SessionOwner | "unknown" }) {
  const { lead, rest } = where(input.actor, job, !!owner);
  return (
    <>
      <Asked input={input} />
      <div className={BOX}>
        <p className="font-medium">{lead}</p>
        <p className="text-muted-foreground mt-1 text-pretty">{rest}</p>
      </div>
    </>
  );
}
