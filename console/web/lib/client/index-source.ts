import { sessionIndexSource } from "./v3/session-index";
import { USE_V3 } from "./version";

/**
 * The session list the shell's shared index reads. The index starts with the entry bundle, before any page loads
 * the data client, so this small module (not api.ts) picks it. api.ts picks the same version.
 */
export const agentIndexSource = USE_V3 ? sessionIndexSource : undefined;
