import { PreviewPlaceholder } from "@/components/obs/placeholder";
import { PageHeader } from "@/components/page-header";
import { usePageName } from "@/lib/nav";

export function AgentDetailPage({ slug }: { slug: string }) {
  usePageName(slug);
  return (
    <>
      <PageHeader title={slug} />
      <PreviewPlaceholder name="The agent page" />
    </>
  );
}
