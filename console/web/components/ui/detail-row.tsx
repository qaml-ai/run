import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export function DetailRow({ label, children, className, labelClassName }: {
  label: ReactNode; children: ReactNode; className?: string; labelClassName?: string;
}) {
  return <><dt className={cn("text-muted-foreground", labelClassName)}>{label}</dt><dd className={className}>{children}</dd></>;
}
