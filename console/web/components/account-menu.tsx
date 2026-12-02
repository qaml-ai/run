import { ChevronsUpDown, LogOut, Rocket, Settings } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { AccountMark, accountDetail, accountName } from "@/components/signed-in-as";
import { api, type Me } from "@/lib/api";
import { SETTINGS_ITEM } from "@/lib/nav";
import { navigate } from "@/lib/router";

async function signOut() {
  await api("/console/auth/logout", { method: "POST", body: {} });
  location.assign("/console/");
}

/** The sidebar's account button: mark, name, chevron. Its menu holds Settings, the Get started guide and Sign out. */
export function AccountMenu({ me }: { me: Me }) {
  const name = accountName(me);
  const detail = accountDetail(me);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger className="hover:bg-muted data-[popup-open]:bg-muted focus-visible:ring-ring flex h-10 w-full cursor-pointer items-center gap-2.5 px-2.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset">
        <AccountMark name={name} />
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{name}</span>
        <ChevronsUpDown aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" sideOffset={6} className="w-[var(--anchor-width,13.5rem)]">
        <div className="px-2.5 pt-2 pb-2.5">
          <p className="truncate text-[13px] font-medium">{name}</p>
          {detail && <p className="text-muted-foreground mt-0.5 truncate text-xs">{detail}</p>}
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => navigate(SETTINGS_ITEM.to)}>
          <Settings aria-hidden="true" />
          Settings
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => navigate("start")}>
          <Rocket aria-hidden="true" />
          Get started guide
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => void signOut()}>
          <LogOut aria-hidden="true" />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
