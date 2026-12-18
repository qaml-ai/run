import type { ReactNode } from "react";

/**
 * Mock F's handed-off marker, a half-filled grey square, plus its words. It draws exactly what `StatusDot` tone
 * `handedOff` draws in PR #2097; once that lands on main, the three uses in Sessions switch to it and this file goes.
 */
export function HandedOffDot({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-2 text-[13px]/5">
      <span
        aria-hidden="true"
        className="size-2 shrink-0 bg-[linear-gradient(90deg,var(--placeholder)_50%,transparent_50%)] shadow-[inset_0_0_0_1px_var(--placeholder)]"
      />
      {children}
    </span>
  );
}
