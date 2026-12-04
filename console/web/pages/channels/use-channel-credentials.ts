import { useState, type FormEvent } from "react";
import { useAsyncAction } from "@/hooks/use-async-action";
import { api, type Channel } from "@/lib/api";
import { revealFirstInvalid, revealRefusal } from "@/lib/focus";
import { channelPath, credentialProblem, credentialRefusal, type CredentialRefusal } from "./shared";

/** Editing an input clears the server refusal beside it. */
export function useCredentialInput(refused: boolean, clearRefusal: () => void) {
  const [value, setValue] = useState("");
  const change = (next: string) => {
    setValue(next);
    if (refused) clearRefusal();
  };
  return [value, change] as const;
}

export function useChannelCredentials(channel: Channel, kind: "slack" | "telegram", missingToken: string, onSaved: (channel: Channel) => void) {
  const [refused, setRefused] = useState<CredentialRefusal>();
  const [botToken, changeToken] = useCredentialInput(refused?.field === "botToken", () => setRefused(undefined));
  const [signingSecret, changeSecret] = useCredentialInput(refused?.field === "signingSecret", () => setRefused(undefined));
  const [checked, setChecked] = useState(false);
  const { busy, error, setError, run } = useAsyncAction();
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
    if (tokenProblem || secretProblem) {
      setError(undefined);
      revealFirstInvalid(form);
      return;
    }
    await run(async () => {
      const credentials = slack ? { botToken: botToken.trim(), signingSecret: signingSecret.trim() } : { botToken: botToken.trim() };
      onSaved(await api<Channel>(channelPath(channel.id), { method: "PATCH", body: { credentials } }));
    }, message => {
      const refusal = credentialRefusal(kind, message);
      revealRefusal(form, () => {
        if (refusal?.field) setRefused(refusal);
        else setError(refusal?.message ?? message);
      });
    });
  }

  return { botToken, signingSecret, tokenError, secretError, error, busy, submit, changeToken, changeSecret };
}
