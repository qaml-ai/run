import { useRef, useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ErrorAlert } from "@/components/common";
import { api, type Channel } from "@/lib/api";
import { revealFirstInvalid, revealRefusal } from "@/lib/focus";
import {
  channelPath, ExternalButton, botFather, invalidProps, Field, credentialProblem, credentialRefusal, type CredentialRefusal,
  SecretInput,
} from "./shared";

// ---- reconnect a channel its platform turned off

export type ReconnectReason = "signature" | "reinstall" | "token";

/**
 * A channel Slack or Telegram turned off (the app was uninstalled, its token revoked) comes back with a new bot token.
 * The API takes a channel's credentials whole, so Slack's signing secret goes with the token.
 */
export function ReconnectDialog({ channel, reason, onClose, onReconnected }: {
  channel: Channel;
  /** Why keys are being updated: bad signing secret, reinstall issued a new token, or failed token check. */
  reason?: ReconnectReason;
  onClose: () => void;
  onReconnected: (channel: Channel) => void;
}) {
  const slack = channel.adapter === "slack";
  const kind = slack ? "slack" : "telegram";
  const tokenRef = useRef<HTMLInputElement>(null);
  const [botToken, setBotToken] = useState("");
  const [signingSecret, setSigningSecret] = useState("");
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  // What the platform (or the API's own check) said about the keys, beside the field it's about. Anything else goes
  // above them.
  const [refused, setRefused] = useState<CredentialRefusal>();
  const [error, setError] = useState<string>();
  const tokenId = `reconnect-token-${channel.id}`;
  const secretId = `reconnect-secret-${channel.id}`;
  const tokenProblem = credentialProblem(kind, "botToken", botToken, slack ? "Paste the new bot token. It starts with xoxb-." : "Paste the new bot token from @BotFather.");
  const secretProblem = slack ? credentialProblem(kind, "signingSecret", signingSecret, "Paste the app's signing secret.") : undefined;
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
      const credentials = slack ? { botToken: botToken.trim(), signingSecret: signingSecret.trim() } : { botToken: botToken.trim() };
      onReconnected(await api<Channel>(channelPath(channel.id), { method: "PATCH", body: { credentials } }));
    } catch (caught) {
      const message = (caught as Error).message;
      const refusal = credentialRefusal(kind, message);
      revealRefusal(form, () => {
        if (refusal?.field) setRefused(refusal);
        else setError(refusal?.message ?? message);
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent mobile="sheet" initialFocus={tokenRef}>
        <form onSubmit={submit} noValidate className="grid gap-5">
          <DialogHeader>
            <DialogTitle>
              {reason === "signature"
                ? `Paste ${channel.name}'s Slack keys again`
                : reason === "reinstall" || reason === "token"
                  ? `Update ${channel.name}'s Slack keys`
                  : `Reconnect ${channel.name} to ${slack ? "Slack" : "Telegram"}`}
            </DialogTitle>
            <DialogDescription>
              {reason === "signature"
                ? "Slack's messages reach this channel, but their signature doesn't match its signing secret. Copy the bot token and the signing secret from your app's pages in Slack, and paste both here."
                : reason === "reinstall"
                  ? "If reinstalling your Slack app issued a new bot token, paste the bot token and signing secret from your app's pages in Slack."
                  : reason === "token"
                    ? "Slack didn't accept this channel's bot token. Copy the bot token and signing secret from your app's pages in Slack, and paste both here."
                    : slack
                      ? "Slack stopped accepting this channel's bot token. Reinstall your app from its page in Slack, then paste the new bot token and signing secret here."
                      : "Telegram stopped accepting this channel's bot token. Get a new one from BotFather, then paste it here."}
            </DialogDescription>
          </DialogHeader>
          <ErrorAlert error={error} title="Nothing was saved" className="mb-0" />
          {/* The app's own page, not the manifest link: that would make a second app. */}
          {slack && <div><ExternalButton href="https://api.slack.com/apps" variant="outline">Open your Slack apps</ExternalButton></div>}
          <Field
            id={tokenId}
            label="Bot token"
            error={tokenError}
            help={slack
              ? <>In the app, under <strong className="font-medium">OAuth &amp; Permissions</strong>{reason === "signature" || reason === "token" ? "" : ", after you reinstall it"}.</>
              : <>Send <code className="text-foreground font-mono">/token</code> to {botFather} and pick this bot.</>}
          >
            <SecretInput
              ref={tokenRef}
              id={tokenId}
              placeholder={slack ? "xoxb-…" : "123456789:AA…"}
              value={botToken}
              {...invalidProps(tokenError, tokenId)}
              onChange={event => {
                setBotToken(event.target.value);
                if (refused?.field === "botToken") setRefused(undefined);
              }}
            />
          </Field>
          {slack && (
            <Field id={secretId} label="Signing secret" error={secretError} help={<>In the app, under <strong className="font-medium">Basic Information</strong>.</>}>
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
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={busy}>
              {busy && <Loader2 data-icon="inline-start" className="animate-spin" />}{reason ? "Save the keys" : "Reconnect"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
