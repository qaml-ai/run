import { buttonVariants } from "@/components/ui/button";
import { StatusPanel } from "@/components/brand";
import { inlineLinkStyle } from "@/components/obs/inline-link";
import { routeFor } from "@/lib/nav";
import { setPreview } from "@/lib/preview";
import { Link, usePath, useSearch } from "@/lib/router";
import { cn } from "@/lib/utils";

/** Any path the console doesn't know. */
export function NotFound() {
  const path = usePath();
  const query = new URLSearchParams(useSearch());
  query.set("preview", "on");
  const previewPage = routeFor(path).page === "not-found" && routeFor(path, { preview: true }).page !== "not-found";
  return (
    <StatusPanel
      code="404"
      label="Page not found"
      detail={<>This page doesn't exist, or it has moved.{previewPage && (
        <span className="mt-1 block">
          This page is part of the new console preview.{" "}
          <Link to={`${path}?${query}${location.hash}`} className={inlineLinkStyle} onClick={event => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
            event.preventDefault();
            setPreview(true);
          }}>Turn on the preview</Link>
        </span>
      )}</>}
      action={<Link to="" className={cn(buttonVariants())}>Back to console</Link>}
    />
  );
}
