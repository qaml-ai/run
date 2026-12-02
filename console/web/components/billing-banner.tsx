import { Banner } from "@/components/banner";
import { Button } from "@/components/ui/button";
import { formatUsd, type Billing } from "@/lib/api";
import { Link } from "@/lib/router";

export function BillingBanner({ billing, hide }: { billing?: Billing; hide?: boolean }) {
  if (!billing || hide) return null;
  const starter = Math.max(0, billing.starterCreditUsd ?? 0);
  const starterModel = billing.starterCreditModel ?? "azure/gpt-6-luna";
  const infra = Math.max(0, billing.infraCreditUsd ?? 0);

  if (billing.balanceUsd > 0) {
    if (billing.balanceUsd < 2) {
      return (
        <Banner>
          <span>Your balance is low: {formatUsd(billing.balanceUsd)}.</span>
          <Button size="sm" variant="outline" asChild>
            <Link to="billing">View billing</Link>
          </Button>
        </Banner>
      );
    }
    return null;
  }

  if (starter > 0.2) return null;
  if (starter > 0) {
    return (
      <Banner>
        <span>
          Starter credit is low (<span className="font-mono">{formatUsd(starter)}</span> left for <span className="font-mono">{starterModel}</span>). Add credit to unlock all models.
        </span>
        <Button size="sm" variant="outline" asChild>
          <Link to="billing">Add credit</Link>
        </Button>
      </Banner>
    );
  }

  if (infra > 0) {
    return (
      <Banner>
        <span>
          Platform balance is empty. You have <span className="font-mono">{formatUsd(infra)}</span> in own-key compute credit — add credit or connect a provider key.
        </span>
        <Button size="sm" variant="outline" asChild>
          <Link to="billing">View billing</Link>
        </Button>
      </Banner>
    );
  }

  return (
    <Banner danger>
      <span>Your balance is empty (<span className="font-mono">{formatUsd(billing.balanceUsd)}</span>). Add credit to run agents.</span>
      <Button size="sm" variant="outline" asChild>
        <Link to="billing">View billing</Link>
      </Button>
    </Banner>
  );
}

export function BillingBalance({ billing, mobile = false }: { billing?: Billing; mobile?: boolean }) {
  if (!billing) return null;
  const starter = Math.max(0, billing.starterCreditUsd ?? 0);
  const infra = Math.max(0, billing.infraCreditUsd ?? 0);
  const usingStarter = billing.balanceUsd <= 0 && starter > 0;
  const usingInfra = billing.balanceUsd <= 0 && starter <= 0 && infra > 0;

  const label = usingStarter ? "Starter credit" : usingInfra ? "Own-key credit" : "Balance";
  const amount = usingStarter ? starter : usingInfra ? infra : billing.balanceUsd;
  const danger = !usingStarter && !usingInfra && billing.balanceUsd <= 0;
  const low = usingStarter ? starter <= 0.2 : usingInfra ? true : billing.balanceUsd < 2;

  return (
    <Link to="billing" className={mobile ? "block text-right" : "hover:bg-sidebar-accent block border-b px-5 py-3"}>
      <span className="text-muted-foreground text-xs">{label}</span>
      <span className={`flex items-center gap-2 font-mono ${mobile ? "justify-end text-sm" : "text-lg"}`}>
        <span
          aria-hidden="true"
          className={`size-2 shrink-0 ${danger ? "bg-destructive" : low ? "border border-foreground" : "bg-[var(--chart-1)]"}`}
        />
        {formatUsd(amount)}
      </span>
    </Link>
  );
}
