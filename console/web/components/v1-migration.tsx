import { useEffect, useState, type ReactNode } from "react";
import { Check, Github, Info, PackageCheck } from "lucide-react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { GoogleMark } from "@/components/brand";
import { ErrorAlert } from "@/components/common";
import { Tag } from "@/components/status";
import { api, useApi, type ApiToken, type ProviderEntry } from "@/lib/api";
import { formatUsd } from "@/lib/format";
import { Link, usePath } from "@/lib/router";
import { cn } from "@/lib/utils";

interface V1MigrationNoticeEntry {
  v1Tenant: string;
  creditUsd: number;
  definitions: number;
  agents: number;
  schedules: number;
  modelsToChoose: string[];
  secretsToReenter: string[];
  providerKeys: string[];
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/** "a", "a and b", "a, b and c". */
function joined(items: string[]): string {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

const LINK = "text-foreground font-medium underline underline-offset-4";

/** One item of the notice's to-do list: a square while it's left to do, a check (and muted words) once it's done. */
function Todo({ done, children }: { done?: boolean; children: ReactNode }) {
  return (
    <li className={cn("flex items-start gap-2", done && "text-muted-foreground")}>
      <span aria-hidden="true" className="flex h-5 w-3.5 shrink-0 items-center justify-center">
        {done ? <Check className="text-foreground size-3.5" /> : <span className="bg-muted-foreground size-1.5" />}
      </span>
      <span className="min-w-0">
        {children}
        {done && <span className="sr-only"> (done)</span>}
      </span>
    </li>
  );
}

/**
 * One-time notice after a previous (v1) camelRun account moved into this one, at the top of the page's column. Its
 * list ticks from the account's real state: new API keys exist, the provider keys it names are added again. Excluded
 * accounts never get one.
 */
export function V1MigrationBanner() {
  const notice = useApi<{ notice: { entries: V1MigrationNoticeEntry[] } | null }>("/v2/me/v1-migration");
  const [hidden, setHidden] = useState(false);
  const entries = notice.data?.notice?.entries ?? [];
  const showing = !hidden && entries.length > 0;
  // Only while the notice shows: whether new keys exist, and which provider keys are back. Both refresh as you move
  // between pages, so adding a key in Models ticks its line.
  const path = usePath();
  const tokens = useApi<{ tokens: ApiToken[] }>(showing ? "/v2/tokens" : undefined);
  const providers = useApi<{ providers: ProviderEntry[] }>(showing ? "/v2/providers" : undefined);
  const { reload: reloadTokens } = tokens;
  const { reload: reloadProviders } = providers;
  useEffect(() => {
    void reloadTokens();
    void reloadProviders();
  }, [path, reloadTokens, reloadProviders]);
  if (!showing) return null;
  const sum = (pick: (entry: V1MigrationNoticeEntry) => number) => entries.reduce((total, entry) => total + pick(entry), 0);
  const credit = sum(entry => entry.creditUsd);
  const moved = [
    sum(e => e.agents) && plural(sum(e => e.agents), "agent"),
    sum(e => e.definitions) && plural(sum(e => e.definitions), "definition"),
    sum(e => e.schedules) && plural(sum(e => e.schedules), "schedule"),
  ].filter((part): part is string => Boolean(part));
  const models = entries.flatMap(entry => entry.modelsToChoose);
  const secrets = entries.flatMap(entry => entry.secretsToReenter);
  const providerNames = [...new Set(entries.flatMap(entry => entry.providerKeys))];
  const added = new Set((providers.data?.providers ?? []).map(entry => entry.provider));
  const missing = providerNames.filter(provider => !added.has(provider));
  const keysDone = (tokens.data?.tokens.length ?? 0) > 0;
  const providersDone = !!providers.data && missing.length === 0;
  // The provider line names only the keys still to add; once they're all back it names them all, ticked.
  const named = providersDone ? providerNames : missing;
  const extra = credit > 0 ? `${formatUsd(credit)} of unused credit` : undefined;
  const brought = moved.length
    ? `We brought over ${joined(extra ? [...moved, extra] : moved)}.`
    : extra ? `We linked it and brought over ${extra}.` : "We linked it to this account.";

  return (
    <Alert variant="warning" role="status" className="mb-6">
      <PackageCheck />
      <AlertTitle>Your previous camelRun account moved here</AlertTitle>
      <AlertDescription>
        <p>{brought} Old chats didn't move. To finish:</p>
        <ul className="grid gap-1">
          <Todo done={keysDone}>
            <Link to="settings/api-keys" className={LINK}>Create new API keys</Link>. Your old ones don't work here.
          </Todo>
          <Todo done={providersDone}>
            {named.length ? (
              <>Add your {named.map((provider, at) => (
                <span key={provider}>{at > 0 && (at === named.length - 1 ? " and " : ", ")}<Tag className="align-middle">{provider}</Tag></span>
              ))} {named.length === 1 ? "key" : "keys"} again in <Link to="settings/models" className={LINK}>Models</Link>.</>
            ) : (
              <>Add any provider keys you used again in <Link to="settings/models" className={LINK}>Models</Link>.</>
            )}
          </Todo>
          {models.length > 0 && <Todo>Pick a model for {models.join("; ")}.</Todo>}
          {secrets.length > 0 && <Todo>Set these up again, since secrets don't move: {secrets.join("; ")}.</Todo>}
        </ul>
      </AlertDescription>
      <AlertAction className="sm:self-start">
        <Button
          size="sm"
          variant="outline"
          onClick={async () => {
            setHidden(true);
            await api("/v2/me/v1-migration/dismiss", { method: "POST", body: {} }).catch(() => {});
          }}
        >
          Dismiss
        </Button>
      </AlertAction>
    </Alert>
  );
}

const LINK_RESULTS: Record<string, string> = {
  linked: "Your previous account is linked. What moved is listed at the top of the page.",
  none: "We didn't find a previous camelRun account for that sign-in.",
  elsewhere: "That previous account already moved into a different camelRun account.",
  error: "Linking didn't work. Try again in a minute.",
};

/** What happened after "Link it" (the sign-in returns with ?v1link=…), as a notice at the top of Account. */
export function LinkPreviousAccountResult({ className }: { className?: string }) {
  const result = new URLSearchParams(location.search).get("v1link");
  if (!result || !LINK_RESULTS[result]) return null;
  return (
    <Alert role="status" variant={result === "error" ? "destructive" : "default"} className={className}>
      <Info />
      <AlertDescription className="text-foreground">{LINK_RESULTS[result]}</AlertDescription>
    </Alert>
  );
}


/**
 * "Link a previous camelRun account", as one line of Settings › Account: a question and "Link it", which opens a
 * dialog to sign in with the other provider. The same one-time claim then runs into this account.
 */
export function LinkPreviousAccount() {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string>();
  const start = async (provider: "github" | "google") => {
    setError(undefined);
    try {
      const { url } = await api<{ url: string }>(`/console/auth/${provider}`, { method: "POST", body: { link: "v1" } });
      location.assign(url);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  };
  return (
    <>
      <span className="text-muted-foreground">Used camelRun before November 21, 2026 with another sign-in?</span>
      <Button variant="outline" onClick={() => setOpen(true)}>Link it</Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent mobile="sheet">
          <DialogHeader>
            <DialogTitle>Link a previous camelRun account</DialogTitle>
            <DialogDescription>
              Sign in with the account you used before November 21, 2026. Its agents, definitions and unused credit move
              into this account. This works once, and we match the account your provider verifies, never a username.
            </DialogDescription>
          </DialogHeader>
          <ErrorAlert error={error} title="Couldn't start sign-in" className="mb-0" />
          <div className="grid gap-2">
            <Button variant="outline" onClick={() => void start("github")}><Github data-icon="inline-start" />Sign in with GitHub</Button>
            <Button variant="outline" onClick={() => void start("google")}><GoogleMark className="size-3.5" />Sign in with Google</Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
