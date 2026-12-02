import { type Channel, type ChannelPairing } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { ownerNeeded, CopyField, LiveLine, ExternalButton } from "./shared";

// ---- pairing

/**
 * A pairing code this page holds: the API shows a code once (when it's made), so the page keeps it while it's open.
 * `repair`: made while someone was already paired (someone else pairing in their place).
 */
export type HeldCode = ChannelPairing & { madeAt?: number; repair?: boolean };

/**
 * The code a create, connect, turn-on or save response came with. The API makes one whenever nobody is paired, in every
 * mode; the page keeps it only where pairing decides who gets in (Only me, My domain). Elsewhere pairing is optional,
 * and a code is made when the person asks for one.
 */
export const heldCode = (channel: Channel): HeldCode | undefined => channel.pairingCode && ownerNeeded(channel)
  ? { code: channel.pairingCode, expiresAt: channel.pairingExpiresAt ?? 0, pairUrl: channel.pairUrl ?? null, madeAt: Date.now(), repair: false }
  : undefined;

/** Who the owner is, in words: an address is shown, a platform's user id never is. */
export function ownerWords(channel: Channel, owner: string) {
  if (owner.includes("@")) return owner;
  return `your ${channel.adapter === "slack" ? "Slack" : "Telegram"} account`;
}

/** Who pairs, as the API defines it: only the owner pairs; the people it lets in never do. */
export function whoPairs(channel: Channel, repairing: boolean): string {
  const you = channel.adapter === "email" ? "which address is yours" : `which ${channel.adapter === "slack" ? "Slack" : "Telegram"} account is you`;
  if (repairing) return "A new code lets someone else pair. Whoever sends it first becomes the owner in your place.";
  switch (channel.access?.mode) {
    case "allowlist": return `Pairing tells camelRun ${you}, so you can use it too. The people on the list don't pair.`;
    case "workspace": return "Pairing tells camelRun which address is yours. Everyone at its domain can then write to it.";
    default: return `Pairing tells camelRun ${you}, so Only me works. Other people don't pair.`;
  }
}

/** The code, shown once, with exactly what to send; and a live line until it's used. */
export function PairingPanel({ channel, pairing }: { channel: Channel; pairing: ChannelPairing }) {
  const message = `pair ${pairing.code}`;
  return (
    <div id={`pairing-${channel.id}`} tabIndex={-1} aria-label="Pairing code" className="bg-card grid gap-3 border p-3.5 outline-none">
      {channel.adapter === "telegram" && pairing.pairUrl ? (
        <>
          <div><ExternalButton href={pairing.pairUrl}>Open the bot to pair</ExternalButton></div>
          <p className="text-muted-foreground text-xs/4 text-pretty">
            It opens Telegram, where you press Start and the code is sent for you. Or send the bot this message yourself:
          </p>
          <CopyField value={message} copyLabel="Copy the pairing message" />
        </>
      ) : channel.adapter === "email" ? (
        <>
          <p className="text-[13px]/5">From your own address, send it an email with this subject:</p>
          <CopyField value={message} copyLabel="Copy the subject" />
          {pairing.pairUrl && <div><ExternalButton href={pairing.pairUrl} variant="outline" size="sm">Write the email</ExternalButton></div>}
        </>
      ) : (
        <>
          <p className="text-[13px]/5">In Slack, send the app this direct message:</p>
          <CopyField value={message} copyLabel="Copy the pairing message" />
        </>
      )}
      <LiveLine>Waiting for you to send the code…</LiveLine>
      {pairing.expiresAt > 0 && <p className="text-muted-foreground text-xs/4">The code works once, until {formatDateTime(pairing.expiresAt)}.</p>}
    </div>
  );
}
