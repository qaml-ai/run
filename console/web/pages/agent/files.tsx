import { useRef, useState } from "react";
import { FolderOpen, Loader2, Upload } from "lucide-react";
import { EmptyState, ErrorAlert, TabIntro } from "@/components/common";
import { RepoBrowser, uploadFiles, uploadLabel } from "@/components/repo-browser";
import { Button } from "@/components/ui/button";
import { api, type AgentDetail } from "@/lib/api";
import { Link } from "@/lib/router";

/** "refs/heads/main" → "main". */
export const branchName = (ref: string) => ref.replace(/^refs\/heads\//, "");

const INTRO = "Files this agent keeps between runs. Each upload or delete saves a new version.";

/**
 * The agent's files: its repository, browsed at its branch. An agent gets a repository the first time it saves a
 * file; until then, Upload files makes one and puts the chosen files in it.
 */
export function AgentFiles({ agent, onRepoReady }: { agent: AgentDetail; onRepoReady: () => void }) {
  const [uploading, setUploading] = useState(0);
  const [error, setError] = useState<string>();
  const input = useRef<HTMLInputElement>(null);

  async function upload(list: FileList | null) {
    const chosen = [...(list ?? [])];
    if (!chosen.length) return;
    setUploading(chosen.length);
    setError(undefined);
    try {
      const repo = await api<{ repoId: string; branch?: string }>(`/v2/agents/${encodeURIComponent(agent.id)}/repo`, { method: "PUT", body: {} });
      await uploadFiles(repo.repoId, repo.branch || agent.branch || "refs/heads/main", "", chosen);
      onRepoReady();
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setUploading(0);
    }
  }

  if (!agent.repoId) {
    return (
      <>
        <TabIntro>{INTRO}</TabIntro>
        <ErrorAlert error={error} />
        <input
          ref={input}
          type="file"
          multiple
          hidden
          onChange={event => { void upload(event.target.files); event.target.value = ""; }}
        />
        <EmptyState
          icon={<FolderOpen />}
          title="No files yet"
          action={
            <Button disabled={uploading > 0} onClick={() => input.current?.click()}>
              {uploading ? <Loader2 className="animate-spin" data-icon="inline-start" /> : <Upload data-icon="inline-start" />}
              {uploadLabel(uploading)}
            </Button>
          }
          docs="files"
          docsLabel="Repositories docs"
        >
          The agent keeps the files it makes here. Upload files you want it to read, and it can use them in its next run.
        </EmptyState>
      </>
    );
  }

  const ref = agent.branch || "refs/heads/main";
  return (
    <div className="grid gap-3">
      <RepoBrowser repoId={agent.repoId} refName={ref} intro={INTRO} />
      <p className="text-muted-foreground text-xs/4">
        Branch <span className="font-mono">{branchName(ref)}</span> of this agent's repository.{" "}
        <Link to={`repos/${agent.repoId}/history`} className="hover:text-foreground underline underline-offset-4">See its history</Link>
      </p>
    </div>
  );
}
