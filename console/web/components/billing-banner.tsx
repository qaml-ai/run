import { ChevronRight, Info, TriangleAlert } from "lucide-react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { buttonVariants } from "@/components/ui/button";
import { type Billing } from "@/lib/api";
import { formatUsd } from "@/lib/format";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";

/** Under $2 the credit row says "low"; at $0 agents on included models stop. */
const LOW_USD = 2;
/** Starter credit reads as low under 20 cents. */
export const STARTER_LOW_USD = 0.2;
/** The one model starter credit pays for when the API doesn't name it. */
export const STARTER_MODEL = "azure/gpt-6-luna";

/** Free credit for the running time of agents that use the account's own model key (GET /v2/billing). */
const infraCredit = (billing: Billing) => Math.max(0, billing.infraCreditUsd ?? 0);

/** A new account's starter credit: it pays for agents on one model only (`starterCreditModel`). */
export const starterCredit = (billing: Billing) => Math.max(0, billing.starterCreditUsd ?? 0);

/** No credit of its own yet, but starter credit left: agents on the starter model still run, and that's the figure to show. */
export const onStarterCredit = (billing: Billing) => billing.balanceUsd <= 0 && starterCredit(billing) > 0;

type CreditState = "ok" | "low" | "empty";
const creditState = (billing: Billing): CreditState =>
  onStarterCredit(billing)
    ? starterCredit(billing) <= STARTER_LOW_USD ? "low" : "ok"
    : billing.balanceUsd <= 0 ? "empty" : billing.balanceUsd < LOW_USD ? "low" : "ok";

/** The credit the sidebar shows: starter credit while an account runs on it, otherwise its own. */
const shown = (billing: Billing) =>
  onStarterCredit(billing) ? { label: "Starter credit", amount: starterCredit(billing) } : { label: "Credit", amount: billing.balanceUsd };

/**
 * The red pixel: low credit, or none left with nothing else to run on. An empty balance with free credit
 * for your own model key is calmer: agents on that key still run.
 */
const warns = (billing: Billing) => {
  const state = creditState(billing);
  return state === "low" || (state === "empty" && infraCredit(billing) === 0);
};

const Pixel = () => <span aria-hidden="true" className="bg-destructive size-1.5 shrink-0" />;

/**
 * The sidebar's credit row: one line, links to Settings › Billing. Empty adds an Add credit button, except on Billing
 * itself (`addCredit={false}`), where the page's Credit panel is the one place.
 */
export function CreditRow({ billing, addCredit = true }: { billing?: Billing; addCredit?: boolean }) {
  if (!billing) {
    return <div className="flex h-8 items-center px-2.5 text-[13px]"><span className="text-muted-foreground">Credit</span></div>;
  }
  const state = creditState(billing);
  const credit = shown(billing);
  const label = <span className="text-muted-foreground">{credit.label}</span>;
  const figure = (
    <span className="ml-auto flex items-center gap-1.5 font-mono tabular-nums">
      {warns(billing) && <Pixel />}
      {formatUsd(credit.amount)}
      {state === "low" && <span className="text-muted-foreground font-sans">· low</span>}
    </span>
  );
  if (state === "empty" && addCredit) {
    return (
      <div className="flex h-8 items-center gap-3 pl-2.5 text-[13px]">
        {label}
        {figure}
        <Link to="settings/billing?add=credit" className={cn(buttonVariants({ size: "sm", variant: "outline" }))}>
          Add credit
        </Link>
      </div>
    );
  }
  return (
    <Link
      to="settings/billing"
      className="hover:bg-muted focus-visible:ring-ring flex h-8 items-center gap-2 pr-1.5 pl-2.5 text-[13px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset"
    >
      {label}
      {figure}
      <ChevronRight aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
    </Link>
  );
}

/** The mobile top bar's credit chip: the figure, with the red pixel when it needs attention. */
export function CreditChip({ billing }: { billing?: Billing }) {
  if (!billing) return null;
  const state = creditState(billing);
  const credit = shown(billing);
  return (
    <Link
      to="settings/billing"
      aria-label={`${credit.label} ${formatUsd(credit.amount)}${state === "low" ? ", low" : ""}`}
      className="border-border hover:bg-muted focus-visible:ring-ring flex h-8 items-center gap-1.5 border px-2.5 font-mono text-[13px] tabular-nums outline-none transition-colors focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
    >
      {warns(billing) && <Pixel />}
      <span className="text-muted-foreground font-sans">{credit.label}</span>
      {formatUsd(credit.amount)}
    </Link>
  );
}

/**
 * The one balance notice, at the top of the page's column (where the v1-migration notice sits too) when credit has run
 * out, or when a new account's starter credit is nearly gone. Low credit of its own only changes the sidebar row.
 * Billing hides it: that page says the same thing beside the balance.
 */
export function BalanceAlert({ billing, hide }: { billing?: Billing; hide?: boolean }) {
  if (!billing || hide) return null;
  if (onStarterCredit(billing)) {
    // Starter credit still pays for its one model: quiet until it's nearly spent.
    if (creditState(billing) !== "low") return null;
    return (
      <Alert variant="warning" className="mb-6">
        <Info />
        <AlertTitle>Your starter credit is nearly spent</AlertTitle>
        <AlertDescription>
          <span className="font-mono">{formatUsd(starterCredit(billing))}</span> left for agents on{" "}
          <span className="font-mono">{billing.starterCreditModel ?? STARTER_MODEL}</span>. Add credit to keep them running and use every included model.
        </AlertDescription>
        <AlertAction>
          <Link to="settings/billing?add=credit" className={cn(buttonVariants({ size: "sm" }))}>
            Add credit
          </Link>
        </AlertAction>
      </Alert>
    );
  }
  if (creditState(billing) !== "empty") return null;
  const infra = infraCredit(billing);
  return (
    // No credit at all is an error (red). With free credit for your own model key, agents on it still run: a warning.
    <Alert variant={infra > 0 ? "warning" : "destructive"} className="mb-6">
      {infra > 0 ? <Info /> : <TriangleAlert />}
      <AlertTitle>{infra > 0 ? "Included models need credit" : "You're out of credit"}</AlertTitle>
      <AlertDescription>
        {infra > 0
          ? `You also have ${formatUsd(infra)} of free credit for agents that use your own model key.`
          : "Agents on included models can't run until you add more."}
      </AlertDescription>
      <AlertAction>
        <Link to="settings/billing?add=credit" className={cn(buttonVariants({ size: "sm" }))}>
          Add credit
        </Link>
        <Link to="settings/models" className={cn(buttonVariants({ size: "sm", variant: "outline" }))}>
          {infra > 0 ? "Add a model key" : "Use your own model key"}
        </Link>
      </AlertAction>
    </Alert>
  );
}
