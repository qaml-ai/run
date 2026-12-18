import { api } from "@/lib/api";
import type { AttachedFile } from "@/lib/client/sessions";
import { fileToBase64 } from "@/lib/utils";

/**
 * Writes the files a message carries into the session's repository as one new version (`uploads/<time>-<name>`) and
 * names them for the run. The repository is made on the first upload, the same way the Files tab makes it. Repository
 * writes have no v3 route; the message itself is sent through the client.
 */
export async function uploadAttachments(sessionId: string, files: globalThis.File[]): Promise<AttachedFile[]> {
  const repo = await api<{ repoId: string; branch?: string }>(`/v2/agents/${encodeURIComponent(sessionId)}/repo`, { method: "PUT", body: {} });
  const now = Date.now();
  const puts = await Promise.all(files.map(async file => ({
    path: `uploads/${now}-${file.name}`,
    base64: await fileToBase64(file, `Couldn't read ${file.name}`),
  })));
  const written = await api<{ commit: string }>(`/v2/repos/${encodeURIComponent(repo.repoId)}/write`, {
    method: "POST",
    body: { ref: repo.branch || "refs/heads/main", message: "console attachment upload", puts },
  });
  return files.map((file, i) => ({ path: puts[i]!.path, commit: written.commit, contentType: file.type || "application/octet-stream" }));
}
