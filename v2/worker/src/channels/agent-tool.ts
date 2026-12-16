import { Buffer } from "node:buffer";
import { defineExtension, defineTool, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import { arr, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import { CamelFsClient, normalizeRepoPath } from "../camelfs.ts";
import { ApiError, extractApiError, type AgentConfig, type Env } from "../types.ts";
import { getChannelStub } from "./stub.ts";

/**
 * `send_channel_message`: a channel agent posts on its channel outside a reply, for schedules and proactive messages.
 *
 * It goes to this thread (the turn's, or the agent's latest conversation when a schedule runs it), to a conversation
 * the channel already knows (`conversation`, optionally `thread`), or to a new thread in it (`to: "new"`). An agent that
 * answers a whole channel (`conversation: "channel"`) names a thread it has seen with `thread` alone (or `"new"`). Files are
 * workspace paths. The ChannelDO checks the conversation is known, applies the channel's proactive cap, and sends
 * through the same ordered outbox as replies.
 *
 * Named `send_channel_message` because the delegate suite already has `send_message` (to a child agent).
 */

export const CHANNEL_TOOL_NAME = "send_channel_message";
const MAX_FILES = 5;
const MAX_FILE_BYTES = 50 * 1000 * 1000;

export interface ChannelToolOptions {
  env: Env;
  getConfig: () => AgentConfig;
  getRunId: () => string;
  ensureRepo: () => Promise<{ repoId: string; lineage: string; branch: string }>;
}

function guessType(path: string): string {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  return ({
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", pdf: "application/pdf",
    txt: "text/plain", md: "text/markdown", csv: "text/csv", json: "application/json", html: "text/html", zip: "application/zip",
  } as Record<string, string>)[ext] ?? "application/octet-stream";
}

export function createChannelToolExtension(options: ChannelToolOptions): Extension {
  const tool = defineTool({
    structuredOutputSchema: unknown(),
    name: CHANNEL_TOOL_NAME,
    description:
      "Send a message on this agent's channel (Telegram, Slack or email): to this thread (default), to a known conversation " +
      "(`conversation`, optional `thread`), or as a new thread in it (`to: \"new\"`). Use it for scheduled or proactive " +
      "messages; your normal reply already goes to the person who wrote. `files` are workspace paths to attach. " +
      "Where messages name their thread (you answer a whole channel), `thread` alone writes in a thread you have seen, " +
      "or `\"new\"` for a top-level message; left out, the thread you are answering.",
    parameters: obj(
      {
        text: opt(str({ description: "Markdown text to send." })),
        to: opt(str({ description: '"this" (default) or "new" (a new thread in this agent\'s conversation).' })),
        conversation: opt(str({ description: "A conversation you have been spoken to in (from a message's origin)." })),
        thread: opt(str({ description: 'A thread in that conversation; without `conversation`, a thread of yours you have seen (from a message header), or "new" for a top-level message.' })),
        files: opt(arr(str(), { description: `Workspace file paths to attach (at most ${MAX_FILES}).` })),
      },
      { open: false },
    ),
    async execute(args, api) {
      const cfg = options.getConfig();
      if (!cfg.channel) throw new ApiError(400, "not_a_channel_agent", "This agent is not attached to a channel");
      if (!options.env.MEDIA_BUCKET && args.files?.length) {
        throw new ApiError(503, "media_unavailable", "Sending files needs the MEDIA_BUCKET binding");
      }
      const runId = options.getRunId();
      const files: { r2Key: string; name: string; contentType: string; size: number }[] = [];
      if (args.files?.length) {
        if (args.files.length > MAX_FILES) throw new ApiError(400, "too_many_files", `At most ${MAX_FILES} files per message`);
        const repo = await options.ensureRepo();
        const cfs = new CamelFsClient(options.env, cfg.tenantId);
        for (const rawPath of args.files) {
          const path = normalizeRepoPath(rawPath);
          const read = await cfs.read(repo.lineage, { at: repo.branch, path });
          let bytes: Uint8Array;
          if (read.base64 !== null) {
            const buf = Buffer.from(read.base64, "base64");
            bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
          } else {
            bytes = new TextEncoder().encode(read.content ?? "");
          }
          if (bytes.byteLength > MAX_FILE_BYTES) throw new ApiError(413, "file_too_large", `${path} is over 50 MB`);
          const name = path.slice(path.lastIndexOf("/") + 1) || "file";
          const contentType = guessType(path);
          const r2Key = `channels/${cfg.channel.id}/out/${runId || "norun"}/${api.callId}/${name}`;
          await options.env.MEDIA_BUCKET!.put(r2Key, bytes, { httpMetadata: { contentType } });
          files.push({ r2Key, name, contentType, size: bytes.byteLength });
        }
      }
      const to = args.conversation ? { conversation: args.conversation, ...(args.thread ? { thread: args.thread } : args.to === "new" ? { thread: "new" } : {}) }
        : args.to === "new" || args.thread === "new" ? "new" as const
        : args.thread ? { thread: args.thread }
        : "this" as const;
      try {
        const result = await getChannelStub(options.env, cfg.channel.id).agentSend({
          tenantId: cfg.tenantId, agentId: cfg.id, to, ...(args.text ? { text: args.text } : {}), files,
          ...(runId ? { runId } : {}), idempotencyKey: `${runId}:${api.callId}`,
        });
        // V2-L83: codemode sees only structuredOutput. Keep the same receipt as a direct call.
        const message = `Queued ${result.queued} part(s) to conversation ${result.conversation}${result.thread ? ` thread ${result.thread}` : ""}.`;
        return {
          output: [{ type: "text", text: message }],
          structuredOutput: { queued: result.queued, conversation: result.conversation, thread: result.thread, ...(result.duplicate ? { duplicate: true } : {}), message },
        };
      } catch (error) {
        const known = extractApiError(error);
        return {
          isError: true,
          output: [{ type: "text", text: `send_channel_message failed: ${known?.code ?? "error"}: ${known?.message ?? (error as Error).message}` }],
        };
      }
    },
  });
  return defineExtension({
    name: "camelrun-channel",
    namespace: { name: "channel", description: "Send messages on the agent's channel" },
    tools: [tool as ToolRegistration],
  });
}
