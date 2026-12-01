import { Avatar, AvatarFallback, initials } from "@/components/ui/avatar";
import { accountLabel, type Me } from "@/lib/api";

type Who = Pick<Me, "tenant" | "login" | "name" | "email">;

/** Who is signed in: their name, else GitHub login or account name, never a sign-in account's id. */
export const accountName = (me: Who) => me.name?.trim() || me.login || accountLabel(me.tenant) || "Your account";

/** The line under the name: the email address, else the GitHub login when the name isn't already that. */
export const accountDetail = (me: Who) => me.email || (me.login && me.login !== accountName(me) ? me.login : undefined);

/** The account's square mark: initials, since there's no profile picture to show. */
export function AccountMark({ name }: { name: string }) {
  return (
    <Avatar aria-hidden="true">
      <AvatarFallback>{initials(name)}</AvatarFallback>
    </Avatar>
  );
}
