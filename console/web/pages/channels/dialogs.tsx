import { useRef } from "react";
import { Dialog, DialogContent, DialogDescription, DialogFormActions, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ErrorAlert } from "@/components/common";
import type { Channel } from "@/lib/api";
import { SecretField } from "./fields";
import { ExternalButton, botFather } from "./shared";
import { useChannelCredentials } from "./use-channel-credentials";

/**
 * A channel Slack or Telegram turned off (the app was uninstalled, its token revoked) comes back with a new bot token.
 * The API takes a channel's credentials whole, so Slack's signing secret goes with the token.
 */
export function ReconnectDialog({ channel, reason, onClose, onReconnected }: {
  channel: Channel;
  /** "signature": the channel is on, but Slack's requests fail the signing-secret check. */
  reason?: "signature";
  onClose: () => void;
  onReconnected: (channel: Channel) => void;
}) {
  const slack = channel.adapter === "slack";
  const kind = slack ? "slack" : "telegram";
  const tokenRef = useRef<HTMLInputElement>(null);
  const { botToken, signingSecret, tokenError, secretError, error, busy, submit, changeToken, changeSecret } =
    useChannelCredentials(channel, kind, slack ? "Paste the new bot token. It starts with xoxb-." : "Paste the new bot token from @BotFather.", onReconnected);
  const tokenId = `reconnect-token-${channel.id}`;
  const secretId = `reconnect-secret-${channel.id}`;

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent mobile="sheet" initialFocus={tokenRef}>
        <form onSubmit={submit} noValidate className="grid gap-5">
          <DialogHeader>
            <DialogTitle>{reason === "signature" ? `Paste ${channel.name}'s Slack keys again` : `Reconnect ${channel.name} to ${slack ? "Slack" : "Telegram"}`}</DialogTitle>
            <DialogDescription>
              {reason === "signature"
                ? "Slack's messages reach this channel, but their signature doesn't match its signing secret. Copy the bot token and the signing secret from your app's pages in Slack, and paste both here."
                : slack
                  ? "Slack stopped accepting this channel's bot token. Reinstall your app from its page in Slack, then paste the new bot token and signing secret here."
                  : "Telegram stopped accepting this channel's bot token. Get a new one from BotFather, then paste it here."}
            </DialogDescription>
          </DialogHeader>
          <ErrorAlert error={error} title="Nothing was saved" className="mb-0" />
          {/* The app's own page, not the manifest link: that would make a second app. */}
          {slack && <div><ExternalButton href="https://api.slack.com/apps" variant="outline">Open your Slack apps</ExternalButton></div>}
          <SecretField
            id={tokenId} kind={kind} field="botToken" inputRef={tokenRef} value={botToken} error={tokenError} onChange={changeToken}
            help={slack
              ? <>In the app, under <strong className="font-medium">OAuth &amp; Permissions</strong>{reason === "signature" ? "" : ", after you reinstall it"}.</>
              : <>Send <code className="text-foreground font-mono">/token</code> to {botFather} and pick this bot.</>}
          />
          {slack && (
            <SecretField id={secretId} kind={kind} field="signingSecret" value={signingSecret} error={secretError} onChange={changeSecret}
              help={<>In the app, under <strong className="font-medium">Basic Information</strong>.</>} />
          )}
          <DialogFormActions busy={busy} onCancel={onClose}>{reason === "signature" ? "Save the keys" : "Reconnect"}</DialogFormActions>
        </form>
      </DialogContent>
    </Dialog>
  );
}
