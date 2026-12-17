import { PreviewPlaceholder } from "@/components/obs/placeholder";
import { PageHeader } from "@/components/page-header";

export function AgentsListPage() {
  return (
    <>
      <PageHeader title="Agents" description="Each agent is instructions, a model and tools, and runs in many sessions." />
      <PreviewPlaceholder name="The Agents page" />
    </>
  );
}
