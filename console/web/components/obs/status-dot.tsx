import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** Mock F's one vocabulary: red failed, blue live, ink needs someone, a half-filled grey square for handed off. */
export const statusTones = {
  error: "bg-destructive", ink: "bg-foreground", hollow: "border-foreground border",
  live: "bg-chart-1", muted: "bg-muted-foreground", none: "",
  handedOff: "bg-[linear-gradient(90deg,var(--placeholder)_50%,transparent_50%)] shadow-[inset_0_0_0_1.5px_var(--placeholder)]",
};

export function StatusMark({ tone, className }: { tone: keyof typeof statusTones; className?: string }) {
  return <span aria-hidden="true" className={cn("size-2 shrink-0", statusTones[tone], className)} />;
}

export function StatusDot({ tone, children }: { tone: keyof typeof statusTones; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-2 text-[13px]/5">
      <StatusMark tone={tone} />
      {children}
    </span>
  );
}
