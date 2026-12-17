import { bytesToHex } from "../../../shared/sha256.ts";
import { API_ERROR_CODES } from "../lib/error-codes.ts";

// Product choices shared by the native API, tenant index, hosted MCP and documentation.
export const AGENT_PREFIX = "agent_";
const idBytes = 16;
export const AGENT_ID_SQL = `?1 || lower(hex(randomblob(${idBytes})))`;
export const UNTITLED_AGENT = "Untitled agent";
export const UNASSIGNED = "unassigned";
export const V3_SEGMENT = /^(?!\.{1,2}$)[^/\\\x00-\x1f]+$/;
export const STATUS = { active: "active", waiting: "waiting", queued: "queued", idle: "idle", deleting: "deleting" } as const;
export type SessionStatus = typeof STATUS[keyof typeof STATUS];

export const isAgentId = (ref: string) => ref.startsWith(AGENT_PREFIX)
  && ref.length === AGENT_PREFIX.length + 2 * idBytes && /^[0-9a-f]+$/.test(ref.slice(AGENT_PREFIX.length));
export const newAgentId = () => AGENT_PREFIX + bytesToHex(crypto.getRandomValues(new Uint8Array(idBytes)));
export const newAgentSlug = () => "untitled-" + crypto.randomUUID();
export const isInlineSession = (agent?: string) => agent === undefined;

// A queued turn behind a blocking input cannot run. Independent running work takes precedence.
export function sessionStatus(work: { running: boolean; queued: boolean; waiting: boolean }): SessionStatus {
  if (work.running) return STATUS.active;
  if (work.waiting) return STATUS.waiting;
  return work.queued ? STATUS.queued : STATUS.idle;
}

// One pass in either direction so a definition never becomes a session.
const nouns = new Map([["agent", "session"], ["definition", "agent"]]);
const storedNouns = new Map([...nouns].map(([key, value]) => [value, key]));
const translateCode = (code: string, words: Map<string, string>) =>
  code.split("_").map(part => words.get(part) ?? part).join("_");
export const v3ErrorCode = (code: string) => translateCode(code, nouns);
export function storedErrorCode(code: string) {
  // Native browser and voice session errors already use the public spelling.
  const stored = translateCode(code, storedNouns);
  return Object.hasOwn(API_ERROR_CODES, stored) && v3ErrorCode(stored) === code ? stored : code;
}
