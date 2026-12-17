import type { ComponentProps, ReactNode } from "react";
import { InfoTip } from "@/components/info-tip";
import type { DocsPage } from "@/lib/docs";
import { cn } from "@/lib/utils";

/** Mock F's table heads: Figtree 12/16 medium, muted, sentence case. Numbers sit right. */
export function Head({ numeric, className, ...props }: ComponentProps<"th"> & { numeric?: boolean }) {
  return (
    <th
      className={cn("text-muted-foreground h-10 px-3 text-left align-middle text-xs/4 font-medium whitespace-nowrap", numeric && "text-right", className)}
      {...props}
    />
  );
}

/** A section of a detail page: a 16/24 title, an optional muted line, and one action at the right. */
export function Section({ title, tip, docs, sub, action, children, className }: {
  title: string; tip?: ReactNode; docs?: DocsPage; sub?: ReactNode; action?: ReactNode; children: ReactNode; className?: string;
}) {
  return (
    <section className={cn("mt-10", className)}>
      <div className="mb-3 flex items-end justify-between gap-4">
        <div className="min-w-0">
          <h2 className="flex items-center gap-1.5 text-base/6 font-semibold">
            {title}
            {tip && <InfoTip label={`About ${title.toLowerCase()}`} docs={docs}>{tip}</InfoTip>}
          </h2>
          {sub && <div className="mt-0.5 text-sm/5 text-pretty">{sub}</div>}
        </div>
        {action && <div className="shrink-0 text-[13px]/5">{action}</div>}
      </div>
      {children}
    </section>
  );
}

/** A quiet line in place of something that can't load, inside the frame it would have filled. */
export function Unavailable({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="bg-card text-muted-foreground flex min-h-13 flex-wrap items-center gap-x-4 gap-y-2 border px-4 py-3 text-[13px]/5">
      <p className="min-w-0 flex-1 text-pretty">{children}</p>
      {action}
    </div>
  );
}

/** A reply time: "6.2s" under a minute, then "1.4 min". */
export function formatReply(ms: number | null | undefined) {
  if (ms == null) return undefined;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${(ms / 60_000).toFixed(1)} min`;
}

/** "today" inside a sentence, otherwise the short date. */
export const dayInSentence = (label: string) => (label === "Today" ? "today" : label);
