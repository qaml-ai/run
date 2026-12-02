import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { AlertTriangle, ExternalLink, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useSheetEdits } from "@/components/sheet-guard";
import { api, type Channel, type ChannelEvent } from "@/lib/api";
import { slackAppMade } from "@/lib/channel-activity";
import { revealFirstInvalid, revealSoon } from "@/lib/focus";
import { cn } from "@/lib/utils";
import {
  channelPath, type StepState, CheckStep, CopyField, LiveLine, ExternalButton, invalidProps, Field,
} from "./shared";

// ---- Slack: one checklist, from the app to its first message

const slackTokenProblem = (token: string) => {
  const value = token.trim();
  if (!value) return "Paste the app's bot token. It starts with xoxb-.";
  if (value.startsWith("xapp-")) return "That's an app-level token (xapp-). Paste the bot token: it starts with xoxb-, under OAuth & Permissions.";
  if (value.startsWith("xoxp-")) return "That's a user token (xoxp-). Paste the bot token: it starts with xoxb-.";
  if (!value.startsWith("xoxb-")) return "That isn't a bot token. Bot tokens start with xoxb-.";
  return undefined;
};

const slackSecretProblem = (secret: string) => {
  const value = secret.trim();
  if (!value) return "Paste the app's signing secret.";
  if (!/^[a-f0-9]{16,128}$/.test(value)) return "That isn't a signing secret: it's a string of letters a–f and digits, under Basic Information › App Credentials.";
  return undefined;
};

/** What Slack (or our check) said about the pasted keys, beside the field it's about, in plain words. */
function slackRefusal(message: string): { field: "token" | "secret"; message: string } {
  if (/signingSecret|signing secret/i.test(message)) return { field: "secret", message: "That signing secret wasn't accepted. Copy it again from Basic Information › App Credentials." };
  if (/does not look like/i.test(message)) return { field: "token", message: "That isn't a bot token. Bot tokens start with xoxb-." };
  return { field: "token", message: `Slack didn't accept the bot token: ${message.replace(/^[^:]*credentials[^:]*:\s*/i, "")}` };
}

function SlackConnect({ channel, onConnected }: { channel: Channel; onConnected: (channel: Channel) => void }) {
  const [botToken, setBotToken] = useState("");
  const [signingSecret, setSigningSecret] = useState("");
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<{ field: "token" | "secret"; message: string }>();
  // Pasted keys are edits: closing the sheet asks before dropping them.
  useSheetEdits(!!botToken.trim() || !!signingSecret.trim(), "The Slack keys you pasted aren't connected yet.");
  const tokenId = `slack-token-${channel.id}`;
  const secretId = `slack-secret-${channel.id}`;
  const tokenError = (checked ? slackTokenProblem(botToken) : undefined) ?? (refused?.field === "token" ? refused.message : undefined);
  const secretError = (checked ? slackSecretProblem(signingSecret) : undefined) ?? (refused?.field === "secret" ? refused.message : undefined);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    setChecked(true);
    setRefused(undefined);
    if (slackTokenProblem(botToken) || slackSecretProblem(signingSecret)) {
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
      setRefused(slackRefusal((caught as Error).message));
      revealFirstInvalid(form);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate className="grid gap-4">
      <Field
        id={tokenId}
        label="Bot token"
        error={tokenError}
        help={<>In the app, under <strong>OAuth &amp; Permissions</strong>, after you install it. It starts with xoxb-.</>}
      >
        <Input
          id={tokenId}
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder="xoxb-…"
          className="font-mono"
          value={botToken}
          {...invalidProps(tokenError, tokenId)}
          onChange={event => {
            setBotToken(event.target.value);
            if (refused?.field === "token") setRefused(undefined);
          }}
        />
      </Field>
      <Field
        id={secretId}
        label="Signing secret"
        error={secretError}
        help={<>In the app, under <strong>Basic Information</strong>. It lets camelRun check that messages come from Slack.</>}
      >
        <Input
          id={secretId}
          type="password"
          autoComplete="off"
          spellCheck={false}
          className="font-mono"
          value={signingSecret}
          {...invalidProps(secretError, secretId)}
          onChange={event => {
            setSigningSecret(event.target.value);
            if (refused?.field === "secret") setRefused(undefined);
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
