import { Fragment, useCallback, useEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import { Download, Eye, File, FileText, Folder, FolderOpen, Image, ListTree, Loader2, Trash2, Upload } from "lucide-react";
import { AgentMarkdown } from "@/components/agent-markdown";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from "@/components/ui/breadcrumb";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableMeta, TableName, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { CodeBlock, EmptyState, ErrorAlert, TabIntro } from "@/components/common";
import { RowMenu } from "@/components/row-menu";
import { api, formatBytes, type RepoLsEntry, type RepoReadResult } from "@/lib/api";
import { cn } from "@/lib/utils";

const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const folderOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const joinPath = (dir: string, name: string) => (dir ? `${dir.replace(/\/$/, "")}/${name}` : name);
const extOf = (path: string) => (nameOf(path).includes(".") ? path.slice(path.lastIndexOf(".") + 1).toLowerCase() : "");
const PREVIEW_LIMIT = 128 * 1024;

const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  json: "application/json",
  md: "text/markdown",
  txt: "text/plain",
  ts: "text/typescript",
  tsx: "text/typescript",
  js: "text/javascript",
  py: "text/x-python",
  go: "text/x-go",
  css: "text/css",
  html: "text/html",
  yaml: "text/yaml",
  yml: "text/yaml",
  csv: "text/csv",
};
const guessMime = (path: string) => MIME[extOf(path)] ?? "application/octet-stream";

/** The language label a code preview shows, from the file's extension. */
const LANGUAGES: Record<string, string> = {
  ts: "typescript", tsx: "typescript", js: "javascript", py: "python", go: "go", json: "json", css: "css",
  html: "html", yaml: "yaml", yml: "yaml", csv: "csv", sh: "shell", sql: "sql", txt: "text",
};

function fileToBase64(file: globalThis.File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error(`Couldn't read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

function FileIcon({ path, className }: { path: string; className?: string }) {
  const mime = guessMime(path);
  const Icon = mime.startsWith("image/") ? Image : mime.startsWith("text/") || mime === "application/json" ? FileText : File;
  return <Icon className={cn("text-muted-foreground size-4 shrink-0", className)} aria-hidden="true" />;
}

/**
 * Saves files into a folder of a repository as one new version (`/v2/repos/:repoId/write`). The agent's Files tab uses
 * it too, for the first upload into a repository it has just made.
 */
export async function uploadFiles(repoId: string, refName: string, dir: string, files: globalThis.File[]) {
  const puts = await Promise.all(files.map(async file => ({ path: joinPath(dir, file.name), base64: await fileToBase64(file) })));
  await api(`/v2/repos/${encodeURIComponent(repoId)}/write`, {
    method: "POST",
    body: { ref: refName, message: `Upload ${files.map(f => f.name).join(", ")}`, puts },
  });
}

/** "Upload files", or "Uploading 2 files…" while it's busy. */
export function uploadLabel(uploading: number) {
  return uploading ? `Uploading ${uploading === 1 ? "1 file" : `${uploading} files`}…` : "Upload files";
}

async function downloadFile(repoId: string, path: string, refName: string) {
  const data = await api<RepoReadResult>(
    `/v2/repos/${encodeURIComponent(repoId)}/files?${new URLSearchParams({ path, at: refName })}`,
  );
  const mime = guessMime(path);
  let blob: Blob;
  if (data.binary && data.base64) {
    const binary = atob(data.base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    blob = new Blob([bytes], { type: mime });
  } else {
    blob = new Blob([data.content ?? ""], { type: mime });
  }
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = nameOf(path);
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function FilePreviewDialog({
  repoId,
  refName,
  entry,
  onClose,
  onError,
}: {
  repoId: string;
  refName: string;
  entry: RepoLsEntry;
  onClose: () => void;
  onError: (message: string) => void;
}) {
  const [content, setContent] = useState<RepoReadResult>();
  const [error, setError] = useState<string>();
  const [view, setView] = useState<"preview" | "source">("preview");
  const mime = guessMime(entry.path);
  const markdown = extOf(entry.path) === "md" || extOf(entry.path) === "markdown";
  const isImage = mime.startsWith("image/") && mime !== "image/svg+xml";
  const folder = folderOf(entry.path);

  useEffect(() => {
    let active = true;
    api<RepoReadResult>(
      `/v2/repos/${encodeURIComponent(repoId)}/files?${new URLSearchParams({ path: entry.path, at: refName, limit: String(PREVIEW_LIMIT) })}`,
    )
      .then(res => { if (active) setContent(res); })
      .catch(caught => { if (active) setError((caught as Error).message); });
    return () => { active = false; };
  }, [repoId, refName, entry.path]);

  const text = content && !content.binary ? content.content ?? "" : undefined;

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="flex max-h-[85dvh] flex-col gap-4 sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle className="truncate font-mono">{nameOf(entry.path)}</DialogTitle>
          <DialogDescription>{[folder ? `${folder}/` : undefined, formatBytes(entry.size)].filter(Boolean).join(" · ")}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          {markdown && text !== undefined ? (
            <ToggleGroup size="sm" value={[view]} onValueChange={value => setView(value[0] as typeof view)} aria-label="Show">
              <ToggleGroupItem value="preview">Preview</ToggleGroupItem>
              <ToggleGroupItem value="source">Source</ToggleGroupItem>
            </ToggleGroup>
          ) : <span />}
          <Button
            variant="outline"
            size="sm"
            onClick={() => void downloadFile(repoId, entry.path, refName).catch(caught => onError((caught as Error).message))}
          >
            <Download data-icon="inline-start" />Download
          </Button>
        </div>
        <ErrorAlert error={error} className="mb-0" />
        <div className="-mx-5 min-h-0 flex-1 overflow-y-auto px-5">
          {!content && !error ? (
            <div className="grid gap-2 py-2">
              <Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-4 w-1/2" />
              <Skeleton className="h-4 w-3/5" />
            </div>
          ) : content && isImage && content.base64 ? (
            <img
              src={`data:${mime};base64,${content.base64}`}
              alt={nameOf(entry.path)}
              className="bg-card mx-auto max-h-[60dvh] border object-contain"
            />
          ) : text !== undefined ? (
            text.length === 0 ? (
              <p className="text-muted-foreground border border-dashed px-4 py-8 text-center text-sm/5">This file is empty.</p>
            ) : markdown && view === "preview" ? (
              <div className="bg-card border px-5 py-4">
                <AgentMarkdown text={text} />
              </div>
            ) : (
              <CodeBlock code={text} language={markdown ? "markdown" : LANGUAGES[extOf(entry.path)] ?? "text"} maxHeight={480} />
            )
          ) : content ? (
            <p className="text-muted-foreground border border-dashed px-4 py-8 text-center text-sm/5">
              This file can't be shown here. Download it to open it.
            </p>
          ) : null}
          {text !== undefined && entry.size > PREVIEW_LIMIT && (
            <p className="text-muted-foreground mt-2 text-xs/4">Showing the first {formatBytes(PREVIEW_LIMIT)}. Download the file for all of it.</p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

interface BrowserProps {
  repoId: string;
  refName?: string;
  title?: ReactNode;
  /** The tab's one sentence, left of Upload files. */
  intro?: ReactNode;
  onChange?: () => void;
}

/**
 * A repository's files, as the first thing in a tab: a `TabIntro` (one sentence and "Upload files"), the folder path
 * once you're inside a folder, and a table of folders and files (drop files anywhere on it to upload them into the
 * folder shown). Each upload or delete is saved as a new version of the repository. Backed by
 * `/v2/repos/:repoId/ls`, `/files` and `/write`.
 *
 * `title` (optional) shows above it all, for pages that embed it without their own heading.
 */
export function RepoBrowser({ refName = "refs/heads/main", ...props }: BrowserProps) {
  return <BrowserAtRef key={JSON.stringify([props.repoId, refName])} {...props} refName={refName} />;
}

interface FolderListing {
  entries?: RepoLsEntry[];
  stale?: boolean;
  error?: string;
  count?: number | "loading";
}

function BrowserAtRef({
  repoId, refName, title, onChange,
  intro = "Files your agents read and write. Each upload or delete saves a new version.",
}: BrowserProps & { refName: string }) {
  const [dir, setDir] = useState("");
  const [folders, setFolders] = useState(() => new Map<string, FolderListing>());
  const pending = useRef(new Map<string, Promise<void>>());
  const [uploading, setUploading] = useState(0);
  const [preview, setPreview] = useState<RepoLsEntry>();
  const [deleting, setDeleting] = useState<RepoLsEntry>();
  const [dragging, setDragging] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const updateFolder = useCallback((path: string, patch: Partial<FolderListing>) => {
    setFolders(current => new Map(current).set(path, { ...current.get(path), ...patch }));
  }, []);

  const load = useCallback((path: string, countOnly = false) => {
    const params = new URLSearchParams({ at: refName, path, recursive: countOnly ? "1" : "0" });
    const key = (countOnly ? "count:" : "list:") + path;
    const existing = pending.current.get(key);
    if (existing) return existing;
    if (countOnly) updateFolder(path, { count: "loading" });
    const request = api<{ entries: RepoLsEntry[] }>(`/v2/repos/${encodeURIComponent(repoId)}/ls?${params}`)
      .catch(caught => {
        if (caught.status === 404) return { entries: [] };
        throw caught;
      })
      .then(({ entries = [] }) => {
        if (pending.current.get(key) !== request) return;
        // A shallow listing already gives the exact count for a folder without subfolders.
        const count = countOnly || !entries.some(entry => entry.type === "dir")
          ? { count: entries.filter(entry => entry.type === "file").length } : {};
        updateFolder(path, countOnly ? count : { entries, stale: false, error: undefined, ...count });
      })
      .catch(caught => {
        if (pending.current.get(key) !== request) return;
        if (countOnly) updateFolder(path, { count: undefined });
        updateFolder(countOnly ? folderOf(path) : path, { error: (caught as Error).message });
      })
      .finally(() => {
        if (pending.current.get(key) === request) pending.current.delete(key);
      });
    pending.current.set(key, request);
    return request;
  }, [repoId, refName, updateFolder]);

  const listing = folders.get(dir);
  const entries = listing?.entries;
  const error = listing?.error;
  const setError = (message?: string) => updateFolder(dir, { error: message });
  useEffect(() => {
    if ((!listing?.entries || listing.stale) && !listing?.error) void load(dir);
  }, [dir, listing, load]);

  function openFolder(path: string) {
    if (folders.get(path)?.error) updateFolder(path, { error: undefined });
    setDir(path);
  }

  function invalidateAfterWrite() {
    // A write can create or remove the last file under any ancestor. Sibling listings still apply.
    const ancestors = [""];
    for (let path = dir; path; path = folderOf(path)) ancestors.push(path);
    for (const path of ancestors) {
      pending.current.delete("list:" + path);
      pending.current.delete("count:" + path);
    }
    setFolders(current => {
      const next = new Map(current);
      for (const path of ancestors) next.set(path, { entries: current.get(path)?.entries, stale: true });
      return next;
    });
  }

  async function upload(list: FileList | null) {
    const chosen = [...(list ?? [])];
    if (!chosen.length) return;
    setUploading(chosen.length);
    setError(undefined);
    try {
      await uploadFiles(repoId, refName, dir, chosen);
      invalidateAfterWrite();
      onChange?.();
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setUploading(0);
    }
  }

  async function remove(path: string) {
    setError(undefined);
    try {
      await api(`/v2/repos/${encodeURIComponent(repoId)}/write`, {
        method: "POST",
        body: { ref: refName, message: `Delete ${path}`, deletes: [path] },
      });
      invalidateAfterWrite();
      onChange?.();
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  const sorted = (entries ?? []).map(entry => ({ ...entry, path: entry.path.replace(/^\/+/, "") }))
    .sort((a, b) => nameOf(a.path).localeCompare(nameOf(b.path)));
  const sortedFolders = sorted.filter(entry => entry.type === "dir");
  const here = sorted.filter(entry => entry.type === "file");
  const crumbs = dir ? dir.split("/").filter(Boolean) : [];
  const empty = !!entries && !sortedFolders.length && !here.length;
  const folderSize = (path: string) => {
    const count = folders.get(path)?.count;
    if (typeof count === "number") return count === 1 ? "1 file" : `${count} files`;
    return (
      <Button
        variant="ghost" size="icon-sm" aria-label={`Size · ${nameOf(path)}`} disabled={count === "loading"}
        onClick={event => {
          event.stopPropagation();
          updateFolder(dir, { error: undefined });
          void load(path, true);
        }}
      >
        {count === "loading" ? <Loader2 className="animate-spin" /> : <ListTree />}
      </Button>
    );
  };
  const pick = () => input.current?.click();
  const uploadButton = (
    <Button disabled={uploading > 0} onClick={pick}>
      {uploading ? <Loader2 className="animate-spin" data-icon="inline-start" /> : <Upload data-icon="inline-start" />}
      {uploadLabel(uploading)}
    </Button>
  );

  return (
    <div
      data-slot="repo-browser"
      className="flex min-w-0 flex-col gap-3"
      onDragEnter={(event: DragEvent) => { if (event.dataTransfer.types.includes("Files")) setDragging(true); }}
      onDragOver={(event: DragEvent) => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
      onDragLeave={(event: DragEvent) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(event: DragEvent) => {
        event.preventDefault();
        setDragging(false);
        void upload(event.dataTransfer.files);
      }}
    >
      {title && <div className="text-[15px]/[22px] font-semibold">{title}</div>}
      <input
        ref={input}
        type="file"
        multiple
        hidden
        onChange={event => { void upload(event.target.files); event.target.value = ""; }}
      />
      {/* The action waits for the list, and stays out of the way while the empty state carries it. */}
      <TabIntro className="pb-1" action={entries && !empty ? uploadButton : undefined}>{intro}</TabIntro>
      {crumbs.length > 0 && (
        <div className="flex min-h-8 min-w-0 items-center">
          <Breadcrumb className="min-w-0">
            <BreadcrumbList>
              <BreadcrumbItem>
                {crumbs.length ? (
                  <BreadcrumbLink render={<button type="button" className="cursor-pointer" />} onClick={() => openFolder("")}>All files</BreadcrumbLink>
                ) : (
                  <BreadcrumbPage>All files</BreadcrumbPage>
                )}
              </BreadcrumbItem>
              {crumbs.map((crumb, index) => (
                <Fragment key={index}>
                  <BreadcrumbSeparator />
                  <BreadcrumbItem>
                    {index === crumbs.length - 1 ? (
                      <BreadcrumbPage className="font-mono">{crumb}</BreadcrumbPage>
                    ) : (
                      <BreadcrumbLink
                        render={<button type="button" className="cursor-pointer font-mono" />}
                        onClick={() => openFolder(crumbs.slice(0, index + 1).join("/"))}
                      >
                        {crumb}
                      </BreadcrumbLink>
                    )}
                  </BreadcrumbItem>
                </Fragment>
              ))}
            </BreadcrumbList>
          </Breadcrumb>
        </div>
      )}
      <ErrorAlert error={error} className="mb-0" />
      {!entries ? (
        error ? null : (
          <TableFrame>
            {[0, 1, 2].map(row => (
              <div key={row} className="flex h-11 items-center gap-3 border-b px-3 last:border-b-0">
                <Skeleton className="size-4" />
                <Skeleton className="h-4 w-48" />
              </div>
            ))}
          </TableFrame>
        )
      ) : empty ? (
        <EmptyState
          icon={<FolderOpen />}
          title="No files yet"
          action={uploadButton}
          docs="files"
          docsLabel="Repositories docs"
          className={cn(dragging && "border-foreground bg-muted/50")}
        >
          {dragging ? "Drop the files to upload them." : "Upload files or drop them here. Agents read and write these same files."}
        </EmptyState>
      ) : (
        <TableFrame className={cn("transition-colors", dragging && "border-foreground")}>
          <Table>
            <TableHeader className="max-sm:hidden">
              <TableRow className="hover:bg-transparent">
                <TableHead>Name</TableHead>
                <TableHead numeric>Size</TableHead>
                <TableHead className="w-12"><span className="sr-only">Actions</span></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {sortedFolders.map(({ path }) => (
                <TableRow key={path} className="cursor-pointer" onClick={() => openFolder(path)}>
                  <TableCell className="max-sm:w-full max-sm:max-w-0">
                    <button
                      type="button"
                      className="group/name focus-visible:ring-ring focus-visible:ring-offset-background flex max-w-full min-w-0 cursor-pointer items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-offset-2"
                      onClick={event => {
                        event.stopPropagation();
                        openFolder(path);
                      }}
                    >
                      <Folder className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
                      <TableName className="underline-offset-4 group-hover/name:underline">{nameOf(path)}</TableName>
                    </button>
                    <TableMeta className="pl-6 sm:hidden">{folderSize(path)}</TableMeta>
                  </TableCell>
                  <TableCell numeric className="text-muted-foreground max-sm:hidden">{folderSize(path)}</TableCell>
                  {/* Same height as a file row's … button, so every row is 44px or more. */}
                  <TableCell><span aria-hidden="true" className="block size-7" /></TableCell>
                </TableRow>
              ))}
              {here.map(file => (
                <TableRow key={file.path} className="cursor-pointer" onClick={() => setPreview(file)}>
                  <TableCell className="max-sm:w-full max-sm:max-w-0">
                    <button
                      type="button"
                      className="group/name focus-visible:ring-ring focus-visible:ring-offset-background flex max-w-full min-w-0 cursor-pointer items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-offset-2"
                      onClick={event => {
                        event.stopPropagation();
                        setPreview(file);
                      }}
                    >
                      <FileIcon path={file.path} />
                      <TableName className="underline-offset-4 group-hover/name:underline">{nameOf(file.path)}</TableName>
                    </button>
                    <TableMeta className="pl-6 sm:hidden">{formatBytes(file.size)}</TableMeta>
                  </TableCell>
                  <TableCell numeric className="text-muted-foreground max-sm:hidden">{formatBytes(file.size)}</TableCell>
                  <TableCell className="text-right">
                    <RowMenu
                      label={`Actions for ${nameOf(file.path)}`}
                      items={[
                        { label: "Preview", icon: <Eye />, onSelect: () => setPreview(file) },
                        {
                          label: "Download",
                          icon: <Download />,
                          onSelect: () => void downloadFile(repoId, file.path, refName).catch(caught => setError((caught as Error).message)),
                        },
                        { label: "Delete file", icon: <Trash2 />, destructive: true, onSelect: () => setDeleting(file) },
                      ]}
                    />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {dragging && (
            <p className="text-foreground border-t px-3 py-2.5 text-[13px]/5 font-medium">
              Drop to upload into {dir ? <span className="font-mono">{dir}/</span> : "the top folder"}.
            </p>
          )}
        </TableFrame>
      )}
      {preview && (
        <FilePreviewDialog
          repoId={repoId}
          refName={refName}
          entry={preview}
          onClose={() => setPreview(undefined)}
          onError={setError}
        />
      )}
      <AlertDialog open={!!deleting} onOpenChange={open => { if (!open) setDeleting(undefined); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {deleting ? nameOf(deleting.path) : "this file"}?</AlertDialogTitle>
            <AlertDialogDescription>
              Agents won't see it any more. Earlier versions keep it, so you can bring it back from the repository's history.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => { if (deleting) void remove(deleting.path); }}>Delete file</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
