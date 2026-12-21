// A repo (`POST /v2/repos`). Like `camelrun_repo`: the API can't rename a repo, so a new name replaces it.

import type { RepoInfo } from "@camelai/run";
import { type Change, type Client, deleteIgnoringNotFound, orNotFound } from "./api.ts";

export interface RepoInput {
  name: string;
}

export interface RepoState {
  repoId: string;
  name: string;
  defaultRef: string;
  createdAt: number | undefined;
}

export function repoChange(olds: RepoInput | undefined, news: RepoInput): Change {
  return olds !== undefined && olds.name !== news.name ? "replace" : "update";
}

function toState(r: RepoInfo, name: string): RepoState {
  return { repoId: r.repoId, name: r.name ?? name, defaultRef: r.defaultRef, createdAt: r.createdAt };
}

export async function reconcileRepo(client: Client, input: RepoInput, output: RepoState | undefined): Promise<RepoState> {
  const live = output ? await orNotFound(client.repos.get(output.repoId)) : undefined;
  return toState(live ?? (await client.repos.create({ name: input.name })), input.name);
}

export async function readRepo(client: Client, output: RepoState | undefined): Promise<RepoState | undefined> {
  if (!output) return undefined;
  const live = await orNotFound(client.repos.get(output.repoId));
  return live ? toState(live, output.name) : undefined;
}

export async function deleteRepo(client: Client, state: RepoState): Promise<void> {
  await deleteIgnoringNotFound(() => client.repos.delete(state.repoId));
}
