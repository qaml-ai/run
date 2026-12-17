import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

const tones = {
  error: "bg-destructive", ink: "bg-foreground", hollow: "border-foreground border",
  live: "bg-chart-1", muted: "bg-muted-foreground",
};

export function StatusDot({ tone, children }: { tone: keyof typeof tones; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-2 text-[13px]/5">
      <span aria-hidden="true" className={cn("size-2 shrink-0", tones[tone])} />
      {children}
    </span>
  );
}
