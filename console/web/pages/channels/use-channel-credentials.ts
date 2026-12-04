import { useState, type FormEvent } from "react";
import { api, type Channel } from "@/lib/api";
import { revealFirstInvalid, revealRefusal } from "@/lib/focus";
import { channelPath, credentialProblem, credentialRefusal, type CredentialRefusal } from "./shared";

export function useChannelCredentials(channel: Channel, kind: "slack" | "telegram", missingToken: string, onSaved: (channel: Channel) => void) {
  const [botToken, setBotToken] = useState("");
  const [signingSecret, setSigningSecret] = useState("");
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<CredentialRefusal>();
  const [error, setError] = useState<string>();
  const slack = kind === "slack";
  const tokenProblem = credentialProblem(kind, "botToken", botToken, missingToken);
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
      onSaved(await api<Channel>(channelPath(channel.id), { method: "PATCH", body: { credentials } }));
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

  return {
    botToken, signingSecret, tokenError, secretError, error, busy, submit,
    changeToken(value: string) {
      setBotToken(value);
      if (refused?.field === "botToken") setRefused(undefined);
    },
    changeSecret(value: string) {
      setSigningSecret(value);
      if (refused?.field === "signingSecret") setRefused(undefined);
    },
  };
}
