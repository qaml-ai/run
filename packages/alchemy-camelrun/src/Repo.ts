import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { call } from "./Client.ts";
import * as core from "./core/repo.ts";
import type { Providers } from "./Providers.ts";

export type RepoProps = core.RepoInput;
export type RepoAttributes = core.RepoState;

export type Repo = Resource<"CamelRun.Repo", RepoProps, RepoAttributes, never, Providers>;

/** A repo (`POST /v2/repos`). The API can't rename one, so a new `name` replaces it. */
export const Repo = Resource<Repo>("CamelRun.Repo");

export const RepoProvider = () =>
  Provider.succeed(Repo, {
    stables: ["repoId", "createdAt"],
    diff: Effect.fn(function* ({ olds, news }) {
      if (!isResolved(news)) return undefined;
      return core.repoChange(olds, news) === "replace" ? ({ action: "replace" } as const) : undefined;
    }),
    read: Effect.fn(function* ({ output }) {
      if (!output) return undefined;
      return yield* call(`Reading repo ${output.name}`, (c) => core.readRepo(c, output));
    }),
    reconcile: Effect.fn(function* ({ news, output }) {
      return yield* call(`Creating repo ${news.name}`, (c) => core.reconcileRepo(c, news, output));
    }),
    delete: Effect.fn(function* ({ output }) {
      yield* call(`Deleting repo ${output.name}`, (c) => core.deleteRepo(c, output));
    }),
  });
