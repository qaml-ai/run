import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, Check, ChevronDown, Copy } from "lucide-react";
import { useCopyFeedback } from "@/components/common";
import { AccordionTrigger } from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import type { StepId } from "@/lib/get-started";
import { navigate } from "@/lib/router";
import { cn } from "@/lib/utils";

export const MONO = "font-mono text-xs";
export const LINK = "text-foreground decoration-foreground/30 hover:decoration-foreground focus-visible:ring-ring cursor-pointer font-medium underline underline-offset-4 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background";
export const QUIET_LINK = "text-muted-foreground hover:text-foreground decoration-muted-foreground/40 hover:decoration-foreground focus-visible:ring-ring cursor-pointer text-[13px]/5 font-medium underline underline-offset-4 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background";

/** Opens a Get started screen; each is its own history entry, so Back goes back a screen. */
export const goTo = (step: StepId, replace = false) => navigate(`start?step=${step}`, { replace });

/** "Call it from code", for an agent Get started made: the code steps, calling that agent. */
export const goToCode = (agentKey?: string) => navigate(agentKey ? `start?step=code&agent=${encodeURIComponent(agentKey)}` : "start?step=code");

/** Legacy agent pages address the running session, even when it has a definition. */
export function runPath(preview: boolean, id: string, slug?: string | null) {
  if (preview && slug) return `agents/${encodeURIComponent(slug)}`;
  return `${preview ? "sessions" : "agents"}/${encodeURIComponent(id)}`;
}

/** The time now, ticking while `on`: for elapsed times that count up. */
export function useNow(on: boolean, ms = 1000) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [on, ms]);
  return now;
}

/** Once a first run finishes, the console reads the account again (setup's progress, the credit) without waiting. */
export function useWhenDone(done: boolean, onRan?: () => void) {
  const latest = useRef(onRan);
  latest.current = onRan;
  useEffect(() => {
    if (done) latest.current?.();
  }, [done]);
}

// ---- A screen's top: the way back, a plain title, one sentence

export function ScreenHeader({ back, title, children }: {
  /** Where Back goes: a screen, or wherever they came from. */
  back?: { step: StepId; label: string } | { onClick: () => void; label: string };
  title: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header className="flex flex-col gap-2">
      {back && (
        <button
          type="button"
          onClick={() => ("step" in back ? goTo(back.step) : back.onClick())}
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring -ml-0.5 mb-2 flex w-fit cursor-pointer items-center gap-1.5 text-[13px]/5 font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        >
          <ArrowLeft aria-hidden="true" className="size-3.5" />
          {back.label}
        </button>
      )}
      <h1 className="text-xl/7 font-semibold tracking-tight text-balance sm:text-2xl/8">{title}</h1>
      {children && <p className="text-muted-foreground max-w-xl text-sm/5 text-pretty">{children}</p>}
    </header>
  );
}

// ---- Status: a small square and a word

export type Tone = "live" | "done" | "failed" | "idle" | "waiting";

export function Dot({ tone, className }: { tone: Tone; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "size-1.5 shrink-0",
        tone === "live" && "bg-chart-1 motion-safe:animate-pulse",
        tone === "done" && "bg-foreground",
        tone === "failed" && "bg-destructive",
        tone === "idle" && "bg-muted-foreground/50",
        tone === "waiting" && "bg-waiting",
        className,
      )}
    />
  );
}

// ---- Numbered steps, one open at a time (the same accordion as today's Get started)

export function StepHeading({ n, title, line, state }: { n: number; title: ReactNode; line?: ReactNode; state: "done" | "current" | "later" }) {
  return (
    <span className="flex min-w-0 flex-1 items-start gap-3.5">
      <span
        aria-hidden="true"
        className={cn(
          "flex size-6 shrink-0 items-center justify-center border font-mono text-xs transition-colors",
          state === "done" && "border-foreground bg-foreground text-background",
          state === "current" && "border-foreground",
          state === "later" && "text-muted-foreground group-data-panel-open/accordion-trigger:border-foreground group-data-panel-open/accordion-trigger:text-foreground",
        )}
      >
        {state === "done" ? <Check className="size-3.5" /> : n}
      </span>
      <span className="min-w-0">
        <span
          className={cn(
            "block text-[15px]/6 font-semibold",
            state === "later" && "text-muted-foreground group-data-panel-open/accordion-trigger:text-foreground",
          )}
        >
          {title}
          {state === "done" && <span className="sr-only"> (done)</span>}
        </span>
        {line && <span className="text-muted-foreground block text-[13px]/5 font-normal">{line}</span>}
      </span>
    </span>
  );
}

export function StepTrigger(props: { n: number; title: ReactNode; line?: ReactNode; state: "done" | "current" | "later" }) {
  return (
    <AccordionTrigger className="py-4">
      <StepHeading {...props} />
    </AccordionTrigger>
  );
}

// ---- Copying

const LAYER = "flex items-center justify-center gap-1.5 [grid-area:1/1] transition-opacity duration-150 motion-reduce:transition-none";

/**
 * A copy button that says what it copies, and says "Copied" on itself for 1.5s (no toast). Both faces share one cell,
 * so the button keeps its width.
 */
export function CopyLabelButton({ value, label, onCopy, variant = "ghost", size = "sm", className }: {
  value: string;
  label: string;
  onCopy?: () => void;
  variant?: "ghost" | "default" | "outline";
  size?: "sm" | "default" | "lg";
  className?: string;
}) {
  const { copied, copy } = useCopyFeedback();
  return (
    <Button
      variant={variant}
      size={size}
      className={cn("relative grid shrink-0", variant === "ghost" && "text-muted-foreground hover:text-foreground hover:bg-accent", variant === "ghost" && copied && "text-foreground", className)}
      data-copied={copied || undefined}
      onClick={() => void copy(value).then(onCopy, () => {
        // Clipboard unavailable or denied: nothing changes.
      })}
    >
      <span aria-hidden={copied || undefined} className={cn(LAYER, copied && "opacity-0")}>
        <Copy className="size-3.5" aria-hidden="true" />
        {label}
      </span>
      <span aria-hidden="true" className={cn(LAYER, !copied && "opacity-0")}>
        <Check className="size-3.5" aria-hidden="true" />
        Copied
      </span>
      <span aria-live="polite" className="sr-only">{copied ? "Copied" : ""}</span>
    </Button>
  );
}

/**
 * A terminal command in a code box, with Copy at the right. `lines` is how it shows when it's too long for one line:
 * each break ends in the shell's own `\\` or `&&`, so it still reads as one command. Copy takes the one-line form.
 */
export function CommandBox({ parts, lines, label = "Copy command", onCopy }: { parts: string[]; lines?: string[]; label?: string; onCopy?: () => void }) {
  return (
    <div className="bg-muted flex min-w-0 items-start gap-3 border py-1 pr-1 pl-3 [contain:inline-size]">
      <code className="min-w-0 flex-1 overflow-x-auto py-1 font-mono text-xs/5 whitespace-pre [scrollbar-width:thin]">
        {(lines ?? [parts.join(" ")]).join("\n")}
      </code>
      <CopyLabelButton value={parts.join(" ")} label={label} onCopy={onCopy} />
    </div>
  );
}

/** What their AI will do, where to paste the prompt, and the full text one click away. */
export function PromptCard({ name, prompt, lines, onCopy, extra, hint }: {
  name: string;
  prompt: string;
  lines: string[];
  onCopy?: () => void;
  extra?: ReactNode;
  hint?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="flex flex-col gap-3.5">
      <div className="flex flex-col gap-2">
        <p className="text-[13px]/5 font-medium">{name} will:</p>
        <ul className="flex flex-col gap-2">
          {lines.map(line => (
            <li key={line} className="flex items-start gap-2.5 text-[13px]/5 text-pretty">
              <span aria-hidden="true" className="bg-foreground mt-[7px] size-1 shrink-0" />
              {line}
            </li>
          ))}
        </ul>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <CopyLabelButton value={prompt} label="Copy prompt" variant="default" size="default" onCopy={onCopy} />
        {extra}
        <CollapsibleTrigger
          render={<Button variant="ghost" size="default" className="text-muted-foreground hover:text-foreground ml-auto" />}
        >
          {open ? "Hide the full prompt" : "Show the full prompt"}
          <ChevronDown aria-hidden="true" className="size-3.5 transition-transform duration-150 group-data-panel-open/button:rotate-180 motion-reduce:transition-none" />
        </CollapsibleTrigger>
      </div>
      {hint && <p className="text-[13px]/5">{hint}</p>}
      <CollapsibleContent>
        <div className="bg-background border px-4 py-3">
          <p className="text-muted-foreground max-h-80 overflow-y-auto text-[13px]/5 whitespace-pre-wrap">{prompt}</p>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
