import { useState } from "react";
import { Banner } from "@/components/banner";
import { Button } from "@/components/ui/button";
import { api, formatUsd, useApi } from "@/lib/api";
import { Link } from "@/lib/router";

interface V1MigrationNoticeEntry {
  v1Tenant: string;
  creditUsd: number;
  definitions: number;
  agents: number;
  schedules: number;
  webhooks: number;
  modelsToChoose: string[];
  secretsToReenter: string[];
  providerKeys: string[];
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/** One-time notice after a previous (v1) camelRun account moved into this one. Excluded accounts never get one. */
export function V1MigrationBanner() {
  const notice = useApi<{ notice: { entries: V1MigrationNoticeEntry[] } | null }>("/v2/me/v1-migration");
  const [hidden, setHidden] = useState(false);
  const entries = notice.data?.notice?.entries ?? [];
  if (hidden || !entries.length) return null;
  const sum = (pick: (entry: V1MigrationNoticeEntry) => number) => entries.reduce((total, entry) => total + pick(entry), 0);
  const credit = sum(entry => entry.creditUsd);
  const moved = [
    sum(e => e.definitions) && plural(sum(e => e.definitions), "definition"),
    sum(e => e.agents) && plural(sum(e => e.agents), "agent"),
    sum(e => e.schedules) && plural(sum(e => e.schedules), "schedule"),
    sum(e => e.webhooks) && plural(sum(e => e.webhooks), "webhook"),
  ].filter(Boolean);
  const models = entries.flatMap(entry => entry.modelsToChoose);
  const secrets = entries.flatMap(entry => entry.secretsToReenter);
  const providers = [...new Set(entries.flatMap(entry => entry.providerKeys))];
  return (
    <Banner>
      <div className="flex max-w-3xl flex-col gap-1 py-1">
        <strong>Your previous camelRun account moved here.</strong>
        <span>
          {moved.length ? `We brought over ${moved.join(", ")}` : "We linked it to this account"}
          {credit > 0 ? ` and ${formatUsd(credit)} of unused credit.` : "."}
        </span>
        <span>
          Old API keys don't work here: <Link to="tokens" className="underline">create new API keys</Link>.{" "}
          {providers.length
            ? <>Re-enter your provider keys ({providers.join(", ")}) under <Link to="models" className="underline">Models</Link>. </>
            : "Re-enter any provider keys you used. "}
          Old chats are not available.
        </span>
        {models.length > 0 && <span>Choose a model for: {models.join("; ")}.</span>}
        {secrets.length > 0 && <span>Set up again (secrets don't move): {secrets.join("; ")}.</span>}
      </div>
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
    </Banner>
  );
}

const LINK_RESULTS: Record<string, string> = {
  linked: "Your previous account is linked. What moved is listed at the top of the page.",
  none: "No previous camelRun account was found for that sign-in.",
  elsewhere: "That previous account was already moved into a different camelRun account.",
  error: "Linking failed. Try again in a minute.",
};

/** "Link a previous camelRun account": sign in with the other provider; the same one-time claim runs into this account. */
export function LinkPreviousAccount() {
  const [error, setError] = useState<string>();
  const result = new URLSearchParams(location.search).get("v1link");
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
    <section className="bg-card mb-6 border p-5">
      <h2 className="text-base font-semibold">Link a previous camelRun account</h2>
      <p className="text-muted-foreground mt-1 mb-4 max-w-2xl text-sm">
        Used camelRun before November 21, 2026 with a different sign-in? Sign in with it here and its agents, definitions and
        unused credit move into this account, once. Matching uses the provider's verified identity, never a username.
      </p>
      {result && LINK_RESULTS[result] && <p className="mb-3 text-sm">{LINK_RESULTS[result]}</p>}
      {error && <p className="text-destructive mb-3 text-sm">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={() => void start("github")}>Sign in with GitHub</Button>
        <Button size="sm" variant="outline" onClick={() => void start("google")}>Sign in with Google</Button>
      </div>
    </section>
  );
}
