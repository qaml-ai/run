import { Component, Suspense, useRef, type ReactNode } from "react";
import { ArrowRight, Menu, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { RunLogo } from "@/components/ui/logo";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { AccountMenu } from "@/components/account-menu";
import { CreditChip, CreditRow } from "@/components/billing-banner";
import { FootNav, SettingsNav } from "@/components/console-nav";
import type { Billing, Me } from "@/lib/api";
import type { Route } from "@/lib/nav";
import type { Step } from "@/lib/onboarding";
import { Link } from "@/lib/router";
import { cn, lazyNamed } from "@/lib/utils";

const MainNav = lazyNamed(() => import("@/components/main-nav"), "MainNav");
// Settings has its own nav and shares the same search and ⌘K.
const SidebarSearch = lazyNamed(() => import("@/components/command-search"), "SidebarSearch");

// The logo and account menu stay usable if this chunk fails.
class MainNavBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? null : this.props.children; }
}

export interface SidebarProps {
  route: Route;
  me: Me;
  billing?: Billing;
  /** The `to` of the current main or settings item, if any. */
  current?: string;
  overviewTo: string;
  /** Get started's steps while setup is open and they have loaded; undefined hides the card. */
  setup?: Step[];
  /** Get started is the page shown. */
  starting: boolean;
}

/**
 * Get started's progress, above the nav while setup is open. It appears once the steps have loaded (opening, never
 * reserving space) and closes when they're done or skipped.
 */
function SetupCard({ steps, active }: { steps?: Step[]; active: boolean }) {
  const open = !!steps?.some(step => !step.done);
  // While it closes, the card keeps showing the last open state instead of emptying mid-animation.
  const shown = useRef(steps);
  if (open) shown.current = steps;
  const done = shown.current?.filter(step => step.done).length ?? 0;
  const total = shown.current?.length ?? 3;
  const next = shown.current?.find(step => !step.done);
  return (
    <Collapsible open={open}>
      <CollapsibleContent>
        <div className="pb-4">
          <Link
            to="start"
            aria-current={active ? "page" : undefined}
            className={cn(
              "group bg-card focus-visible:ring-ring block border px-2.5 py-2.5 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background",
              active ? "border-foreground" : "border-sidebar-border hover:border-strong",
            )}
          >
            <span className="flex items-baseline justify-between gap-2">
              <span className="text-[13px] font-medium">Get started</span>
              <span aria-hidden="true" className="text-muted-foreground font-sans text-xs tabular-nums">
                {done}/{total}
              </span>
              <span className="sr-only">{`${done} of ${total} steps done.`}</span>
            </span>
            <span aria-hidden="true" className="bg-sidebar-border mt-2 block h-0.5">
              <span className="bg-foreground block h-full transition-[width] duration-300" style={{ width: `${(done / total) * 100}%` }} />
            </span>
            {next && (
              <span className="text-muted-foreground mt-2 flex items-center gap-2 text-xs">
                <span className="truncate">Next: {next.label}</span>
                <ArrowRight
                  aria-hidden="true"
                  className="ml-auto size-3.5 shrink-0 transition-transform group-hover:translate-x-0.5 motion-reduce:transition-none"
                />
              </span>
            )}
          </Link>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** The sidebar's whole column, for the desktop aside and the mobile sheet alike. */
export function SidebarContent({ route, me, billing, current, overviewTo, setup, starting, end }: SidebarProps & { end?: ReactNode }) {
  return (
    <div className="flex h-full flex-col">
      <div className="flex h-14 shrink-0 items-center px-5">
        <Link to={overviewTo} aria-label="camelRun home" className="focus-visible:ring-ring -m-1 p-1 outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background">
          <RunLogo />
        </Link>
        {end}
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 pt-1 pb-3">
        {route.area === "settings" ? (
          <SettingsNav current={current} teams={!!me.team} search={(
            <MainNavBoundary>
              <Suspense fallback={<div aria-hidden="true" className="border-border bg-background mb-2 h-8 shrink-0 border" />}><SidebarSearch /></Suspense>
            </MainNavBoundary>
          )} />
        ) : (
          <>
            <SetupCard steps={setup} active={starting} />
            <MainNavBoundary>
              <Suspense fallback={null}><MainNav current={current} overviewTo={overviewTo} /></Suspense>
            </MainNavBoundary>
            <div className="min-h-6 flex-1" />
            <FootNav />
          </>
        )}
      </div>
      <div className="border-sidebar-border flex shrink-0 flex-col gap-1 border-t p-3">
        {/* A link to Billing in every state; Add credit lives in the page's notice, not here. */}
        <CreditRow billing={billing} />
        <AccountMenu me={me} />
      </div>
    </div>
  );
}

/** Under 1024px the bar holds the menu button, logo and credit chip. */
export function MobileTopBar({ billing, homeTo, onOpenNav }: {
  billing?: Billing; homeTo: string; onOpenNav: () => void;
}) {
  return (
    <header className="bg-sidebar border-sidebar-border sticky top-0 z-30 flex h-14 shrink-0 items-center border-b pr-4 pl-2 sm:pr-6 sm:pl-4 lg:hidden">
      <Button
        variant="ghost"
        size="icon"
        className="relative size-10"
        aria-label="Open navigation"
        onClick={onOpenNav}
      >
        <Menu className="size-5" />
      </Button>
      <Link to={homeTo} aria-label="camelRun home" className="focus-visible:ring-ring ml-1 p-1 outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background">
        <RunLogo />
      </Link>
      <div className="ml-auto">
        <CreditChip billing={billing} />
      </div>
    </header>
  );
}

/** Under 1024px the sidebar opens from the left, 300px wide, with the same contents. */
export function NavSheet({ open, onOpenChange, ...props }: SidebarProps & { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Sheet open={open} onOpenChange={next => onOpenChange(next)}>
      <SheetContent
        side="left"
        showCloseButton={false}
        className="bg-sidebar text-sidebar-foreground border-sidebar-border lg:hidden"
        onClick={event => {
          // Choosing the page that's already open changes nothing, so close on any link.
          if ((event.target as HTMLElement).closest("a")) onOpenChange(false);
        }}
      >
        <SheetTitle className="sr-only">Navigation</SheetTitle>
        <SidebarContent
          {...props}
          end={
            <Button variant="ghost" size="icon" className="-mr-3 ml-auto size-10" aria-label="Close navigation" onClick={() => onOpenChange(false)}>
              <X className="size-5" />
            </Button>
          }
        />
      </SheetContent>
    </Sheet>
  );
}
