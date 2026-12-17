import { InlineLink } from "@/components/obs/inline-link";
import { StatusDot } from "@/components/obs/status-dot";
import { useExperiments } from "@/lib/client/experiments";
import { useSession } from "@/lib/client/sessions";
import type { Experiment } from "@/lib/client/types";

/** An experiment runs on one session. It belongs here when that session runs this agent. */
function LiveExperiment({ experiment, agent }: { experiment: Experiment; agent: string }) {
  const session = useSession(experiment.sessionId);
  if (session.data?.agent !== agent) return null;
  return (
    <div className="bg-card flex min-h-11 flex-wrap items-center gap-x-2 gap-y-1 border px-4 py-2 text-[13px]/5">
      <StatusDot tone="live">Live</StatusDot>
      <span className="min-w-0">
        Experiment in session <span className="font-medium">{experiment.sessionKey}</span>
        <span className="text-muted-foreground"> · {experiment.candidatePercent}% of that session's runs try a new setup</span>
      </span>
      <span className="ml-auto"><InlineLink to={`experiments?${new URLSearchParams({ id: experiment.id })}`}>See experiment</InlineLink></span>
    </div>
  );
}

export function ExperimentNote({ agent }: { agent: string }) {
  const experiments = useExperiments();
  const live = experiments.data?.filter(e => e.lifecycle === "Live") ?? [];
  // No wrapper: a note that isn't this agent's leaves no gap in the page's column.
  return live.map(e => <LiveExperiment key={e.id} experiment={e} agent={agent} />);
}
