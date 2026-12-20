// Transcript calls and results pair by call id, independently of indexed run steps.
export type Message = {
  seq: number; runId: string | null; role: "user" | "assistant" | "tool" | "system"; at: number;
  text?: string;
  toolCalls?: { id: string; name: string; args?: Record<string, unknown> }[];
  toolResult?: { callId: string; tool?: string; ok: boolean; text?: string };
  files?: { path: string }[];
};

export type SessionHistory = {
  messages: Message[]; earlier: number | null;
  compaction?: { id: string; upToSeq: number; summary: string };
};
