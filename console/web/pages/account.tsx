import { useState, type ReactNode } from "react";
import { Github, KeyRound, Loader2, LogOut } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { CopyButton, ErrorAlert, PageHeader } from "@/components/common";
import { accountName } from "@/components/signed-in-as";
import { GoogleMark } from "@/components/ui/logo";
import { SettingsRow, SettingsRows, SettingsSection, SettingsSections } from "@/components/settings-section";
import { LinkPreviousAccount, LinkPreviousAccountResult } from "@/components/v1-migration";
import { StatusBadge } from "@/components/status";
import { EmailVerification } from "@/components/verify-email";
import { ChangePassword } from "@/components/change-password";
import { api, canonicalApiOrigin, type Me } from "@/lib/api";
import { Link } from "@/lib/router";
import { planLabel } from "@/lib/status";
import { useLimits } from "@/lib/client/limits";
import { usePreview } from "@/lib/preview";

const LINK = "text-foreground decoration-foreground/30 hover:decoration-foreground underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

const SIGN_IN: Record<NonNullable<Me["signIn"]>, { icon: ReactNode; label: string }> = {
  github: { icon: <Github className="size-3.5" aria-hidden="true" />, label: "via GitHub" },
  google: { icon: <GoogleMark className="size-3.5" />, label: "via Google" },
  password: { icon: <KeyRound className="size-3.5" aria-hidden="true" />, label: "with a password" },
};

function Copyable({ value, label }: { value: string; label: string }) {
  return (
    <span className="flex min-w-0 items-center gap-1">
      <code className="min-w-0 font-mono text-[13px] break-all">{value}</code>
      <CopyButton value={value} label={label} className="shrink-0" />
    </span>
  );
}

/** The preview has no plans: the account's real concurrency limit, and the way to raise it. */
function SessionLimitRow() {
  const { data, error } = useLimits();
  const limit = data?.concurrentSessions.limit;
  return (
    <SettingsRow label="Sessions at the same time">
      {data ? <span className="font-medium tabular-nums">{limit == null ? "No limit" : limit.toLocaleString("en-US")}</span>
        : error ? <span className="text-muted-foreground">Couldn't load your limit</span> : <Skeleton className="h-4 w-8" />}
      {limit != null && <>
        <span aria-hidden="true" className="text-muted-foreground">·</span>
        <Link to="settings/billing?from=limit" className={LINK}>Raise your limit</Link>
      </>}
    </SettingsRow>
  );
}

export function AccountPage({ me }: { me: Me }) {
  const preview = usePreview();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const apiBase = `${canonicalApiOrigin()}/v2`;
  const address = me.email ?? me.login;
  const via = me.signIn ? SIGN_IN[me.signIn] : undefined;
  const password = me.signIn === "password";

  async function signOut() {
    setBusy(true);
    setError(undefined);
    try {
      await api("/console/auth/logout", { method: "POST", body: {} });
      location.assign("/console/");
    } catch (caught) {
      setError((caught as Error).message);
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader
        title="Account"
        info="Your code calls the API endpoint with an API key. Support may ask for your Account ID."
        docs="quickstart"
        description="Who you're signed in as, and the details your code needs."
      />
      <LinkPreviousAccountResult className="mb-6" />
      <SettingsSections>
        <SettingsSection title="Profile" description={preview ? "Who you're signed in as, and how much your account can run." : "Who you're signed in as, and your account's plan."}>
          <SettingsRows>
            {/* `/v2/me` names the team this session acts in, not the person (the API has no person's name), so the
                preview shows who by their address, then the team by its name. */}
            {!(preview && me.team) && <SettingsRow label="Name"><span className="font-medium">{accountName(me)}</span></SettingsRow>}
            {address && (
              <SettingsRow label={me.email ? "Email" : "GitHub"}>
                <span className="break-all">{address}</span>
                {via && <span className="text-muted-foreground inline-flex items-center gap-1.5">{via.icon}{via.label}</span>}
                {/* A password account's address: Verified, or Not verified with Send link. */}
                {me.email && <EmailVerification me={me} />}
              </SettingsRow>
            )}
            {preview && me.team && <SettingsRow label="Team"><span className="font-medium">{me.team.name}</span></SettingsRow>}
            {/* The plan's limits and the credit live on Billing; this row is the way there. */}
            {preview ? <SessionLimitRow /> : <SettingsRow label="Plan">
              <StatusBadge tone="outline">{planLabel(me.tier)}</StatusBadge>
              <span aria-hidden="true" className="text-muted-foreground">·</span>
              <Link to="settings/billing" className={LINK}>See limits and credit in Billing</Link>
            </SettingsRow>}
          </SettingsRows>
        </SettingsSection>

        <SettingsSection title="For your code" description="Your code sends its requests to this endpoint. Support may ask for your Account ID.">
          <SettingsRows>
            <SettingsRow label="API endpoint"><Copyable value={apiBase} label="Copy API endpoint" /></SettingsRow>
            <SettingsRow label="Account ID"><Copyable value={me.tenantId} label="Copy Account ID" /></SettingsRow>
          </SettingsRows>
        </SettingsSection>

        <SettingsSection
          title="Sign-in"
          description={password
            ? "Change your password, sign out of this browser, or bring in an account you used before."
            : "Sign out of this browser, or bring in an account you used before."}
        >
          <SettingsRows>
            {/* Google and GitHub sign-ins have no password here to change. */}
            {password && <SettingsRow label="Password" action><ChangePassword email={me.email} /></SettingsRow>}
            <SettingsRow label="This browser" action>
              <span>Your API keys keep working after you sign out.</span>
              <Button variant="outline" disabled={busy} onClick={() => void signOut()}>
                {busy ? <Loader2 className="animate-spin" /> : <LogOut />}Sign out
              </Button>
            </SettingsRow>
            {/* Last and quiet: most accounts never had a previous one. */}
            <SettingsRow label="Previous account" action><LinkPreviousAccount /></SettingsRow>
          </SettingsRows>
          <ErrorAlert error={error} title="Sign-out didn't finish" className="mb-0" />
        </SettingsSection>
      </SettingsSections>
    </>
  );
}
