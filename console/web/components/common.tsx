import { Component, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AlertCircle, Check, ChevronDown, Copy } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { PIXEL_STYLE, StatusPanel } from "@/components/brand";
import { DocsLink } from "@/components/info-tip";
import type { DocsPage } from "@/lib/docs";
import { cn } from "@/lib/utils";

export { DetailHeader, LinkTabs, PageHeader, TabIntro } from "@/components/page-header";

/** How many figures sit in a row on wide screens (two on phones). */
const STATS_COLUMNS = { 2: "lg:grid-cols-2", 3: "lg:grid-cols-3", 4: "lg:grid-cols-4" } as const;

/** A row of headline figures: labels in the body face, figures in Geist Mono, split by rules. */
export function Stats({ items, columns = 4 }: {
  items: { label: string; value: ReactNode; extra?: ReactNode }[];
  /** Figures per row on wide screens; match it to the number of items. */
  columns?: keyof typeof STATS_COLUMNS;
}) {
  return (
    <dl className={cn("mb-8 grid grid-cols-2 gap-6", STATS_COLUMNS[columns])}>
      {items.map(item => (
        <div key={item.label} className="min-w-0 lg:border-l lg:pl-6 lg:first:border-l-0 lg:first:pl-0">
          <dt className="text-muted-foreground text-[13px]/[18px]">{item.label}</dt>
          <dd className="text-foreground mt-1.5 font-mono text-2xl font-medium tabular-nums">{item.value}</dd>
          {item.extra}
        </div>
      ))}
    </dl>
  );
}

/** A page that fails to render shows an error in place of itself; the rest of the console stays usable. */
export class PageErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return <StatusPanel code="ERROR" label="Something went wrong" detail="The request could not be completed."
      action={<Button onClick={() => location.reload()}>Reload</Button>} />;
  }
}

export function ErrorAlert({ error, title = "Something went wrong", className }: { error?: { message: string } | string; title?: string; className?: string }) {
  if (!error) return null;
  return (
    <Alert variant="destructive" className={cn("mb-4", className)}>
      <AlertCircle />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>{typeof error === "string" ? error : error.message}</AlertDescription>
    </Alert>
  );
}

/** Copies text to the clipboard and manages transient "Copied" feedback state. */
export function useCopyFeedback(resetMs = 1500) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = useCallback(async (value: string) => {
    await navigator.clipboard.writeText(value);
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), resetMs);
  }, [resetMs]);
  return { copied, copy };
}

/** Copies `value`; the icon turns into a check for 1.5s and screen readers hear "Copied". */
export function CopyButton({ value, label = "Copy", className }: { value: string; label?: string; className?: string }) {
  const { copied, copy } = useCopyFeedback();
  return (
    <Button variant="ghost" size="icon-sm" aria-label={label} className={cn("text-muted-foreground hover:text-foreground", className)} onClick={() => void copy(value)}>
      {copied ? <Check /> : <Copy />}
      <span className="sr-only" aria-live="polite">{copied ? "Copied" : ""}</span>
    </Button>
  );
}

const PIXEL_LABEL = "text-muted-foreground shrink-0 text-[10px] leading-none tracking-[0.18em] uppercase";

/**
 * Code with a header bar (the file name in Geist Mono, or the language in Silkscreen) and a copy button. Past
 * `maxHeight` (320px) the code folds, fading out, with "Show all N lines" under it; opening and closing animate.
 * Code scrolls sideways; nothing else on a page does. Its width never depends on its longest line, so it can't push a
 * grid or flex layout wider than the screen.
 */
export function CodeBlock({ code, language, filename, maxHeight = 320, defaultExpanded = false, className }: {
  code: string;
  language?: string;
  /** Shown instead of the language, in its own case: "agent.ts". */
  filename?: string;
  maxHeight?: number;
  defaultExpanded?: boolean;
  className?: string;
}) {
  const id = useId();
  const pre = useRef<HTMLPreElement>(null);
  const [fullHeight, setFullHeight] = useState(0);
  const [expanded, setExpanded] = useState(defaultExpanded);
  useLayoutEffect(() => {
    if (pre.current) setFullHeight(pre.current.scrollHeight);
  }, [code]);
  // Fold only when it hides a good bit (more than two lines), never to save a line or two.
  const folds = fullHeight > maxHeight + 48;
  const lines = code.replace(/\n$/, "").split("\n").length;
  return (
    <div data-slot="code-block" className={cn("bg-muted w-full max-w-full min-w-0 border [contain:inline-size]", className)}>
      <div className="flex h-8 items-center gap-3 border-b pr-0.5 pl-3.5">
        {filename
          ? <span className="text-foreground min-w-0 truncate font-mono text-xs">{filename}</span>
          : language && <span className={PIXEL_LABEL} style={PIXEL_STYLE}>{language}</span>}
        <span className="flex-1" />
        {filename && language && <span className={PIXEL_LABEL} style={PIXEL_STYLE}>{language}</span>}
        <CopyButton value={code} label={filename ? `Copy ${filename}` : "Copy code"} className="hover:bg-accent" />
      </div>
      <div className="relative">
        <pre
          ref={pre}
          id={id}
          className="overflow-x-auto overflow-y-hidden px-3.5 py-3 font-mono text-[13px]/5 transition-[max-height] duration-150 ease-out motion-reduce:transition-none"
          style={folds ? { maxHeight: expanded ? fullHeight + 24 : maxHeight } : undefined}
        >
          <code>{code}</code>
        </pre>
        {folds && !expanded && <div aria-hidden="true" className="to-muted pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-linear-to-b from-transparent" />}
      </div>
      {folds && (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => setExpanded(value => !value)}
          className="text-muted-foreground hover:text-foreground hover:bg-accent focus-visible:ring-ring flex h-8 w-full cursor-pointer items-center justify-center gap-1 border-t text-[13px]/5 font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset"
        >
          {expanded ? "Show less" : `Show all ${lines} lines`}
          <ChevronDown className={cn("size-3.5 transition-transform duration-150 motion-reduce:transition-none", expanded && "rotate-180")} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

/** A destructive action behind an explicit confirmation. */
export function ConfirmButton({ label, title, description, confirm, onConfirm, variant = "outline", size = "sm", icon }: {
  label: string; title: string; description: ReactNode; confirm: string; onConfirm: () => Promise<void> | void;
  variant?: "outline" | "destructive" | "ghost"; size?: "sm" | "default"; icon?: ReactNode;
}) {
  return (
    <AlertDialog>
      <AlertDialogTrigger render={<Button variant={variant} size={size} />}>{icon}{label}</AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => void onConfirm()}>{confirm}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/**
 * An empty list: an icon, what the thing is (title), one plain sentence (`children`), the one action to take
 * (`action`, a default-size Button), and optionally a docs link that names its page. The page header hides its own
 * primary while the list is empty, so this is the only call to action.
 */
export function EmptyState({ icon, title, children, action, docs, docsLabel, className }: {
  icon?: ReactNode;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
  docs?: DocsPage;
  docsLabel?: string;
  className?: string;
}) {
  return (
    <div data-slot="empty-state" className={cn("flex flex-col items-center border border-dashed px-6 py-12 text-center", className)}>
      {icon && <div className="bg-card text-muted-foreground mb-4 flex size-10 items-center justify-center border [&_svg]:size-5">{icon}</div>}
      <p className="text-foreground text-sm/5 font-semibold">{title}</p>
      {children && <div className="text-muted-foreground mt-1 max-w-md text-sm/5 text-pretty">{children}</div>}
      {action && <div className="mt-5 flex flex-wrap justify-center gap-2">{action}</div>}
      {docs && <DocsLink page={docs} className={cn("text-muted-foreground hover:text-foreground", action ? "mt-4" : "mt-3")}>{docsLabel}</DocsLink>}
    </div>
  );
}
