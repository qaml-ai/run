import type { ReactNode } from "react";
import { Link } from "@/lib/router";

export const inlineLinkStyle = "text-foreground decoration-muted-foreground hover:decoration-foreground underline decoration-dashed underline-offset-[3px]";

export function InlineLink({ to, onClick, disabled, children }: { to?: string; onClick?: () => void; disabled?: boolean; children: ReactNode }) {
  const className = inlineLinkStyle + " cursor-pointer focus-visible:ring-ring focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background outline-none";
  return to !== undefined
    ? <Link to={to} onClick={onClick} className={className}>{children}</Link>
    : <button type="button" disabled={disabled} onClick={onClick} className={className}>{children}</button>;
}
