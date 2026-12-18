import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbSeparator } from "@/components/ui/breadcrumb";
import { Link } from "@/lib/router";

export function PreviewBreadcrumb({ to, label }: { to: string; label: string }) {
  return (
    <Breadcrumb>
      <BreadcrumbList>
        <BreadcrumbItem><BreadcrumbLink render={<Link to={to} />}>{label}</BreadcrumbLink></BreadcrumbItem>
        <BreadcrumbSeparator>›</BreadcrumbSeparator>
      </BreadcrumbList>
    </Breadcrumb>
  );
}
