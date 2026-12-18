import type { Agent } from "@/lib/client/types";

const generatedSlug = /^untitled-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * v3 makes an agent named "Untitled agent", with a generated `untitled-<uuid>` slug, for every session started without
 * one, so a busy account can have thousands. A renamed one is a real agent. (Kept apart from the list's reads so quick
 * find can use it without them.)
 */
export function isUntitledAgent(agent: Agent): boolean {
  return generatedSlug.test(agent.slug) && (agent.name == null || agent.name === "Untitled agent");
}

/** What the console calls an agent: its slug, except a renamed untitled agent, whose generated slug means nothing. */
export function agentLabel(agent: Agent): string {
  return generatedSlug.test(agent.slug) && agent.name ? agent.name : agent.slug;
}

/**
 * Slugs that still look generated but belong to agents someone renamed: they are real agents, so they keep their own rows
 * wherever untitled agents are folded into one.
 */
export function renamedUntitledSlugs(agents: Agent[]): string[] {
  return agents.filter(agent => /^untitled-/i.test(agent.slug) && !isUntitledAgent(agent)).map(agent => agent.slug).sort();
}
