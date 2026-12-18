import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { call } from "./Client.ts";
import * as core from "./core/skill.ts";
import type { Providers } from "./Providers.ts";

export type SkillProps = core.SkillInput;
export type SkillAttributes = core.SkillState;

export type Skill = Resource<"CamelRun.Skill", SkillProps, SkillAttributes, never, Providers>;

/**
 * A skill (`PUT /v2/skills/:slug`): a `SKILL.md` and reference files agents read on demand. A new `slug` replaces it.
 *
 * ```typescript
 * yield* CamelRun.Skill("sql-storage", {
 *   slug: "camel-bots/sql-storage",
 *   markdown: readFileSync("skills/sql-storage/SKILL.md", "utf8"),
 * });
 * ```
 */
export const Skill = Resource<Skill>("CamelRun.Skill");

export const SkillProvider = () =>
  Provider.succeed(Skill, {
    stables: ["slug", "createdAt"],
    diff: Effect.fn(function* ({ olds, news }) {
      if (!isResolved(news)) return undefined;
      return core.skillChange(olds, news) === "replace" ? ({ action: "replace" } as const) : undefined;
    }),
    read: Effect.fn(function* ({ olds, output }) {
      const slug = output?.slug ?? olds?.slug;
      if (slug === undefined) return undefined;
      const found = yield* call(`Reading skill ${slug}`, (c) => core.readSkill(c, slug, output));
      if (!found) return undefined;
      return found.owned ? found.state : Unowned(found.state);
    }),
    reconcile: Effect.fn(function* ({ news, output }) {
      return yield* call(`Saving skill ${news.slug}`, (c) => core.reconcileSkill(c, news, output));
    }),
    delete: Effect.fn(function* ({ output }) {
      yield* call(`Deleting skill ${output.slug}`, (c) => core.deleteSkill(c, output));
    }),
  });
