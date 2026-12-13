import { useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, Info } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { docsUrl, type DocsPage } from "@/lib/docs";
import { cn } from "@/lib/utils";

const DOCS_LABELS: Record<DocsPage, string> = {
  overview: "Overview docs",
  quickstart: "Quickstart docs",
  concepts: "Concepts docs",
  tools: "Tools docs",
  definitions: "Definitions docs",
  channels: "Channels docs",
  files: "Files docs",
  "models-and-keys": "Models docs",
  authentication: "API keys docs",
  pricing: "Pricing docs",
  observability: "Observability docs",
  export: "Export docs",
  events: "Events docs",
  production: "Production docs",
  "mcp-server": "MCP server docs",
  limits: "Limits docs",
  "human-input": "Human input docs",
};

/** The words a docs link shows: it names its target ("Agents docs"), never "Learn more". */
export const docsLabel = (page: DocsPage) => DOCS_LABELS[page];

/** A link to a docs page that names it ("Agents docs ↗") and opens beside the console. */
export function DocsLink({ page, children, className }: { page: DocsPage; children?: ReactNode; className?: string }) {
  return (
    <a
      href={docsUrl(page)}
      target="_blank"
      rel="noreferrer"
      className={cn(
        "text-foreground decoration-foreground/30 hover:decoration-foreground focus-visible:ring-ring inline-flex items-center gap-0.5 text-[13px]/5 font-medium whitespace-nowrap underline underline-offset-4 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        className,
      )}
    >
      {children ?? docsLabel(page)}
      <ArrowUpRight className="size-3.5" aria-hidden="true" />
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

/**
 * An (i) after a page title or a field label. It opens on hover (after 150ms, with a 300ms grace so the pointer can
 * move into it), on keyboard focus, and on tap. A click pins it open until Escape or a click outside. Tab from the
 * trigger moves into the tip, so its docs link is reachable from the keyboard.
 *
 * Content: two plain sentences, then the docs link. API terms belong here, not in the page copy.
 *
 *   <InfoTip label="About agents" docs="concepts" docsLabel="Agents docs">
 *     An agent is a conversation that keeps its history, files and settings. It sleeps when idle and wakes when you
 *     send it a run.
 *   </InfoTip>
 */
export function InfoTip({ children, docs, docsLabel: label, label: ariaLabel = "More information", side = "bottom", align = "start", defaultOpen = false, className }: {
  children?: ReactNode;
  docs?: DocsPage;
  /** The link's words; defaults to the docs page's name ("Models docs"). */
  docsLabel?: string;
  /** What the (i) is for, read by screen readers: "About agents". */
  label?: string;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  /** Starts open and pinned (for reviews and demos). */
  defaultOpen?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  // Opened on purpose (click, tap, Enter): leaving with the pointer doesn't close it.
  const pinned = useRef(defaultOpen);

  if (!children && !docs) return null;

  return (
    <Popover
      open={open}
      onOpenChange={(next, details) => {
        if (next) {
          pinned.current = details.reason === "trigger-press";
          setOpen(true);
          return;
        }
        if (details.reason === "trigger-press" && !pinned.current) {
          // A click on a tip that hover or focus opened keeps it open.
          pinned.current = true;
          details.cancel();
          return;
        }
        if (details.reason === "trigger-hover" && pinned.current) {
          details.cancel();
          return;
        }
        pinned.current = false;
        setOpen(false);
      }}
    >
      <PopoverTrigger
        openOnHover
        delay={150}
        closeDelay={300}
        aria-label={ariaLabel}
        onFocus={event => {
          if (!open && event.currentTarget.matches(":focus-visible")) setOpen(true);
        }}
        className={cn(
          "text-muted-foreground hover:text-foreground data-popup-open:text-foreground focus-visible:ring-ring relative inline-flex size-5 shrink-0 cursor-pointer items-center justify-center outline-none transition-colors after:absolute after:-inset-1.5 after:content-[''] focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background",
          className,
        )}
      >
        <Info className="size-3.5" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent side={side} align={align} className="w-80" initialFocus={openType => openType === "keyboard"}>
        {children && <div className="text-foreground text-[13px]/5 text-pretty [&_code]:font-mono [&_code]:text-xs [&_p+p]:mt-2">{children}</div>}
        {docs && <DocsLink page={docs} className={children ? "mt-3" : undefined}>{label}</DocsLink>}
      </PopoverContent>
    </Popover>
  );
}
