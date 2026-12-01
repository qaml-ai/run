import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
  const params = new URLSearchParams({ at: repo.defaultRef, recursive: "1" });
  stubReads({ [repoPath + "/ls?" + params]: { commit: repo.commit, entries: [] } });
  render(<RepoBrowser repoId={repo.repoId} refName={repo.defaultRef} title="Workspace files" onChange={vi.fn()} />);

  await screen.findByText("No files yet");
  expect(screen.getByText("Workspace files")).toBeTruthy();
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
