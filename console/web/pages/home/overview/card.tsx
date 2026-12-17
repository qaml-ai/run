import type { ReactNode } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { Link } from "@/lib/router";
import { formatCount } from "@/lib/time-words";
import { cn } from "@/lib/utils";

type CardProps = { to: string; title: ReactNode; caption: ReactNode; children: ReactNode };

export function Card({ to, title, caption, children }: CardProps) {
  return (
    <div className="@container bg-card flex min-w-0 flex-col border px-[18px] pt-4 pb-3.5">
      <Link to={to}
        className="group focus-visible:ring-ring focus-visible:ring-offset-background flex items-center justify-between outline-none focus-visible:ring-2 focus-visible:ring-offset-2">
        <span className="text-[15px]/[22px] font-semibold decoration-dashed underline-offset-[3px] group-hover:underline">{title}</span>
        <span aria-hidden="true" className="text-muted-foreground text-xl/none font-normal group-hover:translate-x-0.5 motion-safe:transition-transform">›</span>
      </Link>
      <div className="text-muted-foreground flex text-[13px]/[18px]">{caption}</div>
      {children}
    </div>
  );
}

type FigureProps = {
  value?: number; format?: (n: number) => string; small?: ReactNode; sub?: string; loading?: boolean; children?: ReactNode;
};

export function Figure({ value, format = formatCount, small, sub, loading, children }: FigureProps) {
  return (
    <>
      <div className="mt-2 flex items-center gap-4">
        {loading ? <Skeleton className="h-8 w-24 max-w-full motion-reduce:animate-none" /> : (
          <>
            <div className={cn("min-w-0 text-2xl/8 font-medium tracking-[-0.01em] tabular-nums", !value && "text-placeholder")}>
              {value == null ? "–" : format(value)}
              {value != null && small && (
                <span className="text-muted-foreground ml-1 hidden text-[13px]/[18px] font-normal tracking-normal whitespace-nowrap @[200px]:inline">{small}</span>
              )}
            </div>
            {children}
          </>
        )}
      </div>
      <div className="text-muted-foreground mt-0.5 min-h-[18px] text-[13px]/[18px] text-pretty">
        {loading ? <Skeleton className="mt-1 h-3 w-40 max-w-full motion-reduce:animate-none" /> : sub}
      </div>
    </>
  );
}
