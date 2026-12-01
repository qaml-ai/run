import { buttonVariants } from "@/components/ui/button";
import { StatusPanel } from "@/components/brand";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";

/** Any path the console doesn't know. */
export function NotFound() {
  return (
    <StatusPanel
      code="404"
      label="Page not found"
      detail="This page doesn't exist, or it has moved."
      action={<Link to="" className={cn(buttonVariants())}>Back to console</Link>}
    />
  );
}
