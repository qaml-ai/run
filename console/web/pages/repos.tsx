import { useMemo, useState, type FormEvent } from "react";
import { ArrowLeft, Copy, FolderGit2, GitFork, Loader2, Plus, RotateCcw, Trash2 } from "lucide-react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from "@/components/ui/breadcrumb";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyCell, RefLink, Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableMeta, TableName, TableRow } from "@/components/ui/table";
import { StatusPanel } from "@/components/brand";
import { CopyButton, DetailHeader, EmptyState, ErrorAlert, LinkTabs, PageHeader } from "@/components/common";
import { RelativeTime } from "@/components/relative-time";
import { RepoBrowser } from "@/components/repo-browser";
import { RowMenu } from "@/components/row-menu";
import { UsedByCell, type UsedByAgent } from "@/components/used-by";
import { useAgentIndex } from "@/lib/agent-index";
import { listedAgents } from "@/lib/agents";
import { api, useApi, type RepoCommit, type RepoRecord } from "@/lib/api";
import { routeFor, usePageName } from "@/lib/nav";
import { usePreview } from "@/lib/preview";
import { Link, navigate, usePath } from "@/lib/router";
import { branchName } from "@/lib/utils";

const ABOUT = "A repository is a folder of files that keeps every version. Agents read and write it as their workspace, and you can bring back any earlier version.";
const PREVIEW_ABOUT = "A repository is a folder of files that keeps every version. Sessions read and write it as their workspace, and you can bring back any earlier version.";

const shortCommit = (commit: string) => commit.slice(0, 7);
const copy = (value: string) => void navigator.clipboard?.writeText(value);

function NameDialog({
  title,
  description,
  action,
  onClose,
  onSubmit,
}: {
  title: string;
  description: string;
  action: string;
  onClose: () => void;
  onSubmit: (name: string) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await onSubmit(name.trim());
      onClose();
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent mobile="sheet">
        <form onSubmit={submit} className="grid gap-5">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <ErrorAlert error={error} className="mb-0" />
          <div className="grid gap-2">
            <Label htmlFor="repo-name" optional>Name</Label>
            <Input id="repo-name" autoComplete="off" spellCheck={false} value={name} onChange={event => setName(event.target.value)} autoFocus />
            <p className="text-muted-foreground text-xs/4">We'll pick one if you leave it empty.</p>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={busy}>{busy && <Loader2 className="animate-spin" data-icon="inline-start" />}{action}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Which agents use each repository, from the console's one agent list (no request per repository). A large account's
 * agents load in pages: nothing shows until the last one, and `partial` says when the list holds only the most recent.
 */
function useRepoUsers() {
  const index = useAgentIndex();
  return useMemo(() => {
    if (!index.agents || index.walking) return undefined;
    const agents = listedAgents(index.agents);
    const byRepo = new Map<string, UsedByAgent[]>();
    for (const agent of agents) {
      if (agent.repoId) byRepo.set(agent.repoId, [...(byRepo.get(agent.repoId) ?? []), agent]);
    }
    return {
      byRepo,
      keyById: new Map(agents.map(agent => [agent.id, agent.key])),
      partial: !index.complete ? { loaded: agents.length, total: index.total ?? agents.length } : undefined,
    };
  }, [index.agents, index.walking, index.complete, index.total]);
}

const repoUsersLabel = (users: UsedByAgent[], preview = false) =>
  users.length === 1 ? users[0].key : `${users.length} ${preview ? "sessions" : "agents"}`;

function repoAgentSlugs(users: UsedByAgent[]) {
  const slugs = users.map(user => user.definition).filter(slug => slug != null);
  return [...new Set(slugs)].sort((a, b) => a.localeCompare(b));
}

function DeleteRepoDialog({ repo, users, onClose, onConfirm }: {
  repo?: RepoRecord;
  users?: UsedByAgent[];
  onClose: () => void;
  onConfirm: (repo: RepoRecord) => void;
}) {
  const preview = usePreview();
  return (
    <AlertDialog open={!!repo} onOpenChange={open => { if (!open) onClose(); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {repo?.name || repo?.repoId}?</AlertDialogTitle>
          <AlertDialogDescription>
            Its files and history are deleted for good.
            {users?.length
              ? ` ${repoUsersLabel(users, preview)} use${users.length === 1 ? "s" : ""} it and won't be able to read or write files.`
              : ""}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => { if (repo) onConfirm(repo); }}>Delete repository</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

const forkDescription = "Makes a copy with the same files and history. Changes to one don't touch the other.";

export function ReposPage() {
  const preview = usePreview();
  const reposRes = useApi<{ repos: RepoRecord[] }>("/v2/repos");
  const users = useRepoUsers();
  const [creating, setCreating] = useState(false);
  const [forking, setForking] = useState<RepoRecord>();
  const [deleting, setDeleting] = useState<RepoRecord>();
  const [error, setError] = useState<string>();
  const repos = reposRes.data?.repos;

  async function remove(repo: RepoRecord) {
    setError(undefined);
    try {
      await api(`/v2/repos/${encodeURIComponent(repo.repoId)}`, { method: "DELETE" });
      await reposRes.reload();
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  const newButton = <Button onClick={() => setCreating(true)}><Plus data-icon="inline-start" />New repository</Button>;

  return (
    <>
      <PageHeader
        title="Repositories"
        info={preview ? PREVIEW_ABOUT : ABOUT}
        docs="files"
        docsLabel="Repositories docs"
        description={preview
          ? "File storage for your sessions, with version history. Several sessions can share one."
          : "File storage for your agents, with version history. Several agents can share one."}
        actions={repos?.length ? newButton : undefined}
      />
      <ErrorAlert error={reposRes.error ?? error} />
      {!repos ? (
        reposRes.error ? null : <Skeleton className="h-48 w-full" />
      ) : repos.length === 0 ? (
        <EmptyState icon={<FolderGit2 />} title="No repositories yet" action={newButton} docs="files" docsLabel="Repositories docs">
          {preview
            ? "Sessions get one automatically the first time they save a file. Create one here to share files across sessions."
            : "Agents get one automatically the first time they save a file. Create one here to share files across agents."}
        </EmptyState>
      ) : (
        <TableFrame>
          <Table>
            <TableHeader className="max-sm:hidden">
              <TableRow className="hover:bg-transparent">
                <TableHead>Name</TableHead>
                <TableHead>Used by</TableHead>
                {/* Last change (latest commit message and time) goes here once GET /v2/repos returns it; today it would
                    take one history request per repository. */}
                <TableHead numeric>Created</TableHead>
                <TableHead className="w-12"><span className="sr-only">Actions</span></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {repos.map(repo => {
                const to = `repos/${repo.repoId}`;
                const agents = users?.byRepo.get(repo.repoId) ?? (users ? [] : undefined);
                return (
                  <TableRow key={repo.repoId} className="cursor-pointer" onClick={() => navigate(to)}>
                    <TableCell className="max-sm:w-full max-sm:max-w-0 sm:max-w-96">
                      <span onClick={event => event.stopPropagation()} className="block min-w-0">
                        <TableName to={to}>{repo.name || repo.repoId}</TableName>
                      </span>
                      <TableMeta className="sm:hidden">
                        {agents?.length
                          ? `Used by ${repoUsersLabel(agents, preview)}`
                          : preview ? "Not used by a session" : "Not used by an agent"}
                      </TableMeta>
                    </TableCell>
                    <TableCell className="max-sm:hidden">
                      {agents
                        ? <UsedByCell agents={agents} agentSlugs={preview ? repoAgentSlugs(agents) : undefined} />
                        : <Skeleton className="h-4 w-16" />}
                    </TableCell>
                    <TableCell numeric className="text-muted-foreground max-sm:hidden"><RelativeTime value={repo.createdAt} /></TableCell>
                    <TableCell className="text-right">
                      <RowMenu
                        label={`Actions for ${repo.name || repo.repoId}`}
                        items={[
                          { label: "Copy ID", icon: <Copy />, onSelect: () => copy(repo.repoId) },
                          { label: "Fork", icon: <GitFork />, onSelect: () => setForking(repo) },
                          { label: "Delete repository", icon: <Trash2 />, destructive: true, onSelect: () => setDeleting(repo) },
                        ]}
                      />
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </TableFrame>
      )}
      {users?.partial && !!repos?.length && (
        <p className="text-muted-foreground mt-3 text-[13px]/5">
          Used by counts your {users.partial.loaded.toLocaleString("en-US")} most recently active {preview ? "sessions" : "agents"}, of{" "}
          {users.partial.total.toLocaleString("en-US")}.
        </p>
      )}
      {creating && (
        <NameDialog
          title="New repository"
          description={preview
            ? "Sessions can read and write files here. Attach it when you create a session."
            : "Agents can read and write files here. Attach it when you create an agent."}
          action="Create repository"
          onClose={() => setCreating(false)}
          onSubmit={async name => {
            const created = await api<RepoRecord>("/v2/repos", { method: "POST", body: name ? { name } : {} });
            navigate(`repos/${created.repoId}`);
          }}
        />
      )}
      {forking && (
        <NameDialog
          title={`Fork ${forking.name || forking.repoId}`}
          description={forkDescription}
          action="Fork repository"
          onClose={() => setForking(undefined)}
          onSubmit={async name => {
            const forked = await api<RepoRecord>(`/v2/repos/${encodeURIComponent(forking.repoId)}/fork`, { method: "POST", body: name ? { name } : {} });
            navigate(`repos/${forked.repoId}`);
          }}
        />
      )}
      <DeleteRepoDialog repo={deleting} users={deleting ? users?.byRepo.get(deleting.repoId) : undefined} onClose={() => setDeleting(undefined)} onConfirm={repo => void remove(repo)} />
    </>
  );
}


// ---- one repository

const TABS = [
  { tab: "files", label: "Files" },
  { tab: "history", label: "History" },
] as const;

/** Who made a commit: you (the console or an API key) in words, an agent as a link to it. */
function Author({ author, keyById }: { author: string; keyById?: Map<string, string> }) {
  const preview = usePreview();
  if (!author) return <EmptyCell label="Unknown" />;
  if (author.startsWith("tenant:")) return <span>You</span>;
  if (author.startsWith("agent:")) {
    const id = author.slice("agent:".length);
    return (
      <>
        {preview && <span className="text-muted-foreground">Session </span>}
        <RefLink to={`${preview ? "sessions" : "agents"}/${encodeURIComponent(id)}`}>{keyById?.get(id) ?? id}</RefLink>
      </>
    );
  }
  return <span className="font-mono text-xs">{author}</span>;
}

/** The same, as plain words, for a phone's second line. */
function authorText(author: string, keyById?: Map<string, string>, preview = false) {
  if (!author) return "–";
  if (author.startsWith("tenant:")) return "You";
  if (author.startsWith("agent:")) {
    const id = author.slice("agent:".length);
    const key = keyById?.get(id) ?? id;
    return preview ? `session ${key}` : key;
  }
  return author;
}

function HistoryTab({ id, onRestored, keyById }: { id: string; onRestored: () => void; keyById?: Map<string, string> }) {
  const preview = usePreview();
  const history = useApi<{ commits: RepoCommit[] }>(`/v2/repos/${encodeURIComponent(id)}/history?limit=50`);
  const [restoring, setRestoring] = useState<RepoCommit>();
  const [error, setError] = useState<string>();
  const commits = history.data?.commits;

  async function restore(commit: RepoCommit) {
    setError(undefined);
    try {
      await api(`/v2/repos/${encodeURIComponent(id)}/restore`, {
        method: "POST",
        body: { targetCommit: commit.commit, message: `Restore ${shortCommit(commit.commit)}` },
      });
      await history.reload();
      onRestored();
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  return (
    <>
      <ErrorAlert error={history.error ?? error} />
      {!commits ? (
        history.error ? null : <Skeleton className="h-48 w-full" />
      ) : commits.length === 0 ? (
        <EmptyState icon={<RotateCcw />} title="No history yet" docs="files" docsLabel="Repositories docs">
          {preview ? "Each upload, delete or save from a session adds a version here." : "Each upload, delete or agent save adds a version here."}
        </EmptyState>
      ) : (
        <TableFrame>
          <Table>
            <TableHeader className="max-sm:hidden">
              <TableRow className="hover:bg-transparent">
                <TableHead>Message</TableHead>
                <TableHead>Version</TableHead>
                <TableHead>By</TableHead>
                <TableHead numeric>When</TableHead>
                <TableHead className="w-12"><span className="sr-only">Actions</span></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {commits.map((commit, index) => (
                <TableRow key={commit.commit}>
                  <TableCell className="w-full max-w-0">
                    {commit.message
                      ? <TableName>{commit.message}</TableName>
                      : <span className="text-muted-foreground block text-sm/5">No message</span>}
                    <TableMeta className="sm:hidden">
                      <span className="font-mono text-xs">{shortCommit(commit.commit)}</span>{index === 0 && " (current)"} · {authorText(commit.author, keyById, preview)} · <RelativeTime value={commit.createdAt} />
                    </TableMeta>
                  </TableCell>
                  <TableCell className="max-sm:hidden">
                    <span className="font-mono text-xs">{shortCommit(commit.commit)}</span>
                    {index === 0 && <span className="text-muted-foreground ml-2">current</span>}
                  </TableCell>
                  <TableCell className="max-w-48 truncate max-sm:hidden">
                    <Author author={commit.author} keyById={keyById} />
                  </TableCell>
                  <TableCell numeric className="text-muted-foreground max-sm:hidden"><RelativeTime value={commit.createdAt} /></TableCell>
                  <TableCell className="text-right">
                    <RowMenu
                      label={`Actions for version ${shortCommit(commit.commit)}`}
                      items={[
                        { label: "Copy version ID", icon: <Copy />, onSelect: () => copy(commit.commit) },
                        ...(index > 0
                          ? [{
                            label: "Restore",
                            description: "Bring the files back to how they were here, as a new version.",
                            icon: <RotateCcw />,
                            onSelect: () => setRestoring(commit),
                          }]
                          : []),
                      ]}
                    />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableFrame>
      )}
      <AlertDialog open={!!restoring} onOpenChange={open => { if (!open) setRestoring(undefined); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Restore version {restoring ? shortCommit(restoring.commit) : ""}?</AlertDialogTitle>
            <AlertDialogDescription>
              The files go back to how they were at this version. It's saved as a new version, so nothing in the history is lost.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => { if (restoring) void restore(restoring); }}>Restore</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** "Used by support-triage, billing-agent and 2 more": the first few as links to the agents. */
function UsedByLine({ agents }: { agents: UsedByAgent[] }) {
  const preview = usePreview();
  const shown = agents.slice(0, 3);
  const more = agents.length - shown.length;
  const slug = preview && agents.length >= 2 ? agents[0].definition : null;
  return (
    <span className="min-w-0 truncate">
      Used by{" "}
      {preview && (agents.length === 1 ? "the session "
        : slug != null && agents.every(agent => agent.definition === slug)
          ? <>{agents.length} sessions of <RefLink to={`agents/${encodeURIComponent(slug)}`}>{slug}</RefLink>:{" "}</>
          : `${agents.length} sessions: `)}
      {shown.map((agent, at) => (
        <span key={agent.id}>
          {at > 0 && (at === shown.length - 1 && !more ? " and " : ", ")}
          <RefLink to={`${preview ? "sessions" : "agents"}/${encodeURIComponent(agent.id)}`}>{agent.key}</RefLink>
        </span>
      ))}
      {more > 0 && ` and ${more} more`}
    </span>
  );
}

export function RepoPage({ id }: { id: string }) {
  const preview = usePreview();
  const path = usePath();
  const tab = routeFor(path).tab === "history" ? "history" : "files";
  const repo = useApi<RepoRecord>(`/v2/repos/${encodeURIComponent(id)}`);
  usePageName(repo.data?.name);
  const users = useRepoUsers();
  const [forking, setForking] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string>();
  // Restoring a version changes the files: a new key reloads the browser.
  const [epoch, setEpoch] = useState(0);

  const breadcrumb = (current: string) => (
    <Breadcrumb>
      <BreadcrumbList>
        <BreadcrumbItem><BreadcrumbLink render={<Link to="repos" />}>Repositories</BreadcrumbLink></BreadcrumbItem>
        <BreadcrumbSeparator />
        <BreadcrumbItem><BreadcrumbPage>{current}</BreadcrumbPage></BreadcrumbItem>
      </BreadcrumbList>
    </Breadcrumb>
  );
  const tabs = (
    <LinkTabs
      label="Repository"
      items={TABS.map(item => ({ to: `repos/${id}/${item.tab}`, label: item.label, active: item.tab === tab }))}
    />
  );

  if (repo.error?.status === 404) {
    return (
      <StatusPanel
        code="404"
        label="Not found"
        detail="There's no repository with this ID in your account."
        action={<Button variant="outline" render={<Link to="repos" />}><ArrowLeft data-icon="inline-start" />Repositories</Button>}
      />
    );
  }
  if (!repo.data) {
    return (
      <>
        <DetailHeader breadcrumb={breadcrumb(id)} title={<Skeleton className="h-8 w-64" />} meta={[<Skeleton key="id" className="h-4 w-48" />]} tabs={tabs} />
        <ErrorAlert error={repo.error} />
        {!repo.error && <Skeleton className="h-64 w-full" />}
      </>
    );
  }

  const data = repo.data;
  const name = data.name || id;
  const agents = users?.byRepo.get(id);
  const branch = branchName(data.defaultRef);

  async function remove() {
    setError(undefined);
    try {
      await api(`/v2/repos/${encodeURIComponent(id)}`, { method: "DELETE" });
      navigate("repos");
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  return (
    <>
      <DetailHeader
        breadcrumb={breadcrumb(name)}
        title={name}
        info={preview ? PREVIEW_ABOUT : ABOUT}
        infoLabel="About repositories"
        docs="files"
        docsLabel="Repositories docs"
        actions={
          <>
            <Button variant="outline" onClick={() => setForking(true)}><GitFork data-icon="inline-start" />Fork</Button>
            <RowMenu
              label={`More actions for ${name}`}
              size="icon"
              items={[
                { label: "Copy ID", icon: <Copy />, onSelect: () => copy(id) },
                { label: "Delete repository", icon: <Trash2 />, destructive: true, onSelect: () => setDeleting(true) },
              ]}
            />
          </>
        }
        meta={[
          <span key="id" className="inline-flex min-w-0 items-center gap-0.5">
            <span className="truncate font-mono text-xs/5">{id}</span>
            {/* Pulled into the 20px line, so the meta line is as tall here as on an agent's page. */}
            <CopyButton value={id} label="Copy repository ID" className="-my-1" />
          </span>,
          branch !== "main" && <span key="branch"><span className="font-mono text-xs/5">{branch}</span> branch</span>,
          agents?.length ? <UsedByLine key="used" agents={agents} /> : null,
        ]}
        tabs={tabs}
      />
      <ErrorAlert error={error} />
      {tab === "history" ? (
        <HistoryTab id={id} keyById={users?.keyById} onRestored={() => { void repo.reload(); setEpoch(n => n + 1); }} />
      ) : (
        <RepoBrowser
          key={`${id}:${epoch}`}
          repoId={id}
          refName={data.defaultRef}
          intro={`Files your ${preview ? "sessions" : "agents"} read and write. Each upload or delete saves a new version.`}
          onChange={() => void repo.reload()}
        />
      )}
      {forking && (
        <NameDialog
          title={`Fork ${name}`}
          description={forkDescription}
          action="Fork repository"
          onClose={() => setForking(false)}
          onSubmit={async forkName => {
            const forked = await api<RepoRecord>(`/v2/repos/${encodeURIComponent(id)}/fork`, { method: "POST", body: forkName ? { name: forkName } : {} });
            navigate(`repos/${forked.repoId}`);
          }}
        />
      )}
      <DeleteRepoDialog repo={deleting ? data : undefined} users={agents} onClose={() => setDeleting(false)} onConfirm={() => void remove()} />
    </>
  );
}
