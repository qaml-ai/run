import type { ComponentProps, ReactNode } from "react";
import { PIXEL_STYLE } from "@/components/brand";
import type { StatusDisplay, StatusTone } from "@/lib/status";
import { cn } from "@/lib/utils";

const tones: Record<StatusTone, { badge: string; pixel?: string }> = {
  // Signal blue means live and nothing else: a pulsing pixel on the info tint. The words stay ink.
  live: { badge: "border-chart-1/50 bg-[var(--tint-info)]", pixel: "bg-chart-1 motion-safe:animate-pulse" },
  destructive: { badge: "border-destructive/50 bg-[var(--tint-danger)]", pixel: "bg-destructive" },
  attention: { badge: "border-foreground/70", pixel: "bg-foreground" },
  outline: { badge: "border-border" },
};

/**
 * A state that is live or needs the reader, in Silkscreen capitals: Running (blue pixel), Failed (red pixel),
 * Needs input (ink pixel), and plan names (outline). Normal states draw nothing here; `Status` shows them as muted
 * text. See `lib/status.ts`.
 *
 *   <StatusBadge status={agentStatus(agent)} />      renders nothing for an idle agent
 *   <StatusBadge tone="outline">Scale</StatusBadge>
 */
export function StatusBadge({ status, tone, children, className, ...props }: ComponentProps<"span"> & {
  status?: StatusDisplay;
  tone?: StatusTone;
  children?: ReactNode;
}) {
  const resolved = tone ?? status?.tone;
  if (!resolved) return null;
  const look = tones[resolved];
  return (
    <span
      data-slot="status-badge"
      data-tone={resolved}
      className={cn(
        "text-foreground inline-flex h-5 w-fit shrink-0 items-center gap-1.5 border pr-[calc(0.375rem-0.18em)] pl-1.5 text-[10px] leading-none tracking-[0.18em] whitespace-nowrap uppercase",
        look.badge,
        className,
      )}
      style={PIXEL_STYLE}
      {...props}
    >
      {look.pixel && <span aria-hidden="true" className={cn("size-1.5 shrink-0", look.pixel)} />}
      {children ?? status?.label}
    </span>
  );
}

/**
 * A status cell or line: the badge for a state that is live or needs the reader, muted plain text for a normal one
 * ("Idle", "Done", "Stopped"). Status columns are never blank.
 *
 *   <Status status={agentStatus(agent)} />      Running badge, or "Idle"
 *   <Status status={runStatus(run.status)} />   Failed badge, or "Done"
 */
export function Status({ status, className }: { status: StatusDisplay; className?: string }) {
  if (status.tone) return <StatusBadge status={status} className={className} />;
  return <span data-slot="status-text" className={cn("text-muted-foreground text-[13px]/5 whitespace-nowrap", className)}>{status.label}</span>;
}

/**
 * Data in a box: slugs, tool names, refs, scopes, event names, kinds. Geist Mono 12px in its original case, never
 * Silkscreen capitals. Inside a link it darkens on hover.
 */
export function Tag({ icon, children, className, ...props }: ComponentProps<"span"> & { icon?: ReactNode }) {
  return (
    <span
      data-slot="tag"
      className={cn(
        "text-foreground inline-flex h-5 max-w-full min-w-0 shrink-0 items-center gap-1 border px-1.5 font-mono text-xs leading-none whitespace-nowrap transition-colors [a:hover_&]:border-strong [a:hover_&]:bg-muted [&_svg]:size-3 [&_svg]:shrink-0 [&_svg]:text-muted-foreground",
        className,
      )}
      {...props}
    >
      {icon}
      <span className="min-w-0 truncate">{children}</span>
    </span>
  );
}
