import { useEffect, useState } from "react";
import { ArrowLeft, Code, Play } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { FirstRunPanel } from "@/components/brand";
import { LearnMore, PageHeader } from "@/components/common";
import { formatUsd, type Billing } from "@/lib/api";
import { startFrom, type Start, type useOnboarding } from "@/lib/onboarding";
import { Link } from "@/lib/router";
import { CodePath, Playground, playgroundDescription } from "./start-code";

function CreditNeeded({ billing }: { billing?: Billing }) {
  if (!billing) return null;
  const starter = Math.max(0, billing.starterCreditUsd ?? 0);
  const infra = Math.max(0, billing.infraCreditUsd ?? 0);
  if (billing.balanceUsd > 0 || starter > 0) return null;
  if (infra > 0) {
    return (
      <Alert className="mb-0">
        <AlertTitle>Starter credit used</AlertTitle>
        <AlertDescription>
          Add credit on <Link className="underline underline-offset-4" to="billing">Billing</Link> for platform models, or connect your own key on{" "}
          <Link className="underline underline-offset-4" to="models">Models &amp; keys</Link> (<span className="font-mono">{formatUsd(infra)}</span> own-key compute credit available).
        </AlertDescription>
      </Alert>
    );
  }
  return (
    <Alert className="mb-0">
      <AlertTitle>Balance is empty</AlertTitle>
      <AlertDescription>
        Add credit on <Link className="underline underline-offset-4" to="billing">Billing</Link> or configure your own provider key on{" "}
        <Link className="underline underline-offset-4" to="models">Models &amp; keys</Link> to run agents.
      </AlertDescription>
    </Alert>
  );
}

/**
 * The console's home for a new account: what camelRun is, then the code path and in-browser playground.
 */
export function GetStartedPage({
  billing,
  onboarding,
  onBillingChange,
}: {
  billing?: Billing;
  onboarding: ReturnType<typeof useOnboarding>;
  onBillingChange?: () => void;
}) {
  const [start, setStartState] = useState<Start | undefined>(() => startFrom(location.search));
  useEffect(() => {
    if (location.pathname !== "/console/") return;
    history.replaceState(null, "", `/console/start${location.search}`);
    dispatchEvent(new PopStateEvent("popstate"));
  }, []);
  const setStart = (next?: Start) => {
    history.replaceState(null, "", `/console/start${next ? `?start=${next}` : ""}`);
    dispatchEvent(new PopStateEvent("popstate"));
    setStartState(next);
  };
  if (start) {
    return (
      <>
        <Button variant="ghost" size="sm" className="mb-3 -ml-2" onClick={() => setStart(undefined)}>
          <ArrowLeft />Back to Get started
        </Button>
        <PageHeader
          title="Connect from your code"
          docs="quickstart"
          description="Try an agent here first, then run one from your own code against the camelRun v2 API."
        />
        <div className="flex flex-col gap-4">
          <CreditNeeded billing={billing} />
          <CodePath billing={billing} onboarding={onboarding} onBillingChange={onBillingChange} />
        </div>
      </>
    );
  }
  return (
    <>
      <FirstRunPanel
        art="liquid"
        eyebrow="GET STARTED"
        title="Durable agents, hosted"
        action={<LearnMore page="concepts">How camelRun works</LearnMore>}
      >
        camelRun v2 runs your agents on Cloudflare Durable Objects and container sandboxes: the model loop, durable history, Git-backed repositories, and tools. Try one below, or connect from your code.
      </FirstRunPanel>
      <div className="mt-4 flex flex-col gap-4">
        <CreditNeeded billing={billing} />
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2"><Play className="size-4" />Try an agent right now</CardTitle>
            <CardDescription>{playgroundDescription(billing)}</CardDescription>
          </CardHeader>
          <CardContent>
            <Playground
              billing={billing}
              agents={onboarding.agentList}
              onRan={() => {
                void onboarding.agents.reload();
                void onboarding.usage.reload();
                onBillingChange?.();
              }}
            />
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2"><Code className="size-4" />Connect from your code</CardTitle>
            <CardDescription>
              Create a tenant API key and run a durable agent from TypeScript, Python, or curl against the camelRun v2 API.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button variant="outline" onClick={() => setStart("code")}>Connect with code</Button>
          </CardContent>
        </Card>
      </div>
    </>
  );
}
