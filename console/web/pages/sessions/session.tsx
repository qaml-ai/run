import { PreviewPlaceholder } from "@/components/obs/placeholder";
import { PageHeader } from "@/components/page-header";
import { usePageName } from "@/lib/nav";

export function SessionPage({ id }: { id: string; tab?: string }) {
  usePageName(id);
  return (
    <>
      <PageHeader title={id} />
      <PreviewPlaceholder name="The session page" />
    </>
  );
}
