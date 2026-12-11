import { cn } from "@/lib/utils";
import darkLogo from "@/assets/camelai-logo-dark.svg";
import lightLogo from "@/assets/camelai-logo-light.svg";

// Theme switching relies on display classes on the imgs — control outer
// visibility with a wrapper element, never via the className prop.
export function FullLogo({ className }: { className?: string }) {
  return (
    <>
      <img src={lightLogo} alt="camelAI" className={cn("block dark:hidden", className)} />
      <img src={darkLogo} alt="camelAI" className={cn("hidden dark:block", className)} />
    </>
  );
}

/** The console names the product, camelRun: camelAI's mark beside the name, in the body face. */
export function RunLogo({ className }: { className?: string }) {
  return (
    <span className={cn("text-foreground inline-flex items-center gap-2 text-base font-semibold tracking-tight", className)}>
      <img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" className="size-5 dark:invert" />camelRun
    </span>
  );
}

/** Google's "G", in the text color: the console is monochrome. */
export function GoogleMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true" fill="currentColor">
      <path d="M12 10.2v3.9h5.5c-.2 1.3-1.6 3.9-5.5 3.9-3.3 0-6-2.7-6-6.1s2.7-6.1 6-6.1c1.9 0 3.1.8 3.8 1.5l2.6-2.5C16.8 3.3 14.6 2.3 12 2.3 6.6 2.3 2.3 6.6 2.3 12s4.3 9.7 9.7 9.7c5.6 0 9.3-3.9 9.3-9.5 0-.6-.1-1.1-.2-1.6H12z" />
    </svg>
  );
}
