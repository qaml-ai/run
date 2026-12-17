import { PreviewPlaceholder } from "@/components/obs/placeholder";
import { PageHeader } from "@/components/page-header";

export function SessionsListPage() {
  return (
    <>
      <PageHeader title="Sessions" description="Each session is one agent working with one person or job over time." />
      <PreviewPlaceholder name="The Sessions page" />
    </>
  );
}
