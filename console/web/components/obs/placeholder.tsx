import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbSeparator } from "@/components/ui/breadcrumb";
import { setPreview } from "@/lib/preview";
import { Link } from "@/lib/router";
import { InlineLink } from "./inline-link";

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

export function PreviewPlaceholder({ name, drawer }: { name: string; drawer?: boolean }) {
  return (
    <div className="border-border border border-dashed p-12 text-center break-words">
      <p className="text-[15px]/[22px] font-semibold">{name} is being built</p>
      <p className="text-muted-foreground mt-1 text-sm/5">It's part of the new console preview.</p>
      {!drawer && <p className="mt-4 text-[13px]/5"><InlineLink onClick={() => setPreview(false)}>Turn off the preview</InlineLink></p>}
    </div>
  );
}
