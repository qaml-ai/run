import { useEffect, useRef, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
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
        <h1 ref={heading} tabIndex={-1} className="text-xl/7 font-semibold tracking-tight text-balance outline-none">{title}</h1>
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
