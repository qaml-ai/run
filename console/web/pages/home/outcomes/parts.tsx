import type { ReactNode } from "react";
import { InlineLink } from "@/components/obs/inline-link";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { Words } from "./words";

/** A goal's words, with tool and event names in mono. */
export function GoalWords({ words }: { words: Words }) {
  return words.map((part, i) => typeof part === "string"
    ? <span key={i}>{part}</span>
    : <code key={i} className="font-mono text-xs">{part.code}</code>);
}

/** A section of the tab: 16/24 title, one plain sentence, an optional action at the right. */
export function Section({ title, description, action, className, children }: {
  title: string; description?: ReactNode; action?: ReactNode; className?: string; children: ReactNode;
}) {
  return (
    <section className={cn("mt-10", className)}>
      <div className="mb-3 flex items-end justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-base/6 font-semibold">{title}</h2>
          {description && <p className="text-muted-foreground mt-0.5 text-[13px]/5">{description}</p>}
        </div>
        {action && <div className="shrink-0 text-[13px]/5">{action}</div>}
      </div>
      {children}
    </section>
  );
}

/** One calm line in place of a part that couldn't load. The rest of the tab keeps working. */
export function LoadError({ what, onRetry }: { what: string; onRetry: () => void }) {
  return (
    <p role="status" className="text-muted-foreground text-[13px]/5">
      Couldn't load {what}. <InlineLink onClick={() => void onRetry()}>Try again</InlineLink>
    </p>
  );
}

export function Bone({ className }: { className?: string }) {
  return <Skeleton aria-hidden="true" className={cn("rounded-none", className)} />;
}
