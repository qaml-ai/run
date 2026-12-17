import { OpenIssuesSection } from "@/components/obs/open-issues";
import type { HomeState } from "@/lib/home-state";
import { Cards } from "./overview/cards";
import { useOverview } from "./overview/data";
import { SessionsSection } from "./overview/sessions";
import { StatusLine } from "./overview/status-line";

export function OverviewTab({ state }: { state: HomeState }) {
  const data = useOverview(state);
  return (
    <div className="flex flex-col gap-10">
      <div>
        <StatusLine state={state} data={data} />
        <Cards state={state} data={data} />
      </div>
      <OpenIssuesSection state={state} />
      <SessionsSection state={state} index={data.index} />
    </div>
  );
}
