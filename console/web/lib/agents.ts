/**
 * The agent a channel's "Send a test message" runs on: `ch_<channel>_console-test_<hash>` (adapterAgentKey in
 * v2/worker/src/channels/agents.ts, for the conversation key "console-test"). Lists leave it out.
 */
const isChannelTestAgent = (key: string) => /^ch_.+_console-test(?:_[0-9a-f]{10})?$/.test(key);

/** Lists leave out the test session that a channel links to from Activity. */
export const listedAgents = <T extends { key: string }>(agents: readonly T[]): T[] => agents.filter(agent => !isChannelTestAgent(agent.key));
