import { AlertTriangle, Loader2 } from "lucide-react";
import { onStarterCredit, starterModelOf } from "@/components/billing-banner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import type { Billing } from "@/lib/api";
import { useLocalCreditNotice } from "@/lib/billing-context";
import { followsDefault } from "@/lib/default-model";
import { modelKeyLink } from "@/lib/providers";
import { Link } from "@/lib/router";
import { sanitizeErrorSummary } from "@/pages/agent/errors";

/** The failed request can know the starter model before the shell's next billing read. */
export function creditRecovery(modelId?: string, billing?: Billing, hint?: string, keyScope?: string | null) {
  const model = followsDefault(modelId) ? undefined : modelId?.trim();
  const starterModel = hint ?? (billing && onStarterCredit(billing) ? starterModelOf(billing) : undefined);
  const onStarterOnly = !keyScope && !!starterModel && (model
    ? model.toLowerCase() !== starterModel.toLowerCase()
    : !!hint);
  return { model, starterModel, onStarterOnly };
}

export function CreditRecoveryAlert({
  model, starterModel, onStarterOnly, canAddCredit, noun, switching, switchError,
  fallbackMessage, onSwitchAndRetry, runHref, className,
}: {
  model?: string;
  starterModel?: string;
  onStarterOnly: boolean;
  canAddCredit: boolean;
  noun: "agent" | "session";
  switching?: boolean;
  switchError?: string;
  fallbackMessage?: string;
  onSwitchAndRetry?: () => void;
  runHref?: string;
  className?: string;
}) {
  useLocalCreditNotice();
  const switchable = onStarterOnly && starterModel && onSwitchAndRetry;
  const { href, name } = modelKeyLink(model);
  const addKeyLabel = name ? `add ${/^[aeiou]/i.test(name) ? "an" : "a"} ${name} key` : "add a model key";
  const addKey = <Link to={href} className="text-foreground font-medium whitespace-nowrap underline underline-offset-4">{addKeyLabel}</Link>;
  // The action copy below owns billing instructions, including the member's route through an admin.
  const summary = sanitizeErrorSummary(fallbackMessage)?.split(/(?<=[.!?])\s+/)
    .filter(sentence => !/\badd credit\b/i.test(sentence)).join(" ");

  return (
    <Alert variant="destructive" className={className}>
      <AlertTriangle />
      <AlertTitle className="min-w-0">
        {switchable ? (
          <>{model ? <span className="font-mono text-xs wrap-anywhere sm:whitespace-nowrap">{model}</span> : "This model"} needs paid credit or your own model key</>
        ) : "Out of credit"}
      </AlertTitle>
      <AlertDescription className="min-w-0 wrap-anywhere">
        {switchable ? (
          <>
            Your starter credit only covers <span className="text-foreground font-mono text-xs wrap-anywhere sm:whitespace-nowrap">{starterModel}</span>.{" "}
            Switch this {noun} to it, {canAddCredit ? "add credit" : "ask an admin to add credit"}, or {addKey}.
          </>
        ) : (
          <>
            {summary && !/^(?:out of credit|insufficient credits?|http 402)[.!]?$/i.test(summary) && <p>{summary}</p>}
            {canAddCredit ? "Add credit" : "Ask an admin to add credit,"} or {addKey} to keep running.
          </>
        )}
        {switchError && <p role="alert" className="text-destructive mt-1.5 text-xs/4">{switchError}</p>}
      </AlertDescription>
      {(switchable || canAddCredit || runHref) && (
        <div className="col-start-2 flex flex-wrap items-center gap-2 pt-1">
          {switchable && (
            <Button type="button" size="sm" disabled={switching} onClick={onSwitchAndRetry}>
              {switching && <Loader2 className="animate-spin" data-icon="inline-start" />}
              Switch &amp; retry
            </Button>
          )}
          {canAddCredit && <Button size="sm" variant="outline" render={<Link to="settings/billing?add=credit" />}>Add credit</Button>}
          {runHref && <Button size="sm" variant="ghost" render={<Link to={runHref} />}>Open run</Button>}
        </div>
      )}
    </Alert>
  );
}
