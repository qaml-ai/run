import { useId, type ReactNode } from "react";
import { Card } from "@/components/ui/card";
import { TableFrame } from "@/components/ui/table";
import { cn } from "@/lib/utils";

/**
 * One section of a Settings page (Account, API keys, Models, Billing): a 16/600 title, one plain sentence, actions on
 * the right, then its Card or TableFrame. Sections stack 40px apart (`SettingsSections`).
 *
 *   <SettingsSection title="Profile" description="Who you're signed in as.">
 *     <Card>…</Card>
 *   </SettingsSection>
 */
export function SettingsSection({ id: anchor, title, description, actions, children, className }: {
  /** For links to the section (`#auto-top-up`). */
  id?: string;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const id = useId();
  return (
    <section id={anchor} data-slot="settings-section" aria-labelledby={id} className={cn("grid min-w-0 gap-3", anchor && "scroll-mt-20 lg:scroll-mt-8", className)}>
      <div className="flex min-h-8 flex-wrap items-start justify-between gap-x-4 gap-y-2">
        {/* At least 320px for the words, so on phones the actions wrap under them instead of squeezing them. */}
        <div className="min-w-0 flex-1 basis-80">
          <h2 id={id} className="text-base/6 font-semibold">{title}</h2>
          {description && <p className="text-muted-foreground mt-0.5 text-[13px]/5 text-pretty">{description}</p>}
        </div>
        {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

/** The column of a Settings page's sections, 40px apart. */
export function SettingsSections({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("grid min-w-0 gap-10", className)}>{children}</div>;
}

/**
 * A Settings card of label / value rows (Account, Billing's Plan): the label on the left, above the value on phones;
 * rows 44px at least, ruled between, inset 20px like a Card's content.
 */
export function SettingsRows({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <Card className={cn("gap-0 py-0", className)}>
      <dl className="px-5">{children}</dl>
    </Card>
  );
}

/**
 * One row of `SettingsRows`. With `action`, the value is a muted sentence (a span) and a button, which sits at the
 * row's right edge, so the buttons of a card line up.
 */
export function SettingsRow({ label, action, children }: { label: ReactNode; action?: boolean; children: ReactNode }) {
  return (
    <div className="grid min-h-11 gap-0.5 border-t py-2.5 first:border-t-0 sm:grid-cols-[10rem_minmax(0,1fr)] sm:items-center sm:gap-4">
      <dt className="text-muted-foreground flex items-center gap-1 text-[13px]/5">{label}</dt>
      <dd
        className={cn(
          "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[13px]/5",
          action && "justify-between gap-x-4 gap-y-2 max-sm:[&>div]:basis-full max-sm:[&>span]:basis-full [&>span]:min-w-0 [&>span]:flex-1 [&>span]:basis-56 [&>span]:text-muted-foreground",
        )}
      >
        {children}
      </dd>
    </div>
  );
}

/** A collection with nothing in it yet: one muted line in a table frame, a row's height. */
export function SettingsEmpty({ children }: { children: ReactNode }) {
  return (
    <TableFrame>
      <p className="text-muted-foreground flex min-h-11 items-center px-3 py-2.5 text-[13px]/5 text-pretty">{children}</p>
    </TableFrame>
  );
}
