import { personFullName } from "@/pages/sessions/model";
import type { SessionDetail } from "@/lib/client/types";

/**
 * Who a session belongs to when it isn't yours: their name (`guessed` when only the session's own name says so), the id
 * its tools are told it acts as, that it answers a channel, or, with none of those known, that other people use it.
 */
export type SessionOwner = { name?: string; guessed?: boolean; actsAs?: string; channel?: true };

/** A channel's conversations have a key it made (`ch_…`), and only some of them say which channel on the session. */
const fromChannel = (session: SessionDetail) => !!session.channel || session.key.startsWith("ch_");

/**
 * Whether a session is someone else's, from what the page has read. An account connected by a sign-in stays with the
 * session, and an MCP server is told the session is this person (docs/guides/tools.md, `sub`), whoever sent the
 * message. So a sign-in page is shown only when nothing here points to another person, not only on your own runs.
 */
export function someoneElses(session: SessionDetail, runs: readonly { actor?: string; personId?: string }[]): SessionOwner | undefined {
  const actors = runs.map(run => run.actor?.trim() || run.personId?.trim()).filter(actor => !!actor);
  const keyName = personFullName(undefined, session.key);
  const channel = fromChannel(session);
  if (!session.toolIdentity && !channel && !keyName && !actors.length) return;
  const actsAs = session.toolIdentity?.subject?.trim();
  // Runs name the person only when they all name the same one: a channel's conversation can hold several.
  const names = new Set(actors.map(actor => personFullName(actor)));
  const known = personFullName(actsAs) ?? (names.size === 1 ? [...names][0] : undefined);
  const name = known ?? keyName;
  return name ? { name, guessed: !known } : actsAs ? { actsAs } : channel ? { channel } : {};
}
