import { PreviewBreadcrumb, PreviewPlaceholder } from "@/components/obs/placeholder";
import { PageHeader } from "@/components/page-header";
import { useSession } from "@/lib/client/sessions";
import { usePageName } from "@/lib/nav";

export function SessionPage({ id }: { id: string; tab?: string }) {
  const { data } = useSession(id);
  const name = data?.key || id;
  usePageName(name);
  return (
    <>
      <PageHeader title={name} breadcrumb={<PreviewBreadcrumb to="sessions" label="Sessions" />} />
      <PreviewPlaceholder name="The session page" />
    </>
  );
}
