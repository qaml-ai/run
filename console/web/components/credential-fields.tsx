import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useApi, type CredentialAttachment } from "@/lib/api";
import { Link } from "@/lib/router";

export function CredentialFields({ value, onChange }: {
  value: CredentialAttachment[];
  onChange: (next: CredentialAttachment[]) => void;
}) {
  const [cursor, setCursor] = useState<string>();
  const choices = useApi<{ credentials: { key: string; envName: string; awsRoleArn?: string }[]; next: string | null }>(
    cursor === undefined ? undefined : `/v2/credentials?limit=100${cursor ? "&cursor=" + encodeURIComponent(cursor) : ""}`,
  );
  const next = choices.data?.next;
  return (
    <div className="grid gap-2 text-[13px]/5">
      <p className="text-muted-foreground">
        Attach a saved <Link className="text-foreground underline" to="integrations/credentials">credential</Link> by name.
        The sandbox gets a placeholder. The gateway inserts secrets or signs AWS requests only for allowed hosts.
      </p>
      {value.map((item, i) => item.credential && (
        <div className="flex items-center justify-between gap-2" key={i}>
          <span className="truncate font-mono">{item.credential}{item.env && ` as ${item.env}`}</span>
          <Button type="button" variant="ghost" size="sm" aria-label={`Detach ${item.credential}`}
            onClick={() => onChange(value.filter(other => other !== item))}>Detach</Button>
        </div>
      ))}
      {cursor === undefined ? (
        <Button className="w-fit" type="button" variant="outline" onClick={() => setCursor("")}>Attach credential</Button>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Select value="" onValueChange={credential => {
            if (credential) { onChange([...value, { credential }]); setCursor(undefined); }
          }}>
            <SelectTrigger aria-label="Credential to attach" disabled={choices.loading || !!choices.error}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="">{choices.loading ? "Loading…" : !choices.data?.credentials.length ? "No saved credentials" : "Choose credential"}</SelectItem>
              {choices.data?.credentials.map(c => (
                <SelectItem key={c.key} value={c.key} disabled={value.some(v => v.credential === c.key)}>{c.key} · {c.envName}{c.awsRoleArn && " · AWS role"}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          {choices.error && <p role="alert">{choices.error.message}</p>}
          {cursor && <Button type="button" variant="ghost" onClick={() => setCursor("")}>First page</Button>}
          {next && <Button type="button" variant="ghost" onClick={() => setCursor(next)}>Next page</Button>}
        </div>
      )}
    </div>
  );
}

export function McpCredential({ name, attachments, value, onChange, replacesHeader }: {
  name: string;
  attachments: CredentialAttachment[];
  value: string;
  onChange: (credential: string) => void;
  replacesHeader?: boolean;
}) {
  const names = new Set(attachments.flatMap(a => a.credential ? [a.credential] : []));
  if (!value && !names.size) return null;
  return (
    <div className="grid gap-1.5 text-[13px]/5">
      <span>{name} bearer credential</span>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger aria-label={`${name} bearer credential`}><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="">{replacesHeader ? "Saved header" : "None"}</SelectItem>
          {value && !names.has(value) && <SelectItem value={value}>{value}</SelectItem>}
          {[...names].map(key => <SelectItem key={key} value={key}>{key}</SelectItem>)}
        </SelectContent>
      </Select>
      {replacesHeader && <p className="text-muted-foreground">Selecting a credential replaces the saved Authorization header.</p>}
    </div>
  );
}
