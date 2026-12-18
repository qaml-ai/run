import { api } from "@/lib/api";
import type { AttachedFile } from "@/lib/client/sessions";
import { fileToBase64 } from "@/lib/utils";

/** Save one batch in the session workspace and pass its pinned references to the message. */
export async function uploadAttachments(sessionId: string, files: globalThis.File[]): Promise<AttachedFile[]> {
  const uploads = await Promise.all(files.map(async file => ({
    name: file.name,
    base64: await fileToBase64(file, `Couldn't read ${file.name}`),
    contentType: file.type || "application/octet-stream",
  })));
  const result = await api<{ files: AttachedFile[] }>(`/v3/sessions/${encodeURIComponent(sessionId)}/files`, {
    method: "POST", body: { files: uploads },
  });
  return result.files;
}
