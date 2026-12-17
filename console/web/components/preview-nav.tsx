import { useId } from "react";
import { Bot, FlaskConical, LayoutGrid, MessageSquare } from "lucide-react";
import { SidebarSearch } from "@/components/command-search";
import { NavLink } from "@/components/console-nav";
import { BUILD_NAV, type NavItem } from "@/lib/nav";

const previewItems: NavItem[] = [
  { to: "", label: "Home", icon: LayoutGrid },
  { to: "agents", label: "Agents", icon: Bot },
  { to: "sessions", label: "Sessions", icon: MessageSquare },
  { to: "experiments", label: "Experiments", icon: FlaskConical },
];

export function PreviewNav({ current, overviewTo }: { current?: string; overviewTo: string }) {
  const setup = useId();
  return (
    <>
      <SidebarSearch />
      <nav aria-label="Main" className="flex flex-col gap-0.5">
        {previewItems.map(item => (
          <NavLink key={item.to} item={item} to={item.to || overviewTo} active={current === item.to} />
        ))}
      </nav>
      <div aria-hidden="true" className="bg-sidebar-border mx-2.5 my-2.5 h-px" />
      <div id={setup} className="text-muted-foreground px-2.5 pb-1 text-xs/4 font-medium">Setup</div>
      <nav aria-labelledby={setup} className="flex flex-col gap-0.5">
        {BUILD_NAV.filter(item => item.to !== "definitions").map(item => (
          <NavLink key={item.to} item={item} active={current === item.to} />
        ))}
      </nav>
    </>
  );
}
