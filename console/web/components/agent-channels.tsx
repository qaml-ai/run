import { FlaskConical } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { RefLink } from "@/components/ui/table";
import type { Channel } from "@/lib/api";
import type { ChannelConversation } from "@/lib/agents";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";
import { kindLabel } from "@/pages/channels/shared";

/**
 * How an agent's page ties it to channels. A channel answers with a definition, not with an agent: each of its
 * conversations gets an agent of its own (keyed `ch_…`), made from the channel's definition. So the page names a
 * channel's agent by its channel and conversation, and an ordinary agent shows the channels that use its definition.
 * Each channel's link opens its sheet on Integrations › Channels (`?channel=<id>`).
 */

const CHANNELS = "integrations/channels";
/** One channel, open in its sheet on Integrations › Channels. */
export const channelPath = (id: string) => `${CHANNELS}?channel=${encodeURIComponent(id)}`;

/** The (i) beside a channel agent's title: who made it, what it remembers, and the name code uses. */
export function ChannelAgentInfo({ found, agentKey }: { found: ChannelConversation; agentKey: string }) {
  const channel = found.channel.name;
  const made = {
    test: <>“Send a test message” on the {channel} channel writes to this agent, apart from its real conversations.</>,
    shared: <>The {channel} channel answers every message in this agent, so everyone who writes shares one memory.</>,
    user: <>The {channel} channel made this agent for one person, so it remembers only their conversation.</>,
  }[found.scope as "test" | "shared" | "user"] ?? (
    <>The {channel} channel made this agent for one conversation, so it remembers only that one.</>
  );
  return (
    <>
      {made} Your code reaches it by its name, <code className="break-all">{agentKey}</code>.
    </>
  );
}

/** The meta line's last part on a channel agent's page: which conversation, in which channel (a link to its sheet). */
export function ChannelOrigin({ found }: { found: ChannelConversation }) {
  const which = found.scope === "user" ? "One person's conversation in"
    : found.scope === "shared" ? "The shared conversation in"
      : found.scope === "test" ? "The test conversation in"
        : "One conversation in";
  return (
    <span className="min-w-0">
      {which} <RefLink to={channelPath(found.channel.id)}>{found.channel.name}</RefLink>
    </span>
  );
}

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

/**
 * "4 channels": the channels that answer with this definition, with their names in a card on hover, each a link to
 * that channel's sheet. The count opens Channels, or the channel itself when there's one. None: nothing.
 */
export function DefinitionChannels({ definition, channels }: { definition: string; channels: readonly Channel[] }) {
  const using = channels.filter(channel => channel.definition === definition);
  if (!using.length) return null;
  return (
    <HoverCard>
      <HoverCardTrigger
        render={<Link to={using.length === 1 ? channelPath(using[0].id) : CHANNELS} />}
        className="text-foreground decoration-foreground/30 hover:decoration-foreground focus-visible:ring-ring focus-visible:ring-offset-background underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-offset-2"
      >
        {plural(using.length, "channel")}
      </HoverCardTrigger>
      <HoverCardContent align="start" className="w-72">
        <p className="text-pretty">
          {using.length === 1 ? "This channel answers" : "These channels answer"} with <span className="font-mono text-xs whitespace-nowrap">{definition}</span> too.
          Each conversation gets an agent of its own.
        </p>
        <ul className="mt-3 grid gap-1.5">
          {using.map(channel => (
            <li key={channel.id}>
              <Link
                to={channelPath(channel.id)}
                className="focus-visible:ring-ring flex min-w-0 items-baseline justify-between gap-3 outline-none focus-visible:ring-2"
              >
                <span className="min-w-0 truncate font-mono text-xs underline-offset-4 hover:underline">{channel.name}</span>
                <span className="text-muted-foreground shrink-0 text-xs">{kindLabel(channel)}</span>
              </Link>
            </li>
          ))}
        </ul>
      </HoverCardContent>
    </HoverCard>
  );
}

/**
 * Over a channel's test agent, where "Open run" after "Send a test message" lands: what this conversation is, and the
 * way back to the channel: its sheet, or Channels when it isn't listed.
 */
export function TestConversationNote({ channel }: { channel?: Pick<Channel, "id" | "name"> }) {
  return (
    <div role="note" className="bg-card mb-4 flex flex-col gap-2.5 border px-3.5 py-2.5 text-[13px]/5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <p className="flex min-w-0 items-start gap-2 text-pretty">
        <FlaskConical className="text-muted-foreground mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <span>
          This is {channel ? <>the <span className="font-medium">{channel.name}</span> channel's</> : "a channel's"} test
          conversation: “Send a test message” writes here, apart from its real conversations.
        </span>
      </p>
      <Link to={channel ? channelPath(channel.id) : CHANNELS} className={cn(buttonVariants({ variant: "outline", size: "sm" }), "shrink-0 self-start sm:self-auto")}>
        {channel ? `Back to ${channel.name}` : "Back to channels"}
      </Link>
    </div>
  );
}
