import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { AlertTriangle, ExternalLink, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ErrorAlert } from "@/components/common";
import { useSheetEdits } from "@/components/sheet-guard";
import { api, type Channel, type ChannelEvent } from "@/lib/api";
import { slackAppMade } from "@/lib/channel-activity";
import { revealFirstInvalid, revealRefusal, revealSoon } from "@/lib/focus";
import { cn } from "@/lib/utils";
import {
  channelPath, type StepState, CheckStep, CopyField, LiveLine, ExternalButton, invalidProps, Field, credentialProblem,
  credentialRefusal, type CredentialRefusal, SecretInput,
} from "./shared";

// ---- Slack: one checklist, from the app to its first message

function SlackConnect({ channel, onConnected }: { channel: Channel; onConnected: (channel: Channel) => void }) {
  const [botToken, setBotToken] = useState("");
  const [signingSecret, setSigningSecret] = useState("");
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  // What Slack (or the API's own check) said about the keys, beside the field it's about. Anything else goes above them.
  const [refused, setRefused] = useState<CredentialRefusal>();
  const [error, setError] = useState<string>();
  // Pasted keys are edits: closing the sheet asks before dropping them.
  useSheetEdits(!!botToken.trim() || !!signingSecret.trim(), "The Slack keys you pasted aren't connected yet.");
  const tokenId = `slack-token-${channel.id}`;
  const secretId = `slack-secret-${channel.id}`;
  const tokenProblem = credentialProblem("slack", "botToken", botToken, "Paste the app's bot token. It starts with xoxb-.");
  const secretProblem = credentialProblem("slack", "signingSecret", signingSecret, "Paste the app's signing secret.");
  const tokenError = (checked ? tokenProblem : undefined) ?? (refused?.field === "botToken" ? refused.message : undefined);
  const secretError = (checked ? secretProblem : undefined) ?? (refused?.field === "signingSecret" ? refused.message : undefined);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    setChecked(true);
    setRefused(undefined);
    setError(undefined);
    if (tokenProblem || secretProblem) {
      revealFirstInvalid(form);
      return;
    }
    setBusy(true);
    try {
      onConnected(await api<Channel>(channelPath(channel.id), {
        method: "PATCH",
        body: { credentials: { botToken: botToken.trim(), signingSecret: signingSecret.trim() } },
      }));
    } catch (caught) {
      const message = (caught as Error).message;
      const refusal = credentialRefusal("slack", message);
      revealRefusal(form, () => {
        if (refusal?.field) setRefused(refusal);
        else setError(refusal?.message ?? message);
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate className="grid gap-4">
      <ErrorAlert error={error} title="Nothing was saved" className="mb-0" />
      <Field
        id={tokenId}
        label="Bot token"
        error={tokenError}
        help={<>In the app, under <strong>OAuth &amp; Permissions</strong>, after you install it. It starts with xoxb-.</>}
      >
        <SecretInput
          id={tokenId}
          placeholder="xoxb-…"
          value={botToken}
          {...invalidProps(tokenError, tokenId)}
          onChange={event => {
            setBotToken(event.target.value);
            if (refused?.field === "botToken") setRefused(undefined);
          }}
        />
      </Field>
      <Field
        id={secretId}
        label="Signing secret"
        error={secretError}
        help={<>In the app, under <strong>Basic Information</strong>. It lets camelRun check that messages come from Slack.</>}
      >
        <SecretInput
          id={secretId}
          label="signing secret"
          value={signingSecret}
          {...invalidProps(secretError, secretId)}
          onChange={event => {
            setSigningSecret(event.target.value);
            if (refused?.field === "signingSecret") setRefused(undefined);
          }}
        />
      </Field>
      <div>
        <Button type="submit" disabled={busy}>
          {busy && <Loader2 data-icon="inline-start" className="animate-spin" />}Connect Slack
        </Button>
      </div>
    </form>
  );
}

/**
 * Slack's setup as one checklist that ticks from what the channel has seen: Slack checking the app's address (as the app
 * is made from our link), the keys being accepted, pairing (Only me needs it before it answers anyone), and a first
 * message from a Slack channel (the app is in one).
 */
export function SlackChecklist({ channel, events, onConnected, pair, rejecting, onFixKeys }: {
  channel: Channel;
  events?: ChannelEvent[];
  onConnected: (channel: Channel) => void;
  /** Only me: pairing is a step. Its state, and what to show while it's the current one. */
  pair?: { paired: boolean; content: ReactNode };
  /** Slack's requests arrive but fail the signing-secret check. */
  rejecting?: boolean;
  onFixKeys: () => void;
}) {
  const pending = channel.status === "pending_credentials";
  // Made in Slack: Slack checked the app's address. Or the person says so (the check can come late, or not at all).
  const [madeAnyway, setMadeAnyway] = useState(false);
  const made = !pending || madeAnyway || (!!events && slackAppMade(events));
  const paired = !pair || pair.paired;
  const steps: { title: string; state: StepState; body: ReactNode }[] = [
    {
      title: "Create the Slack app",
      state: made ? "done" : "current",
      body: (
        <>
          <p className="text-muted-foreground">
            Our link opens Slack with the app already filled in for this channel. Pick your workspace, create the app, then
            install it to the workspace.
          </p>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            {channel.installUrl && <ExternalButton href={channel.installUrl}>Create the Slack app</ExternalButton>}
            <button type="button" className="text-foreground cursor-pointer text-[13px]/5 underline underline-offset-4" onClick={() => setMadeAnyway(true)}>
              I've made it
            </button>
          </div>
        </>
      ),
    },
    {
      title: "Connect it",
      state: !pending ? "done" : made ? "current" : "next",
      body: (
        <>
          <p className="text-muted-foreground">
            Paste two values from the app's pages in Slack (find the app at{" "}
            <a href="https://api.slack.com/apps" target="_blank" rel="noreferrer" className="text-foreground inline-flex items-center gap-0.5 underline underline-offset-4">
              your Slack apps<ExternalLink className="size-3" aria-hidden="true" />
            </a>).
          </p>
          <SlackConnect channel={channel} onConnected={onConnected} />
        </>
      ),
    },
    ...(pair ? [{
      title: "Pair with it",
      state: (pending ? "next" : pair.paired ? "done" : "current") as StepState,
      body: pair.content,
    }] : []),
    {
      title: "Invite it to a channel",
      state: !pending && paired ? "current" : "next",
      body: (
        <>
          <p className="text-muted-foreground">
            In Slack, open the channel your team will use and send this message (or type /invite and pick the app). Then
            @mention the app there: it answers in a thread.
          </p>
          <CopyField value={`/invite @${channel.account?.username ?? channel.name}`} copyLabel="Copy the invite command" />
          {rejecting ? (
            <div className="text-foreground grid gap-2">
              <p className="flex items-start gap-1.5">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span>
                  Slack's messages are reaching it, but they're turned away: their signature doesn't match the signing
                  secret pasted here. Copy the secret from the app's Basic Information page and paste the keys again.
                </span>
              </p>
              <div><Button size="sm" variant="outline" onClick={onFixKeys}>Paste the keys again</Button></div>
            </div>
          ) : (
            <LiveLine>Waiting for its first message from a Slack channel…</LiveLine>
          )}
        </>
      ),
    },
  ];
  const step = steps.findIndex(item => item.state === "current") + 1;
  // A step done here (Connect Slack's button goes with it): the keyboard moves to the next step's title. A tick that
  // came from Slack only takes focus that was dropped.
  const sectionRef = useRef<HTMLElement>(null);
  const lastStep = useRef(step);
  useEffect(() => {
    if (lastStep.current === step) return;
    lastStep.current = step;
    revealSoon(() => sectionRef.current?.querySelector<HTMLElement>("[data-current-step]"), "nearest", element => {
      const active = document.activeElement;
      if (active && active !== document.body && active.isConnected) return;
      element.focus({ preventScroll: true });
    });
  }, [step]);
  return (
    <section
      ref={sectionRef}
      aria-label="Finish setup in Slack"
      className={cn("bg-card grid gap-3.5 border px-3.5 py-3", (pending || !paired) && "border-l-foreground border-l-3")}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <h3 className="text-[13px]/5 font-medium">Finish setup in Slack</h3>
        <span className="text-muted-foreground text-xs/4 tabular-nums">Step {step} of {steps.length}</span>
      </div>
      <ol className="grid gap-3">
        {steps.map((item, index) => (
          <CheckStep key={item.title} n={index + 1} title={item.title} state={item.state}>{item.body}</CheckStep>
        ))}
      </ol>
    </section>
  );
}
