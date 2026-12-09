import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { AlertTriangle, Check, ExternalLink, Loader2 } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { CodeBlock, ErrorAlert } from "@/components/common";
import { Disclosure } from "@/components/disclosure";
import { useSheetEdits } from "@/components/sheet-guard";
import { api, type Channel, type ChannelEvent } from "@/lib/api";
import { slackAppMade, slackInboundSeen } from "@/lib/channel-activity";
import { revealFirstInvalid, revealRefusal, revealSoon } from "@/lib/focus";
import { cn } from "@/lib/utils";
import {
  channelPath, type StepState, CheckStep, CopyField, LiveLine, ExternalButton, invalidProps, Field, credentialProblem,
  credentialRefusal, type CredentialRefusal, SecretInput,
} from "./shared";

// ---- Slack: one checklist, from the app to its first message

/** Pretty-printed Slack app manifest JSON from the API setup block or installUrl fallback. */
export function slackManifestJsonFor(channel: Channel): string | undefined {
  if (channel.setup?.manifestJson) return channel.setup.manifestJson;
  if (!channel.installUrl) return undefined;
  try {
    const raw = new URL(channel.installUrl).searchParams.get("manifest_json");
    if (!raw) return undefined;
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return undefined;
  }
}

export function slackRefusalText(caught: unknown): { message: string; isKeyProblem: boolean } {
  const raw = (caught as Error).message;
  const refusal = credentialRefusal("slack", raw);
  return { message: refusal?.message ?? raw, isKeyProblem: Boolean(refusal?.field) };
}

function slackConnectedLabel(channel: Channel): string {
  const team = channel.account?.team;
  const bot = channel.account?.username
    ? `@${channel.account.username}`
    : channel.account?.id ? `bot ${channel.account.id}` : undefined;
  if (team && bot) return `Connected to ${team} as ${bot}`;
  if (team) return `Connected to ${team}`;
  if (bot) return `Connected as ${bot}`;
  return "Connected to Slack";
}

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
 * Reinstall banner for active Slack channels whose bot token lacks scopes required by the current manifest.
 * Existing features continue to work (new optional features degrade gracefully) until the user reinstalls.
 */
export function SlackReinstallBanner({ channel, missingScopes, onChecked, onFixKeys }: {
  channel: Channel;
  missingScopes: string[];
  onChecked: (channel: Channel) => void;
  onFixKeys: () => void;
}) {
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string>();
  const [stillMissing, setStillMissing] = useState<string[]>();
  const [showManifest, setShowManifest] = useState(false);
  const manifestJson = slackManifestJsonFor(channel);

  async function checkConnection() {
    setChecking(true);
    setCheckError(undefined);
    setStillMissing(undefined);
    try {
      const updated = await api<Channel>(channelPath(channel.id), { method: "PATCH", body: { check: true } });
      onChecked(updated);
      const nextMissing = updated.setup?.missingScopes ?? [];
      if (nextMissing.length > 0) setStillMissing(nextMissing);
    } catch (caught) {
      setCheckError(slackRefusalText(caught).message);
    } finally {
      setChecking(false);
    }
  }

  return (
    <Alert variant="warning">
      <AlertTriangle />
      <AlertTitle>Your Slack app needs a reinstall to grant new permissions</AlertTitle>
      <AlertDescription className="grid gap-2.5">
        <p>
          Your Slack app needs a reinstall to grant new permissions:{" "}
          <code className="text-foreground font-mono text-xs">{missingScopes.join(", ")}</code>. Existing features keep
          working until you reinstall.
        </p>
        <ol className="grid list-decimal gap-1 pl-4 text-xs/5">
          <li>
            Open your app at{" "}
            <a href="https://api.slack.com/apps" target="_blank" rel="noreferrer">
              your Slack apps
            </a>
            .
          </li>
          <li>
            Open <strong className="text-foreground font-medium">OAuth &amp; Permissions</strong> to add the missing Bot
            Token Scopes (recommended if you customized the app's name, icon, or settings) — or open{" "}
            <strong className="text-foreground font-medium">App Manifest</strong> and paste the updated manifest below
            (pasting replaces the full manifest).
          </li>
          <li>
            Click <strong className="text-foreground font-medium">Reinstall to Workspace</strong> (the bot token usually
            stays the same; if Slack gives you a new one, paste it here).
          </li>
          <li>
            Click <strong className="text-foreground font-medium">Check connection</strong> to verify the updated
            permissions.
          </li>
        </ol>
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          {manifestJson && (
            <Button type="button" size="sm" variant="outline" onClick={() => setShowManifest(open => !open)}>
              {showManifest ? "Hide manifest" : "Update manifest"}
            </Button>
          )}
          <Button type="button" size="sm" disabled={checking} onClick={() => void checkConnection()}>
            {checking && <Loader2 data-icon="inline-start" className="animate-spin" />}Check connection
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={onFixKeys}>
            Paste new token
          </Button>
        </div>
        {stillMissing && (
          <p role="status" className="text-foreground text-xs/4">
            Checked just now — still missing:{" "}
            <code className="font-mono text-xs">{stillMissing.join(", ")}</code>. Make sure you clicked{" "}
            <strong className="font-medium">Reinstall to Workspace</strong> in Slack.
          </p>
        )}
        <ErrorAlert error={checkError} title="Couldn't check connection" className="mb-0" />
        {showManifest && manifestJson && (
          <div className="min-w-0 pt-1">
            <CodeBlock code={manifestJson} filename="manifest.json" language="json" />
          </div>
        )}
      </AlertDescription>
    </Alert>
  );
}

/** Connection check and manifest JSON actions for Details on active Slack channels. */
export function SlackConnectionActions({ channel, onChecked }: {
  channel: Channel;
  onChecked: (channel: Channel) => void;
}) {
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string>();
  const [verifiedNote, setVerifiedNote] = useState<string>();
  const [showManifest, setShowManifest] = useState(false);
  const manifestJson = slackManifestJsonFor(channel);

  async function checkConnection() {
    setChecking(true);
    setCheckError(undefined);
    setVerifiedNote(undefined);
    try {
      const updated = await api<Channel>(channelPath(channel.id), { method: "PATCH", body: { check: true } });
      onChecked(updated);
      const missing = updated.setup?.missingScopes ?? [];
      setVerifiedNote(
        missing.length > 0
          ? `${slackConnectedLabel(updated)} (missing permissions: ${missing.join(", ")}).`
          : updated.setup?.permissionsUnknown
            ? `${slackConnectedLabel(updated)}. Connection verified (permissions couldn't be read).`
            : `${slackConnectedLabel(updated)}. All permissions verified.`,
      );
    } catch (caught) {
      setCheckError(slackRefusalText(caught).message);
    } finally {
      setChecking(false);
    }
  }

  return (
    <div className="grid gap-3 pt-1">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" disabled={checking} onClick={() => void checkConnection()}>
          {checking && <Loader2 data-icon="inline-start" className="animate-spin" />}Check connection
        </Button>
        {manifestJson && (
          <Button type="button" size="sm" variant="ghost" onClick={() => setShowManifest(open => !open)}>
            {showManifest ? "Hide manifest" : "Update manifest"}
          </Button>
        )}
      </div>
      {verifiedNote && (
        <p role="status" className="text-muted-foreground flex items-start gap-1.5 text-xs/4">
          <Check className="text-foreground mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>{verifiedNote}</span>
        </p>
      )}
      <ErrorAlert error={checkError} title="Slack connection check failed" className="mb-0" />
      {showManifest && manifestJson && (
        <div className="min-w-0">
          <CodeBlock code={manifestJson} filename="manifest.json" language="json" />
        </div>
      )}
    </div>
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
  onFixKeys: (reason?: "signature" | "token") => void;
}) {
  const pending = channel.status === "pending_credentials";
  // Made in Slack: Slack checked the app's address. Or the person says so (the check can come late, or not at all).
  const [madeAnyway, setMadeAnyway] = useState(false);
  const [showManifest, setShowManifest] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<{ message: string; isKeyProblem: boolean }>();
  const [checkedJustNow, setCheckedJustNow] = useState(false);
  const authKey = `${channel.credentials?.botToken ?? ""}|${channel.credentials?.signingSecret ?? ""}|${channel.account?.id ?? ""}|${channel.account?.username ?? ""}|${channel.account?.grantedScopes ?? ""}`;
  useEffect(() => {
    setCheckError(undefined);
  }, [authKey]);
  const handshakeSeen = !!events && slackAppMade(events);
  const inboundSeen = !!events && slackInboundSeen(events);
  const made = !pending || madeAnyway || handshakeSeen;
  const paired = !pair || pair.paired;
  const manifestJson = slackManifestJsonFor(channel);

  async function checkConnection() {
    setChecking(true);
    setCheckError(undefined);
    setCheckedJustNow(false);
    try {
      const updated = await api<Channel>(channelPath(channel.id), { method: "PATCH", body: { check: true } });
      onConnected(updated);
      setCheckedJustNow(true);
    } catch (caught) {
      setCheckError(slackRefusalText(caught));
    } finally {
      setChecking(false);
    }
  }

  const steps: { title: string; state: StepState; body: ReactNode }[] = [
    {
      title: "Create the Slack app",
      state: made ? "done" : "current",
      body: (
        <>
          <p className="text-muted-foreground">
            Our link opens Slack with <strong className="text-foreground font-medium">{channel.name}</strong>
            {channel.definition && channel.definition !== channel.name ? ` (${channel.definition})` : ""} already filled
            in (permissions, events, and request URL). Pick your workspace, create the app, then install it to the
            workspace.
          </p>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            {channel.installUrl && <ExternalButton href={channel.installUrl}>Create the Slack app</ExternalButton>}
            <button type="button" className="text-foreground cursor-pointer text-[13px]/5 underline underline-offset-4" onClick={() => setMadeAnyway(true)}>
              I've made it
            </button>
            {manifestJson && (
              <button
                type="button"
                className="text-muted-foreground hover:text-foreground cursor-pointer text-[13px]/5 underline underline-offset-4"
                onClick={() => setShowManifest(open => !open)}
              >
                {showManifest ? "Hide manifest JSON" : "View manifest JSON"}
              </button>
            )}
          </div>
          {!handshakeSeen && <LiveLine>Waiting for Slack to verify the request URL…</LiveLine>}
          {showManifest && manifestJson && (
            <div className="min-w-0">
              <CodeBlock code={manifestJson} filename="manifest.json" language="json" />
            </div>
          )}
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
          {madeAnyway && events !== undefined && !handshakeSeen && (
            <p className="text-muted-foreground text-xs/4">
              Slack hasn't verified this channel's Request URL yet. If you created the app manually, open{" "}
              <strong className="text-foreground font-medium">Event Subscriptions</strong> in Slack and make sure the
              Request URL is saved and marked <strong className="text-foreground font-medium">Verified</strong>.
            </p>
          )}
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
              <div><Button size="sm" variant="outline" onClick={() => onFixKeys("signature")}>Paste the keys again</Button></div>
            </div>
          ) : events !== undefined && !handshakeSeen && !inboundSeen ? (
            <div className="grid gap-2.5">
              <div className="text-foreground flex items-start gap-1.5 text-xs/4">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span>
                  Slack's Request URL hasn't been verified yet. In your Slack app, open{" "}
                  <strong className="font-medium">Event Subscriptions</strong>, confirm the URL below shows{" "}
                  <strong className="font-medium">Verified</strong>, and click <strong className="font-medium">Save Changes</strong>.
                </span>
              </div>
              <CopyField label="Request URL" value={channel.webhookUrl} copyLabel="Copy Request URL" />
              <LiveLine>Waiting for its first message from a Slack channel…</LiveLine>
            </div>
          ) : (
            <div className="grid gap-2">
              <LiveLine>Waiting for its first message from a Slack channel…</LiveLine>
              <Disclosure title="Not seeing messages?">
                <div className="text-muted-foreground grid gap-1.5 text-xs/4">
                  <p>
                    1. Make sure the bot is invited to the channel and you <code className="text-foreground">@mention</code>{" "}
                    it (or message it in a direct message).
                  </p>
                  <p>
                    2. Check <strong className="text-foreground font-medium">Event Subscriptions</strong> in your Slack app:
                    Request URL should show <strong className="text-foreground font-medium">Verified</strong> with bot
                    events saved.
                  </p>
                  <p>
                    3. Check that the <strong className="text-foreground font-medium">Signing Secret</strong> under{" "}
                    <strong className="text-foreground font-medium">Basic Information</strong> matches what you pasted
                    here.
                  </p>
                </div>
              </Disclosure>
            </div>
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
      {!pending && (
        <div className="bg-muted/50 grid gap-2 border px-3 py-2 text-xs/4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-foreground flex items-center gap-1.5 font-medium">
              <Check className="size-3.5 shrink-0" aria-hidden="true" />
              <span>{slackConnectedLabel(channel)}</span>
              {checkedJustNow && <span className="text-muted-foreground font-normal">· verified</span>}
            </span>
            <Button type="button" size="sm" variant="outline" disabled={checking} onClick={() => void checkConnection()}>
              {checking && <Loader2 data-icon="inline-start" className="animate-spin" />}Check connection
            </Button>
          </div>
          {checkError && (
            <div className="grid gap-2">
              <ErrorAlert error={checkError.message} title="Slack connection check failed" className="mb-0" />
              {checkError.isKeyProblem && !rejecting && (
                <div><Button type="button" size="sm" variant="outline" onClick={() => onFixKeys("token")}>Paste the keys again</Button></div>
              )}
            </div>
          )}
        </div>
      )}
      <ol className="grid gap-3">
        {steps.map((item, index) => (
          <CheckStep key={item.title} n={index + 1} title={item.title} state={item.state}>{item.body}</CheckStep>
        ))}
      </ol>
    </section>
  );
}
