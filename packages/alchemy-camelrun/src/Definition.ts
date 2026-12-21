import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { call } from "./Client.ts";
import * as core from "./core/definition.ts";
import type { Providers } from "./Providers.ts";

export type DefinitionProps = core.DefinitionInput;
export type DefinitionAttributes = core.DefinitionState;

export type Definition = Resource<"CamelRun.Definition", DefinitionProps, DefinitionAttributes, never, Providers>;

/**
 * A definition (`PUT /v2/definitions/:slug`): an agent configuration sessions, channels and delegated children are
 * made from. It is exactly the fields set here. A new `slug` replaces it; create never adopts an existing slug.
 *
 * ```typescript
 * const triage = yield* CamelRun.Definition("triage", { slug: "triage", instructions: "Sort incoming tickets." });
 * yield* CamelRun.Session("triage-eu", { key: "triage-eu", definition: triage.slug, language: "de" });
 * ```
 */
export const Definition = Resource<Definition>("CamelRun.Definition");

export const DefinitionProvider = () =>
  Provider.succeed(Definition, {
    stables: ["slug", "createdAt"],
    diff: Effect.fn(function* ({ olds, news }) {
      if (!isResolved(news)) return undefined;
      return core.definitionChange(olds, news) === "replace" ? ({ action: "replace" } as const) : undefined;
    }),
    read: Effect.fn(function* ({ olds, output }) {
      const slug = output?.slug ?? olds?.slug;
      if (slug === undefined) return undefined;
      const found = yield* call(`Reading definition ${slug}`, (c) => core.readDefinition(c, slug, output));
      if (!found) return undefined;
      return found.owned ? found.state : Unowned(found.state);
    }),
    reconcile: Effect.fn(function* ({ news, output }) {
      return yield* call(`${output ? "Updating" : "Creating"} definition ${news.slug}`, (c) =>
        core.reconcileDefinition(c, news, output),
      );
    }),
    delete: Effect.fn(function* ({ output }) {
      yield* call(`Deleting definition ${output.slug}`, (c) => core.deleteDefinition(c, output));
    }),
  });
