import { useAgents } from "@/lib/client/agents";

/** Whether any agent in scope can hand off: undefined while agents load. */
export function useCanHandOff(agent?: string): boolean | undefined {
  const agents = useAgents();
  if (!agents.data) return undefined;
  return agents.data.some(a => (!agent || a.slug === agent) && !!a.config.handoffTools?.length);
}
