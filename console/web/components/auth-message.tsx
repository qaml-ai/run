import { useEffect, useRef, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { countdownLabel } from "@/lib/account-email";
import { cn } from "@/lib/utils";

/**
 * One state of a sign-in page that isn't a form (a link from an email: verified, expired, check your email): an icon
 * in a square, the headline and one or two sentences, centred like the sign-in page's own heading, then its actions.
 * A new state moves focus to its headline, so a screen reader reads what changed.
 *
 *   <AuthMessage icon={<MailCheck />} title="Email verified" actions={<Button size="lg">Go to the console</Button>}>
 *     maya@example.com is now verified.
 *   </AuthMessage>
 */
export function AuthMessage({ icon, title, children, actions, footer, focus = true }: {
  icon: ReactNode;
  title: string;
  children?: ReactNode;
  /** Full-width buttons, the primary first. */
  actions?: ReactNode;
  /** A quiet line under the actions: a text link back, a note. */
  footer?: ReactNode;
  /** Move focus to the headline when this state appears (off for the first paint of a page). */
  focus?: boolean;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focus) heading.current?.focus({ preventScroll: true });
  }, [focus, title]);
  return (
    <div data-slot="auth-message" className="flex flex-col gap-6">
      <div className="flex flex-col items-center gap-2 text-center">
        <div aria-hidden="true" className="bg-card text-foreground mb-2 flex size-10 items-center justify-center border [&_svg]:size-5">
          {icon}
        </div>
        {/* A title can carry a team's name: a long one wraps rather than leaving the column. */}
        <h1 ref={heading} tabIndex={-1} className="text-xl/7 font-semibold tracking-tight text-balance [overflow-wrap:anywhere] outline-none">{title}</h1>
        {children && <div className="text-muted-foreground grid gap-2 text-sm/5 text-pretty">{children}</div>}
      </div>
      {actions && <div className="grid gap-3">{actions}</div>}
      {footer && <div className="text-muted-foreground text-center text-sm/5">{footer}</div>}
    </div>
  );
}

/**
 * An email address inside muted copy, in ink. It moves to its own line whole rather than breaking at a hyphen or dot;
 * only an address wider than the column wraps inside.
 */
export function Address({ children, trail }: { children: ReactNode; /** Punctuation that follows, kept on its line. */ trail?: string }) {
  return (
    <span className="text-foreground inline-block max-w-full font-medium [overflow-wrap:anywhere]">
      {children}
      {trail && <span className="text-muted-foreground font-normal">{trail}</span>}
    </span>
  );
}

/**
 * "Didn't get it?" under an AuthMessage: a rule, a centred question, and the usual reasons and a way to send again
 * once opened. Closed at first, so the page leads with what happened.
 */
export function MoreHelp({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Collapsible className="border-t pt-4">
      <CollapsibleTrigger className="group/more text-foreground focus-visible:ring-ring focus-visible:ring-offset-background mx-auto flex cursor-pointer items-center gap-1.5 text-sm/5 font-medium outline-none focus-visible:ring-2 focus-visible:ring-offset-2">
        {label}
        <ChevronDown className="size-3.5 shrink-0 transition-transform duration-150 group-data-panel-open/more:rotate-180 motion-reduce:transition-none" aria-hidden="true" />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="grid gap-4 pt-4">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** The reasons inside `MoreHelp`: a short bulleted list in muted 13px. */
export function HelpList({ children }: { children: ReactNode }) {
  return (
    <ul className="text-muted-foreground grid list-disc gap-1.5 pl-4 text-[13px]/5 text-pretty marker:text-[var(--placeholder)]">
      {children}
    </ul>
  );
}

/** One plain sentence inside `MoreHelp`, where a list of one would look like a stray. */
export function HelpNote({ children }: { children: ReactNode }) {
  return <p className="text-muted-foreground text-center text-[13px]/5 text-pretty">{children}</p>;
}

/** "Try again", or "Try again in 9 min" (outlined, waiting) while a rate limit holds. */
export function RetryButton({ wait, onRetry }: { wait: number; onRetry: () => void }) {
  return (
    <Button size="lg" variant={wait > 0 ? "outline" : "default"} className="w-full" disabled={wait > 0} onClick={onRetry}>
      {countdownLabel("Try again", wait)}
    </Button>
  );
}

/** The sign-in page's quiet text link ("Sign up with email", "Back to sign in"): a button that looks like a link. */
export function TextLink({ onClick, children, className, disabled }: { onClick: () => void; children: ReactNode; className?: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "text-foreground decoration-foreground/30 hover:decoration-foreground focus-visible:ring-ring cursor-pointer underline underline-offset-4 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-default disabled:opacity-50",
        className,
      )}
    >
      {children}
    </button>
  );
}
