import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, Info, TriangleAlert } from "lucide-react";
import { onStarterCredit } from "@/components/billing-banner";
import { useApi, type Billing, type ProviderEntry } from "@/lib/api";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Dot, LINK as ACTION_LINK } from "./parts";

const LINK = "text-foreground underline underline-offset-4";

/** "Add credit or use your own model key to run models.", with both ways out as links. */
function CreditWays() {
  return (
    <>
      <Link className={LINK} to="settings/billing?add=credit">Add credit</Link> or{" "}
      <Link className={LINK} to="models">use your own model key</Link> to run models.
    </>
  );
}
/** Out of credit, beside what it stops (step 1's Send, step 3's run): what to do about it. */
export function OutOfCredit({ id, blocked, admin = true }: { id?: string; blocked: boolean; admin?: boolean }) {
  return (
    <p id={id} className="flex items-start gap-2 text-[13px]/5">
      {blocked
        ? <TriangleAlert aria-hidden="true" className="text-destructive mt-0.5 size-4 shrink-0" />
        : <Info aria-hidden="true" className="text-muted-foreground mt-0.5 size-4 shrink-0" />}
      <span className={cn(!blocked && "text-muted-foreground")}>{blocked && <>You&apos;re out of credit. </>}{admin ? <CreditWays /> : MEMBER_CREDIT}</span>
    </p>
  );
}

/** Share the step icon and text columns. Keep the actions together when they wrap. */
export function NoticeRow({ children, actions, kind = "warning", title, className }: {
  children: ReactNode; actions?: ReactNode; kind?: "question" | "cancelled" | "warning"; title?: string; className?: string;
}) {
  return (
    <div role={kind === "warning" ? "alert" : "status"} className={cn("text-foreground flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px]/5", className)}>
      <div className={cn("flex min-w-0 items-start gap-2.5", title && "flex-1")}>
        <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
          {kind === "warning"
            ? <TriangleAlert aria-hidden="true" className="text-destructive size-4" />
            : <Dot tone={kind === "question" ? "waiting" : "idle"} />}
        </span>
        <span title={title} className={cn("min-w-0", title ? "truncate" : "[overflow-wrap:anywhere]")}>{children}</span>
      </div>
      {actions && <div className="ml-auto flex flex-wrap items-center gap-x-4 gap-y-2">{actions}</div>}
    </div>
  );
}

export function ExternalAction({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Button size="sm" render={<a href={href} target="_blank" rel="noopener noreferrer" />}>
      {children}<ArrowUpRight aria-hidden="true" data-icon="inline-end" />
    </Button>
  );
}

export function AddCredit() {
  return <ExternalAction href="/console/settings/billing?add=credit">Add credit</ExternalAction>;
}

export const MEMBER_CREDIT = "Agents on included models can't run until an admin adds more.";

export function CreditNotice({ fullWidth = false }: { fullWidth?: boolean }) {
  const { admin, blocked } = useFunding();
  if (!blocked) return null;
  return (
    <NoticeRow className={cn("border bg-card px-4 py-3", fullWidth ? "w-full" : "max-w-xl")} actions={admin && <>
      <AddCredit />
      <span>or <Link to="models" className={ACTION_LINK}>use your own model key</Link></span>
    </>}>
      You&apos;re out of credit.{!admin && " " + MEMBER_CREDIT}
    </NoticeRow>
  );
}

export const fundingError = (error: unknown) => {
  const code = (error as { code?: string } | null)?.code;
  return code === "insufficient_credits" || code === "monthly_cap_exceeded";
};

export interface Funding {
  ready: boolean;
  admin?: boolean;
  blocked?: boolean;
  submit<T>(work: (billing: Billing) => Promise<T>): Promise<T>;
  settled(error?: unknown): Promise<void>;
}

const Context = createContext<Funding | undefined>(undefined);
export const useFunding = () => useContext(Context)!;

export function FundingProvider({ billing, admin, reload, children }: {
  billing?: Billing; admin: boolean; reload?: () => unknown; children: ReactNode;
}) {
  const [refusal, setRefusal] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  const generation = useRef(0);
  const internal = billing?.monthlyCapControl?.selfServe === false;
  const capped = !!billing && billing.monthlyCapUsd > 0 && (billing.monthSpendUsd ?? 0) >= billing.monthlyCapUsd;
  const platform = !!billing && (internal || billing.balanceUsd > 0 || onStarterCredit(billing));
  const checkOwn = !platform && !!billing;
  const providers = useApi<{ providers: ProviderEntry[] }>(checkOwn ? "/v2/providers" : undefined);
  const model = billing && (onStarterCredit(billing) ? billing.starterCreditModel : billing.defaultModel);
  // The session can use a different provider than the account default. Only the worker can price that run.
  const keys = checkOwn ? providers.data?.providers.filter(row => row.provider !== "context" && row.provider !== "firecrawl") : undefined;
  const noFunding = checkOwn && !providers.loading && !providers.error && keys?.length === 0;
  const signature = JSON.stringify([billing?.balanceUsd, billing?.starterCreditUsd, billing?.infraCreditUsd,
    billing?.monthlyCapUsd, capped, model, keys?.map(row => [row.provider, row.updatedAt])]);
  const blocked = !!billing && (refusal === signature || noFunding);
  const ready = !!billing && !refreshing && !blocked && (platform || !providers.loading && !!(keys || providers.error));

  // A top-up or a cap reset can bring the account back to its exact pre-refusal balance.
  useEffect(() => {
    if (billing && refusal && refusal !== signature) setRefusal(undefined);
  }, [billing, refusal, signature]);

  useEffect(() => {
    function refresh() {
      void reload?.();
      if (checkOwn) void providers.reload();
    }
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [reload, checkOwn, providers.reload]);

  async function settled(error?: unknown) {
    if (fundingError(error)) setRefusal(signature);
    const current = ++generation.current;
    setRefreshing(true);
    await Promise.resolve(reload?.()).finally(() => {
      if (current === generation.current) setRefreshing(false);
    });
  }
  async function submit<T>(work: (billing: Billing) => Promise<T>) {
    if (!ready || !billing) throw new Error();
    try {
      return await work(billing);
    } catch (error) {
      if (fundingError(error)) void settled(error);
      throw error;
    }
  }
  return (
    <Context.Provider value={{ ready, admin, blocked, submit, settled }}>
      {children}
    </Context.Provider>
  );
}
