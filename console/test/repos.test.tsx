import "./use-old-console";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { RepoBrowser } from "../web/components/repo-browser";
import type { AgentDetail } from "../web/lib/api";
import { AgentFiles } from "../web/pages/agent/files";
import { RepoPage, ReposPage } from "../web/pages/repos";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const repo = {
  repoId: "repo_support", name: "Support files", lineage: "lin_1",
  defaultRef: "refs/heads/main", commit: "abc1234567", createdAt: 1,
};
const repoPath = "/console/v2/repos/" + repo.repoId;
const previousUrl = window.location.href;
const previousState = window.history.state;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(previousState, "", previousUrl);
});

function stubReads(responses: Record<string, unknown>) {
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    if (init.method === "GET" && Object.hasOwn(responses, path)) return json(responses[path]);
    throw new Error(`Unexpected ${init.method} ${path}`);
  }));
}

it("shows the key of the agent using each repository", async () => {
  const other = { ...repo, repoId: "repo_billing", name: "Billing files" };
  stubReads({
    "/console/v2/repos": { repos: [repo, other] },
    "/console/v2/agents": { agents: [
      { id: "agt_1", key: "support-agent", repoId: repo.repoId },
      { id: "agt_2", key: "billing-agent", repoId: other.repoId },
    ] },
  });
  render(<ReposPage />);

  const support = await screen.findByRole("row", { name: /Support files/ });
  const billing = screen.getByRole("row", { name: /Billing files/ });
  expect(await within(support).findByRole("cell", { name: "support-agent" })).toBeTruthy();
  expect(within(billing).getByRole("cell", { name: "billing-agent" })).toBeTruthy();
});

it("opens the repository history route and displays its commit messages", async () => {
  window.history.pushState(null, "", `/console/repos/${repo.repoId}/history`);
  stubReads({
    [repoPath]: repo,
    "/console/v2/agents": { agents: [] },
    [repoPath + "/history?limit=50"]: { commits: [
      { commit: repo.commit, parents: ["def7654321"], tree: "tree_2", message: "Update the support guide", author: "tenant:1", createdAt: 2 },
      { commit: "def7654321", parents: [], tree: "tree_1", message: "Add the support guide", author: "tenant:1", createdAt: 1 },
    ] },
  });
  render(<RepoPage id={repo.repoId} />);

  expect(await screen.findByText("Update the support guide")).toBeTruthy();
  expect(screen.getByText("Add the support guide")).toBeTruthy();
  expect(screen.getByRole("link", { name: "History", current: "page" })).toBeTruthy();
});

it("previews a Markdown file with a rendered heading in its dialog", async () => {
  const refName = "refs/heads/docs";
  const file = { path: "guide.md", type: "file", size: 7, mode: 33188, hash: "abc123" };
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    const url = new URL(path, location.origin);
    if (init.method === "GET" && url.searchParams.get("at") === refName) {
      if (url.pathname === repoPath + "/ls") return json({ commit: repo.commit, entries: [file] });
      if (url.pathname === repoPath + "/files" && url.searchParams.get("path") === file.path) {
        return json({ ...file, commit: repo.commit, binary: false, content: "# Title", base64: null });
      }
    }
    throw new Error(`Unexpected ${init.method} ${path}`);
  }));
  render(<RepoBrowser repoId={repo.repoId} refName={refName} />);

  fireEvent.click(await screen.findByRole("button", { name: file.path }));
  const preview = within(await screen.findByRole("dialog", { name: file.path }));
  expect(await preview.findByRole("heading", { level: 1, name: "Title" })).toBeTruthy();
});

it("renders the supplied title when embedded with a ref and change callback", async () => {
  const params = new URLSearchParams({ at: repo.defaultRef, path: "", recursive: "0" });
  stubReads({ [repoPath + "/ls?" + params]: { commit: repo.commit, entries: [] } });
  render(<RepoBrowser repoId={repo.repoId} refName={repo.defaultRef} title="Workspace files" onChange={vi.fn()} />);

  await screen.findByText("No files yet");
  expect(screen.getByText("Workspace files")).toBeTruthy();
});

it("loads only opened folders, reuses them via breadcrumbs, and counts files it has already read", async () => {
  const requests: [string, string][] = [];
  const contents: Record<string, { path: string; type: string; size?: number }[]> = {
    "": [{ path: "docs", type: "dir" }, { path: "README.md", type: "file", size: 42 }],
    docs: [{ path: "docs/api", type: "dir" }],
    "docs/api": [{ path: "docs/api/guide.md", type: "file", size: 80 }],
  };
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    const url = new URL(path, location.origin);
    const dir = url.searchParams.get("path")!, recursive = url.searchParams.get("recursive")!;
    if (url.pathname !== repoPath + "/ls" || url.searchParams.get("at") !== repo.defaultRef) throw new Error(path);
    requests.push([dir, recursive]);
    return json({ entries: contents[dir] });
  }));
  render(<RepoBrowser repoId={repo.repoId} />);
  const open = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));
  await screen.findByRole("button", { name: "README.md" });
  expect(screen.getByRole("cell", { name: "42 B" })).toBeTruthy();
  expect(requests).toEqual([["", "0"]]);

  await open("docs");
  expect(screen.queryByRole("button", { name: "README.md" })).toBeNull();
  await open("api");
  await screen.findByRole("button", { name: "guide.md" });
  await open("docs");
  await open("api");
  await open("All files");
  await open("docs");
  await open("All files");
  expect(requests).toEqual([["", "0"], ["docs", "0"], ["docs/api", "0"]]);

  // A folder shows its file count once it has been opened and holds no folders of its own; otherwise the empty dash.
  // Neither reads anything more.
  expect(screen.getByRole("cell", { name: "Not counted yet" })).toBeTruthy();
  await open("docs");
  expect(screen.getByRole("cell", { name: "1 file" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Size/ })).toBeNull();
  expect(requests).toEqual([["", "0"], ["docs", "0"], ["docs/api", "0"]]);
});

it("keeps late folder failures off other folders and retries when the folder is reopened", async () => {
  const pending = Promise.withResolvers<Response>();
  let reads = 0;
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    const url = new URL(path, location.origin);
    if (!url.searchParams.get("path")) return json({ entries: [{ path: "docs", type: "dir" }] });
    if (++reads === 1) return pending.promise;
    if (reads === 2) return json({ error: "Failed to read docs" }, 503);
    return json({}, 404);
  }));
  render(<RepoBrowser repoId={repo.repoId} />);
  fireEvent.click(await screen.findByRole("button", { name: "docs" }));
  expect(document.querySelector('[data-slot="skeleton"]')).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "All files" }));
  await act(async () => pending.resolve(json({ error: "Late failure" }, 503)));
  expect(screen.queryByRole("alert")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "docs" }));
  expect(await screen.findByText("Failed to read docs")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "All files" }));
  fireEvent.click(screen.getByRole("button", { name: "docs" }));
  expect(await screen.findByText("No files yet")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("refreshes a written folder and its ancestors while retaining cached siblings", async () => {
  const reads: string[] = [];
  let uploaded = false;
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    const url = new URL(path, location.origin);
    if (url.pathname === repoPath + "/write") {
      expect(JSON.parse(String(init.body)).puts[0].path).toBe("docs/notes.txt");
      uploaded = true;
      return json({ commit: "updated" });
    }
    const dir = url.searchParams.get("path")!;
    reads.push(dir);
    if (!dir) return json({ entries: ["docs", "other"].map(path => ({ path, type: "dir" })) });
    return json({ entries: dir === "docs" && uploaded ? [{ path: "docs/notes.txt", type: "file", size: 5 }] : [] });
  }));
  const { container, rerender } = render(<RepoBrowser repoId={repo.repoId} />);
  const open = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));
  await open("other");
  await screen.findByText("No files yet");
  await open("All files");
  await open("docs");
  await screen.findByText("No files yet");
  const input = container.querySelector<HTMLInputElement>("input[type=file]")!;
  fireEvent.change(input, { target: { files: [new File(["hello"], "notes.txt")] } });
  await screen.findByRole("button", { name: "notes.txt" });
  await open("All files");
  await waitFor(() => expect(reads).toEqual(["", "other", "docs", "docs", ""]));
  await open("other");
  await screen.findByText("No files yet");
  expect(reads).toEqual(["", "other", "docs", "docs", ""]);

  rerender(<RepoBrowser repoId={repo.repoId} refName="refs/heads/release" />);
  await screen.findByRole("button", { name: "docs" });
  expect(screen.queryByRole("button", { name: "All files" })).toBeNull();
  expect(reads.at(-1)).toBe("");
});

it("heads a repository with its ID and links the agents that use it", async () => {
  window.history.pushState(null, "", `/console/repos/${repo.repoId}/history`);
  stubReads({
    [repoPath]: repo,
    "/console/v2/agents": { agents: [{ id: "agt_1", key: "support-agent", repoId: repo.repoId }] },
    [repoPath + "/history?limit=50"]: { commits: [] },
  });
  render(<RepoPage id={repo.repoId} />);

  expect(await screen.findByRole("heading", { level: 1, name: repo.name })).toBeTruthy();
  expect(screen.getByText(repo.repoId)).toBeTruthy();
  expect(screen.getByRole("button", { name: "About repositories" })).toBeTruthy();
  const used = await screen.findByRole("link", { name: "support-agent" });
  expect(used.getAttribute("href")).toMatch(/agents\/agt_1$/);
});

it("uploads an agent's first files into the repository it makes for them", async () => {
  const agent = { id: "agt_1", key: "support-agent", repoId: null, branch: "" } as unknown as AgentDetail;
  const writes: { method: string; path: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    writes.push({ method: init.method ?? "GET", path, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (init.method === "PUT" && path === "/console/v2/agents/agt_1/repo") return json({ repoId: "repo_new", branch: "refs/heads/main" });
    if (init.method === "POST" && path === "/console/v2/repos/repo_new/write") return json({ commit: "abc" });
    throw new Error(`Unexpected ${init.method} ${path}`);
  }));
  const onRepoReady = vi.fn();
  const { container } = render(<AgentFiles agent={agent} onRepoReady={onRepoReady} />);

  expect(screen.getByRole("button", { name: "Upload files" })).toBeTruthy();
  const input = container.querySelector<HTMLInputElement>("input[type=file]")!;
  fireEvent.change(input, { target: { files: [new File(["hello"], "notes.txt", { type: "text/plain" })] } });

  await waitFor(() => expect(onRepoReady).toHaveBeenCalled());
  expect(writes).toEqual([
    { method: "PUT", path: "/console/v2/agents/agt_1/repo", body: {} },
    {
      method: "POST",
      path: "/console/v2/repos/repo_new/write",
      body: { ref: "refs/heads/main", message: "Upload notes.txt", puts: [{ path: "notes.txt", base64: btoa("hello") }] },
    },
  ]);
});
